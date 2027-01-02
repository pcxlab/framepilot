import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  LocalImportError,
  importSingleLocalMedia,
  isLoopbackLocalRequest,
  pickLocalMediaFiles,
  validateLocalMediaCandidatePath
} from '../server/local-import.mjs';
import { createOperationRegistry } from '../server/operations.mjs';
import { scanWorkspaceStorage } from '../server/storage.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FAKE_PROBE = {
  format: { duration: '12.5', start_time: '0', bit_rate: '500000', format_name: 'mov,mp4', format_long_name: 'QuickTime / MOV' },
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, avg_frame_rate: '30/1', r_frame_rate: '30/1', duration: '12.5' },
    { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '12.5' }
  ]
};

async function makeTempDir(t, prefix = 'fp-m3-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForServer(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for isolated server at ${baseUrl}`);
}

test('1, 3, 4, 12. Reference Original registers original in place without copying and reports external ownership', async t => {
  const ws = await makeTempDir(t, 'fp-m3-ws-');
  const extDir = await makeTempDir(t, 'fp-m3-ext-');
  const originalFile = path.join(extDir, 'source-demo.mp4');
  const payload = Buffer.from('synthetic-video-payload-reference');
  await fs.writeFile(originalFile, payload);
  const beforeStat = await fs.stat(originalFile);

  const projects = new Map([['p1', { id: 'p1', name: 'P1', media: [] }]]);
  const reg = createOperationRegistry();

  const media = await importSingleLocalMedia({
    mode: 'reference',
    filePath: originalFile,
    targetProjectId: 'p1',
    workspaceRoot: ws,
    loadTargetProject: async id => projects.get(id),
    saveTargetProject: async (id, proj, nextMedia) => {
      proj.media.push(nextMedia);
      await fs.mkdir(path.join(ws, 'projects'), { recursive: true });
      await fs.writeFile(path.join(ws, 'projects', `${id}.json`), JSON.stringify(proj));
    },
    probeFn: async p => {
      assert.equal(p, path.resolve(originalFile));
      return FAKE_PROBE;
    },
    operationRegistry: reg
  });

  // Zero active ops left behind
  assert.equal(reg.listActive().length, 0);

  // Zero copy created inside workspace/<projectId>/
  const projFiles = await fs.readdir(path.join(ws, 'p1')).catch(() => []);
  assert.deepEqual(projFiles, []);

  // Original file untouched
  const afterStat = await fs.stat(originalFile);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.deepEqual(await fs.readFile(originalFile), payload);

  // Metadata matches M2 contract
  assert.equal(media.path, path.resolve(originalFile));
  assert.equal(media.storage.kind, 'external_local_reference');
  assert.equal(media.storage.ownership, 'external');
  assert.equal(media.storage.provenance, 'external_reference');
  assert.equal(media.storage.pathMode, 'absolute');
  assert.equal(media.storage.originPath, path.resolve(originalFile));
  assert.equal(media.storage.managedPath, null);
  assert.equal(media.storage.managedRelativePath, null);

  // Storage scanner reports external ownership cleanly
  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const row = report.references.find(r => r.mediaId === media.id);
  assert.equal(row.storageMetadata.status, 'explicit');
  assert.equal(row.storageMetadata.ownership, 'external');
  assert.equal(row.storageMetadata.ownerProjectId, null);
  assert.equal(row.storageMetadata.referencingProjectId, 'p1');
});

test('2, 3, 4, 11. Copy into Project creates managed copy, leaves source unchanged, and reports managed ownership', async t => {
  const ws = await makeTempDir(t, 'fp-m3-ws-');
  const extDir = await makeTempDir(t, 'fp-m3-ext-');
  const originalFile = path.join(extDir, 'source-copy.mp4');
  const payload = Buffer.from('synthetic-video-payload-copy-12345');
  await fs.writeFile(originalFile, payload);
  const beforeStat = await fs.stat(originalFile);

  const projects = new Map([['p1', { id: 'p1', name: 'P1', media: [] }]]);
  const reg = createOperationRegistry();

  const media = await importSingleLocalMedia({
    mode: 'copy',
    filePath: originalFile,
    targetProjectId: 'p1',
    workspaceRoot: ws,
    loadTargetProject: async id => projects.get(id),
    saveTargetProject: async (id, proj, nextMedia) => {
      proj.media.push(nextMedia);
      await fs.mkdir(path.join(ws, 'projects'), { recursive: true });
      await fs.writeFile(path.join(ws, 'projects', `${id}.json`), JSON.stringify(proj));
    },
    probeFn: async () => FAKE_PROBE,
    operationRegistry: reg
  });

  assert.equal(reg.listActive().length, 0);

  // Managed copy exists and matches source bytes
  assert.notEqual(media.path, path.resolve(originalFile));
  assert.deepEqual(await fs.readFile(media.path), payload);

  // Original source file completely untouched
  const afterStat = await fs.stat(originalFile);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.deepEqual(await fs.readFile(originalFile), payload);

  // Exact M2 metadata
  assert.equal(media.storage.kind, 'project_managed_local');
  assert.equal(media.storage.ownership, 'managed');
  assert.equal(media.storage.provenance, 'local_copy');
  assert.equal(media.storage.pathMode, 'absolute');
  assert.equal(media.storage.originPath, path.resolve(originalFile));
  assert.equal(media.storage.managedPath, media.path);
  assert.ok(media.storage.managedRelativePath.startsWith('p1/'));

  // Scanner reports managed ownership by p1
  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const row = report.references.find(r => r.mediaId === media.id);
  assert.equal(row.storageMetadata.status, 'explicit');
  assert.equal(row.storageMetadata.ownership, 'managed');
  assert.equal(row.storageMetadata.ownerProjectId, 'p1');
});

