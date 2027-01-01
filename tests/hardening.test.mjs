import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  atomicWriteFile,
  atomicWriteJson,
  redactSensitiveText,
  resolveResourceLimits,
  runManagedProcess
} from '../server/process-utils.mjs';
import { runFfprobe } from '../server/media.mjs';
import { resolveSafeWorkspacePath } from '../server/render.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch { /* retrying */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`Isolated server failed to become ready at ${baseUrl}`);
}

test('resolveResourceLimits returns safe defaults and respects valid env overrides', () => {
  const defaults = resolveResourceLimits({});
  assert.equal(defaults.maxConcurrentUploads, 2);
  assert.equal(defaults.maxConcurrentProbes, 4);
  assert.equal(defaults.ffprobeTimeoutMs, 60_000);
  assert.equal(defaults.maxRenderLogBytes, 8 * 1024 * 1024);

  const custom = resolveResourceLimits({
    MAX_CONCURRENT_UPLOADS: '4',
    FFPROBE_TIMEOUT_MS: '15000',
    MAX_RENDER_LOG_BYTES: 'not-a-number',
    MAX_CONCURRENT_PROBES: '0'
  });
  assert.equal(custom.maxConcurrentUploads, 4);
  assert.equal(custom.ffprobeTimeoutMs, 15_000);
  assert.equal(custom.maxRenderLogBytes, 8 * 1024 * 1024);
  assert.equal(custom.maxConcurrentProbes, 4);
});

test('redactSensitiveText masks bearer tokens and key/password/secret values', () => {
  const out = redactSensitiveText('Authorization: Bearer abc.def.ghi api_key=sk-123456 password=hunter2 secret:xyz');
  assert.ok(!out.includes('abc.def.ghi'));
  assert.ok(!out.includes('sk-123456'));
  assert.ok(!out.includes('hunter2'));
  assert.ok(!out.includes('xyz'));
  assert.ok(out.includes('[REDACTED]'));
});

test('runManagedProcess enforces timeout, bounds stdout/stderr, and handles spawn errors cleanly', async () => {
  // Timeout terminates long-running process
  await assert.rejects(
    () => runManagedProcess(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { timeoutMs: 350 }),
    err => err.code === 'TIMEOUT'
  );

  // Bounded stdout/stderr prevents unbounded RAM growth
  const bounded = await runManagedProcess(
    process.execPath,
    ['-e', 'process.stdout.write("A".repeat(20000)); process.stderr.write("E".repeat(12000));'],
    { timeoutMs: 5_000, maxStdoutBytes: 2048, maxStderrBytes: 1024 }
  );
  assert.equal(bounded.code, 0);
  assert.equal(bounded.stdoutTruncated, true);
  assert.equal(bounded.stderrTruncated, true);
  assert.equal(Buffer.byteLength(bounded.stdout, 'utf8'), 2048);
  assert.equal(Buffer.byteLength(bounded.stderr, 'utf8'), 1024);

  // Non-zero exit code captured deterministically
  const nonZero = await runManagedProcess(
    process.execPath,
    ['-e', 'process.stderr.write("boom"); process.exit(7);'],
    { timeoutMs: 5_000 }
  );
  assert.equal(nonZero.code, 7);
  assert.equal(nonZero.stderr, 'boom');

  // Missing executable rejects with SPAWN_ERROR
  await assert.rejects(
    () => runManagedProcess('framepilot-nonexistent-binary-xyz', [], { timeoutMs: 2_000 }),
    err => err.code === 'SPAWN_ERROR'
  );
});