test('5. Cancellation produces no media record and no orphaned operation', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const originalFile = path.join(extDir, 'cancel.mp4');
  await fs.writeFile(originalFile, Buffer.alloc(64));

  const picked = await pickLocalMediaFiles({ pickerFn: async () => [] });
  assert.equal(picked.cancelled, true);
  assert.deepEqual(picked.filePaths, []);

  const reg = createOperationRegistry();
  const ac = new AbortController();
  ac.abort();
  const saved = [];
  await assert.rejects(
    () => importSingleLocalMedia({
      mode: 'reference',
      filePath: originalFile,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => ({ id: 'p1', media: [] }),
      saveTargetProject: async (_id, _p, m) => saved.push(m),
      probeFn: async () => FAKE_PROBE,
      operationRegistry: reg,
      signal: ac.signal
    }),
    err => err instanceof LocalImportError && err.code === 'ABORTED'
  );
  assert.equal(saved.length, 0);
  assert.equal(reg.listActive().length, 0);
});

test('6 & 7. rejects missing, unreadable, directory, empty, unsupported extension, URI schemes, and relative paths', async t => {
  const dir = await makeTempDir(t);
  const txtFile = path.join(dir, 'notes.txt');
  const emptyMp4 = path.join(dir, 'empty.mp4');
  const goodMp4 = path.join(dir, 'good.mp4');
  await fs.writeFile(txtFile, 'not media');
  await fs.writeFile(emptyMp4, Buffer.alloc(0));
  await fs.writeFile(goodMp4, Buffer.alloc(32));

  await assert.rejects(() => validateLocalMediaCandidatePath(path.join(dir, 'missing.mp4')), { code: 'FILE_NOT_FOUND' });
  await assert.rejects(() => validateLocalMediaCandidatePath(dir), { code: 'PATH_IS_DIRECTORY' });
  await assert.rejects(() => validateLocalMediaCandidatePath(txtFile), { code: 'UNSUPPORTED_MEDIA_TYPE' });
  await assert.rejects(() => validateLocalMediaCandidatePath(emptyMp4), { code: 'EMPTY_FILE' });
  await assert.rejects(() => validateLocalMediaCandidatePath('relative/video.mp4'), { code: 'INVALID_LOCAL_PATH' });
  await assert.rejects(() => validateLocalMediaCandidatePath('https://example.com/video.mp4'), { code: 'UNSUPPORTED_URI_SCHEME' });
  await assert.rejects(() => validateLocalMediaCandidatePath('file:///C:/video.mp4'), { code: 'UNSUPPORTED_URI_SCHEME' });
  await assert.rejects(
    () => validateLocalMediaCandidatePath(goodMp4, {
      fsOps: {
        stat: p => fs.stat(p),
        access: async () => { throw new Error('EACCES'); }
      }
    }),
    { code: 'FILE_UNREADABLE' }
  );
});

test('8, 9, 10. probe, copy, and persistence failures leave no misleading record, clean up copies only, and preserve source', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const src = path.join(extDir, 'source.mp4');
  await fs.writeFile(src, Buffer.from('precious-original-bytes'));

  const reg = createOperationRegistry();
  const saved = [];

  // 8. Probe failure on Copy cleans up copied file and keeps source intact
  await assert.rejects(
    () => importSingleLocalMedia({
      mode: 'copy',
      filePath: src,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => ({ id: 'p1', media: [] }),
      saveTargetProject: async (_id, _p, m) => saved.push(m),
      probeFn: async () => { throw new Error('corrupt stream'); },
      operationRegistry: reg
    }),
    /corrupt stream/
  );
  assert.equal(saved.length, 0);
  assert.deepEqual(await fs.readdir(path.join(ws, 'p1')), []);
  assert.equal(await fs.readFile(src, 'utf8'), 'precious-original-bytes');
  assert.equal(reg.listActive().length, 0);

  // 9. Persistence failure cleans up copied file and keeps source intact
  await assert.rejects(
    () => importSingleLocalMedia({
      mode: 'copy',
      filePath: src,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => ({ id: 'p1', media: [] }),
      saveTargetProject: async () => { throw new Error('disk write failed'); },
      probeFn: async () => FAKE_PROBE,
      operationRegistry: reg
    }),
    /disk write failed/
  );
  assert.deepEqual(await fs.readdir(path.join(ws, 'p1')), []);
  assert.equal(await fs.readFile(src, 'utf8'), 'precious-original-bytes');
  assert.equal(reg.listActive().length, 0);

  // 10. Copy failure leaves no .part or final file and keeps source intact
  await assert.rejects(
    () => importSingleLocalMedia({
      mode: 'copy',
      filePath: src,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => ({ id: 'p1', media: [] }),
      saveTargetProject: async (_id, _p, m) => saved.push(m),
      copyStreamFn: async ({ tempPath }) => {
        await fs.mkdir(path.dirname(tempPath), { recursive: true });
        await fs.writeFile(tempPath, 'partial');
        throw new Error('ENOSPC');
      },
      probeFn: async () => FAKE_PROBE,
      operationRegistry: reg
    }),
    /ENOSPC/
  );
  assert.deepEqual(await fs.readdir(path.join(ws, 'p1')), []);
  assert.equal(await fs.readFile(src, 'utf8'), 'precious-original-bytes');
  assert.equal(reg.listActive().length, 0);
});

test('13 & 14. blocks project switch while local import is active and keeps import bound to captured project', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const src = path.join(extDir, 'bound.mp4');
  await fs.writeFile(src, Buffer.alloc(64));

  const reg = createOperationRegistry();
  let releaseProbe;
  const probeGate = new Promise(resolve => { releaseProbe = resolve; });
  const savedTo = [];

  const importPromise = importSingleLocalMedia({
    mode: 'reference',
    filePath: src,
    targetProjectId: 'p-alpha',
    workspaceRoot: ws,
    loadTargetProject: async id => ({ id, media: [] }),
    saveTargetProject: async id => { savedTo.push(id); },
    probeFn: async () => {
      assert.ok(reg.getBlockingForProject('p-alpha').length >= 1);
      assert.equal(reg.getBlockingForProject('p-beta').length, 0);
      await probeGate;
      return FAKE_PROBE;
    },
    operationRegistry: reg
  });

  await new Promise(r => setTimeout(r, 20));
  assert.ok(reg.getBlockingForProject('p-alpha').some(o => o.type === 'upload'));
  releaseProbe();
  await importPromise;

  assert.deepEqual(savedTo, ['p-alpha']);
  assert.equal(reg.listActive().length, 0);
});

test('15-17. loopback security guard rejects remote/cross-origin callers; API rejects invalid modes & preserves defaults', async t => {
  assert.equal(isLoopbackLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }).ok, true);
  assert.equal(isLoopbackLocalRequest({ socket: { remoteAddress: '::1' }, headers: { origin: 'http://127.0.0.1:5173' } }).ok, true);
  assert.equal(isLoopbackLocalRequest({ socket: { remoteAddress: '192.168.1.50' }, headers: {} }).ok, false);
  assert.equal(isLoopbackLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { origin: 'https://evil.example' } }).ok, false);

  // Live isolated server contract check (zero real media, zero native dialog invoked)
  const ws = await makeTempDir(t, 'fp-m3-api-');
  const p1 = { id: 'p1', name: 'P1', media: [{ id: 'legacy-m1', name: 'old.mp4', path: path.join(ws, 'p1', 'old.mp4'), sizeBytes: 10, streams: [] }], deliverables: [] };
  await fs.mkdir(path.join(ws, 'projects'), { recursive: true });
  await fs.writeFile(path.join(ws, 'projects', 'p1.json'), JSON.stringify(p1));
  await fs.writeFile(path.join(ws, 'project.json'), JSON.stringify(p1));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['server/index.mjs'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      FRAMEPILOT_TEST_MODE: '1',
      FRAMEPILOT_WORKSPACE_DIR: ws,
      PORT: String(port)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => proc.kill('SIGTERM'));
  await waitForServer(baseUrl);

  // Cross-origin call rejected with 403
  const crossRes = await fetch(`${baseUrl}/api/media/import-local`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ mode: 'reference', filePaths: ['C:\\fake.mp4'] })
  });
  assert.equal(crossRes.status, 403);
  assert.equal((await crossRes.json()).code, 'LOCAL_ACCESS_REQUIRED');

  // Invalid mode rejected with 400 (never silently falls back to copy!)
  const badModeRes = await fetch(`${baseUrl}/api/media/import-local`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'upload-secretly', filePaths: ['C:\\fake.mp4'] })
  });
  assert.equal(badModeRes.status, 400);
  assert.equal((await badModeRes.json()).code, 'INVALID_IMPORT_MODE');

  // Legacy media record still loads cleanly without storage metadata
  const projRes = await fetch(`${baseUrl}/api/project`);
  assert.equal(projRes.status, 200);
  const loaded = await projRes.json();
  assert.equal(loaded.media[0].id, 'legacy-m1');
  assert.equal(loaded.media[0].storage, undefined);

  // UI contract check: Reference original is default, no silent copy fallback
  const uiSrc = await fs.readFile(path.join(repoRoot, 'app/src/components/MediaInventoryPanel.tsx'), 'utf8');
  assert.ok(uiSrc.includes("useState<MediaImportMode>('reference')"));
  assert.ok(uiSrc.includes('Use the file in its current location. No copy is made.'));
  assert.ok(uiSrc.includes('Copy the file into this project'));
  assert.ok(uiSrc.includes('onNotifyReferenceDropBlocked()'));
});