test('runManagedProcess cancellation terminates active child and descendant process tree', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-m15-tree-'));
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  try {
    const controller = new AbortController();
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      setTimeout(() => {}, 30000);
    `;
    const runPromise = runManagedProcess(process.execPath, ['-e', script], {
      signal: controller.signal,
      timeoutMs: 15_000
    });

    // Wait for grandchild PID to be recorded
    let gcPid = null;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        gcPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
        if (Number.isInteger(gcPid) && gcPid > 0) break;
      } catch { /* waiting */ }
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(gcPid && isPidAlive(gcPid), 'expected grandchild process to be alive before abort');

    controller.abort();
    await assert.rejects(() => runPromise, err => err.code === 'ABORTED');

    // Allow brief OS reap window and verify grandchild did not survive
    await new Promise(r => setTimeout(r, 300));
    assert.equal(isPidAlive(gcPid), false, `grandchild PID ${gcPid} should be terminated`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('atomicWriteJson handles concurrent writers cleanly and cleans up temp files on failure', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-m15-atomic-'));
  try {
    const target = path.join(tmpDir, 'state.json');
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => atomicWriteJson(target, { seq: i, ok: true }))
    );
    const parsed = JSON.parse(await fs.readFile(target, 'utf8'));
    assert.equal(parsed.ok, true);
    assert.equal(typeof parsed.seq, 'number');

    // Verify no leftover .tmp files
    let entries = await fs.readdir(tmpDir);
    assert.deepEqual(entries, ['state.json']);

    // Force rename failure by writing onto a directory path
    const dirTarget = path.join(tmpDir, 'dir-dest');
    await fs.mkdir(dirTarget);
    await assert.rejects(() => atomicWriteFile(dirTarget, 'cannot overwrite dir'));
    entries = await fs.readdir(tmpDir);
    assert.equal(entries.some(e => e.endsWith('.tmp')), false, 'temp file must be cleaned up on rename failure');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runFfprobe fails cleanly on malformed media file and path traversal is rejected', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-m15-probe-'));
  try {
    const badFile = path.join(tmpDir, 'corrupt.mp4');
    await fs.writeFile(badFile, 'not a valid mp4 container');
    await assert.rejects(() => runFfprobe(badFile, { timeoutMs: 10_000 }));

    assert.equal(resolveSafeWorkspacePath(tmpDir, path.join(tmpDir, '..', 'outside.mp4')), null);
    assert.equal(resolveSafeWorkspacePath(tmpDir, path.join(tmpDir, 'inside.mp4')), path.resolve(tmpDir, 'inside.mp4'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('isolated server refuses production workspace overlap in test mode', async () => {
  const missingDir = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: '', PORT: '4498' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('close', code => resolve({ code, stderr }));
  });
  assert.notEqual(missingDir.code, 0);
  assert.match(missingDir.stderr, /FRAMEPILOT_WORKSPACE_DIR/);

  const overlapDir = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPILOT_TEST_MODE: '1',
        FRAMEPILOT_WORKSPACE_DIR: path.join(rootDir, 'workspace', 'nested-illegal'),
        PORT: '4497'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('close', code => resolve({ code, stderr }));
  });
  assert.notEqual(overlapDir.code, 0);
  assert.match(overlapDir.stderr, /overlaps production workspace/);
});

test('isolated server health/readiness, stale temp cleanup, JSON error handling, and graceful SIGTERM', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-m15-srv-'));
  const port = 4496;
  const baseUrl = `http://127.0.0.1:${port}`;
  let child = null;

  try {
    // Seed stale temp artifacts AND valid JSON file that MUST survive startup sweep
    const projId = 'p-sweep';
    const projDir = path.join(tmpWs, projId);
    const delivDir = path.join(projDir, 'deliverables');
    await fs.mkdir(delivDir, { recursive: true });
    await fs.mkdir(path.join(tmpWs, 'projects'), { recursive: true });
    await fs.writeFile(path.join(tmpWs, 'project.json.123.tmp'), 'stale');
    await fs.writeFile(path.join(tmpWs, 'projects', 'abc.json.tmp'), 'stale');
    await fs.writeFile(path.join(projDir, 'old.part'), 'stale');
    await fs.writeFile(path.join(projDir, 'recommendations.json.tmp'), 'stale');
    await fs.writeFile(path.join(delivDir, 'bad.mp4.part'), 'stale');
    await fs.writeFile(path.join(delivDir, 'bad.captions.ass'), 'stale');
    await fs.writeFile(path.join(delivDir, 'good.mp4'), 'keep-me');
    await fs.writeFile(path.join(tmpWs, 'project.json'), JSON.stringify({ id: projId, name: 'Sweep Test', media: [], deliverables: [] }));

    child = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPILOT_TEST_MODE: '1',
        FRAMEPILOT_WORKSPACE_DIR: tmpWs,
        PORT: String(port),
        MAX_JSON_BODY_BYTES: '65536'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const health = await waitForHealth(baseUrl);
    assert.equal(health.status, 'ok');
    assert.equal(health.ready, true);
    assert.equal(health.testMode, true);
    assert.equal(health.limits.maxConcurrentUploads, 2);

    // Stale temp artifacts swept while valid files stayed intact
    const rootFiles = await fs.readdir(tmpWs);
    assert.equal(rootFiles.includes('project.json.123.tmp'), false);
    assert.equal(rootFiles.includes('project.json'), true);
    const delivFiles = await fs.readdir(delivDir);
    assert.deepEqual(delivFiles, ['good.mp4']);

    // Malformed JSON -> 400 INVALID_JSON with x-request-id
    const badJsonRes = await fetch(`${baseUrl}/api/project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-m15-badjson' },
      body: '{not-valid-json'
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal(badJsonRes.headers.get('x-request-id'), 'req-m15-badjson');
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.code, 'INVALID_JSON');
    assert.equal(badJsonBody.requestId, 'req-m15-badjson');

    // Oversized JSON -> 413 PAYLOAD_TOO_LARGE
    const bigRes = await fetch(`${baseUrl}/api/project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'X'.repeat(80_000) })
    });
    assert.equal(bigRes.status, 413);
    const bigBody = await bigRes.json();
    assert.equal(bigBody.code, 'PAYLOAD_TOO_LARGE');

    // Missing route -> structured 404
    const notFoundRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.code, 'NOT_FOUND');
    assert.ok(notFoundBody.requestId);

    // Clean exit on SIGTERM
    const exitPromise = new Promise(resolve => child.once('close', code => resolve(code)));
    child.kill('SIGTERM');
    await exitPromise;
    child = null;
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL');
    }
    await fs.rm(tmpWs, { recursive: true, force: true });
  }
});
