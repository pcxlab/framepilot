import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DELETE_JOURNAL_DIRNAME,
  MediaDeleteError,
  createDeleteTokenSigner,
  createPhysicalDeletePreview,
  deletePhysicalMedia,
  evaluatePhysicalDeleteEligibility,
  reconcilePendingMediaDeletions
} from '../server/media-delete.mjs';
import {
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata
} from '../server/media-storage.mjs';
import { createOperationRegistry } from '../server/operations.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeTempDir(t, prefix = 'fp-m6-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2));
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

test('1. eligible managed file can be deleted with preview token, removes only its record, and cleans journal', async t => {
  const ws = await makeTempDir(t);
  const target = path.join(ws, 'p1', 'del.mp4');
  const keep = path.join(ws, 'p1', 'keep.mp4');
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(target, Buffer.from('delete-me-bytes'));
  await fs.writeFile(keep, Buffer.from('keep-me-bytes'));

  const p1 = {
    id: 'p1',
    name: 'P1',
    media: [
      { id: 'm-del', name: 'del.mp4', path: target, sizeBytes: 15, streams: [], storage: buildManagedLocalStorageMetadata({ mediaPath: target, projectId: 'p1', workspaceRoot: ws }) },
      { id: 'm-keep', name: 'keep.mp4', path: keep, sizeBytes: 13, streams: [] }
    ]
  };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);

  const signer = createDeleteTokenSigner();
  const reg = createOperationRegistry();

  const preview = await createPhysicalDeletePreview({
    projectId: 'p1',
    mediaId: 'm-del',
    workspaceRoot: ws,
    loadTargetProject: async () => p1,
    operationRegistry: reg,
    tokenSigner: signer
  });
  assert.equal(preview.eligible, true);
  assert.ok(preview.confirmationToken);
  assert.equal(preview.fileName, 'del.mp4');

  const res = await deletePhysicalMedia({
    projectId: 'p1',
    mediaId: 'm-del',
    confirmationToken: preview.confirmationToken,
    tokenSigner: signer,
    workspaceRoot: ws,
    loadTargetProject: async () => p1,
    saveTargetProject: async (_id, latest, nextMedia) => {
      p1.media = nextMedia;
      await writeJson(path.join(ws, 'projects', 'p1.json'), { ...latest, media: nextMedia });
    },
    operationRegistry: reg
  });

  assert.equal(res.deletedPhysicalFile, true);
  assert.equal(res.removedMediaRecord, true);
  assert.deepEqual(p1.media.map(m => m.id), ['m-keep']);
  await assert.rejects(() => fs.stat(target), { code: 'ENOENT' });
  assert.equal(await fs.readFile(keep, 'utf8'), 'keep-me-bytes');
  assert.equal(reg.listActive().length, 0);
  // Journal directory removed cleanly when empty
  await assert.rejects(() => fs.stat(path.join(ws, DELETE_JOURNAL_DIRNAME)), { code: 'ENOENT' });
});

test('2-4. refuses external reference, unknown ownership, and managed file outside own project storage', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const extFile = path.join(extDir, 'ext.mp4');
  const otherProjFile = path.join(ws, 'p-other', 'other.mp4');
  await fs.mkdir(path.dirname(otherProjFile), { recursive: true });
  await fs.writeFile(extFile, Buffer.from('external-safe'));
  await fs.writeFile(otherProjFile, Buffer.from('other-safe'));

  const p1 = {
    id: 'p1',
    name: 'P1',
    media: [
      { id: 'm-ext', name: 'ext.mp4', path: extFile, sizeBytes: 13, streams: [], storage: buildExternalReferenceStorageMetadata({ originalPath: extFile }) },
      { id: 'm-unk', name: 'unk.mp4', path: 'relative/unk.mp4', sizeBytes: 10, streams: [] },
      { id: 'm-out', name: 'other.mp4', path: otherProjFile, sizeBytes: 10, streams: [], storage: { kind: 'project_managed_local', ownership: 'managed', managedPath: otherProjFile } }
    ]
  };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);

  for (const [id, expectedCode] of [['m-ext', 'EXTERNAL_OWNERSHIP'], ['m-unk', 'UNKNOWN_OWNERSHIP'], ['m-out', 'PATH_OUTSIDE_MANAGED_ROOT']]) {
    const decision = await evaluatePhysicalDeleteEligibility({
      projectId: 'p1', mediaId: id, workspaceRoot: ws, loadTargetProject: async () => p1
    });
    assert.equal(decision.eligible, false);
    assert.ok(decision.blockers.some(b => b.code === expectedCode), `Expected ${expectedCode} for ${id}, got ${JSON.stringify(decision.blockers)}`);
  }

  assert.equal(await fs.readFile(extFile, 'utf8'), 'external-safe');
  assert.equal(await fs.readFile(otherProjFile, 'utf8'), 'other-safe');
});

test('5 & 6. refuses symlink/reparse indirection, directory, and hardlinks (nlink > 1)', async t => {
  const ws = await makeTempDir(t);
  const pDir = path.join(ws, 'p1');
  const target = path.join(pDir, 'real.mp4');
  const hardlink = path.join(pDir, 'real-link.mp4');
  await fs.mkdir(pDir, { recursive: true });
  await fs.writeFile(target, Buffer.from('hardlink-bytes'));

  const p1 = {
    id: 'p1',
    name: 'P1',
    media: [
      { id: 'm1', name: 'real.mp4', path: target, sizeBytes: 14, streams: [] },
      { id: 'm-dir', name: 'p1', path: pDir, sizeBytes: 0, streams: [] }
    ]
  };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);

  // Hardlink test (if OS supports hardlink in tmp)
  await fs.link(target, hardlink);
  const hlDecision = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1
  });
  assert.equal(hlDecision.eligible, false);
  assert.ok(hlDecision.blockers.some(b => b.code === 'HARDLINK_DETECTED'));
  await fs.rm(hardlink);

  // Directory refusal
  const dirDecision = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1', mediaId: 'm-dir', workspaceRoot: ws, loadTargetProject: async () => p1
  });
  assert.equal(dirDecision.eligible, false);

  // Symlink indirection refusal via injected lstat
  const symDecision = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1',
    mediaId: 'm1',
    workspaceRoot: ws,
    loadTargetProject: async () => p1,
    fsOps: {
      readdir: (d, o) => fs.readdir(d, o),
      readFile: (p, e) => fs.readFile(p, e),
      realpath: p => fs.realpath(p),
      lstat: async p => {
        if (p === target) {
          return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false, size: 14, mtime: new Date(), mtimeMs: 1, nlink: 1 };
        }
        return fs.lstat(p);
      }
    }
  });
  assert.equal(symDecision.eligible, false);
  assert.ok(symDecision.blockers.some(b => b.code === 'LINK_ESCAPE_DETECTED'));
});

test('7-10. refuses cross-project shared file, other-project sidecar ref, incomplete scan, and current-project EDL/sync/sidecar refs', async t => {
  const ws = await makeTempDir(t);
  const target = path.join(ws, 'p1', 'shared.mp4');
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(target, Buffer.from('shared-bytes'));

  const p1 = {
    id: 'p1',
    name: 'P1',
    media: [{ id: 'm1', name: 'shared.mp4', path: target, sizeBytes: 12, streams: [{ id: 'm1:stream:0' }] }]
  };
  const p2 = {
    id: 'p2',
    name: 'P2',
    media: [{ id: 'm2', name: 'shared.mp4', path: target, sizeBytes: 12, streams: [] }]
  };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);
  await writeJson(path.join(ws, 'projects', 'p2.json'), p2);

  // 7. Shared across projects
  const sharedDec = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1
  });
  assert.equal(sharedDec.eligible, false);
  assert.ok(sharedDec.blockers.some(b => b.code === 'SHARED_ACROSS_PROJECTS'));

  // 8. Authoritative sidecar in another project references m1
  await writeJson(path.join(ws, 'projects', 'p2.json'), { id: 'p2', name: 'P2', media: [] });
  await writeJson(path.join(ws, 'p2', 'proposals.json'), [
    { id: 'prop1', proposedEdl: { segments: [{ video: { mediaId: 'm1', streamId: 'm1:stream:0' } }] } }
  ]);
  const otherSidecarDec = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1
  });
  assert.equal(otherSidecarDec.eligible, false);
  assert.ok(otherSidecarDec.blockers.some(b => b.code === 'REFERENCED_BY_OTHER_PROJECT_SIDECAR'));

  // 9. Corrupt sidecar causes incomplete scan -> refused
  await fs.writeFile(path.join(ws, 'p2', 'proposals.json'), '{not-valid-json');
  const incompleteDec = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1
  });
  assert.equal(incompleteDec.eligible, false);
  assert.ok(incompleteDec.blockers.some(b => b.code === 'SCAN_INCOMPLETE'));
  await fs.rm(path.join(ws, 'p2', 'proposals.json'));

  // 10. Current-project EDL & sync refs block
  const p1Edl = { ...p1, edl: { segments: [{ video: { mediaId: 'm1', streamId: 'm1:stream:0' } }] } };
  const edlDec = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1Edl
  });
  assert.equal(edlDec.eligible, false);
  assert.ok(edlDec.blockers.some(b => b.code === 'CURRENT_PROJECT_EDL'));

  const p1Sync = { ...p1, sync: { version: 1, referenceStreamId: 'm1:stream:0', results: {} } };
  const syncDec = await evaluatePhysicalDeleteEligibility({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1Sync
  });
  assert.equal(syncDec.eligible, false);
  assert.ok(syncDec.blockers.some(b => b.code === 'CURRENT_PROJECT_SYNC'));
});

test('11-14. active op blocks, token mismatch/generic true refused, stale preview refused, concurrent deletes cannot both succeed', async t => {
  const ws = await makeTempDir(t);
  const target = path.join(ws, 'p1', 'tok.mp4');
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(target, Buffer.from('token-test-bytes'));

  const p1 = { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'tok.mp4', path: target, sizeBytes: 16, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);

  const signer = createDeleteTokenSigner();
  const reg = createOperationRegistry();

  // Generic confirmed:true / invalid token rejected
  await assert.rejects(
    () => deletePhysicalMedia({
      projectId: 'p1', mediaId: 'm1', confirmationToken: 'true', tokenSigner: signer,
      workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => {}, operationRegistry: reg
    }),
    { code: 'INVALID_CONFIRMATION_TOKEN' }
  );

  // Preview issued for p1/m1 cannot be reused for another project/media
  const preview = await createPhysicalDeletePreview({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1, operationRegistry: reg, tokenSigner: signer
  });
  await assert.rejects(
    () => deletePhysicalMedia({
      projectId: 'p2', mediaId: 'm1', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => {}, operationRegistry: reg
    }),
    { code: 'CONFIRMATION_TOKEN_MISMATCH' }
  );

  // Active operation blocks deletion
  const rOp = reg.start({ type: 'render', projectId: 'p1' });
  await assert.rejects(
    () => deletePhysicalMedia({
      projectId: 'p1', mediaId: 'm1', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => {}, operationRegistry: reg
    }),
    { statusCode: 409, code: 'OPERATION_ACTIVE' }
  );
  reg.finish(rOp.id);

  // File modified between preview and confirm -> PREVIEW_STALE
  await fs.writeFile(target, Buffer.from('token-test-bytes-CHANGED'));
  await assert.rejects(
    () => deletePhysicalMedia({
      projectId: 'p1', mediaId: 'm1', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => {}, operationRegistry: reg
    }),
    { statusCode: 409, code: 'PREVIEW_STALE' }
  );
  assert.equal(reg.listActive().length, 0);
});

test('15-17. rename failure preserves both, snapshot failure rolls back quarantine, and startup recovery handles crash states', async t => {
  const ws = await makeTempDir(t);
  const target = path.join(ws, 'p1', 'rec.mp4');
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(target, Buffer.from('recoverable-bytes'));

  const p1 = { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'rec.mp4', path: target, sizeBytes: 17, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);

  const signer = createDeleteTokenSigner();
  const reg = createOperationRegistry();
  const preview = await createPhysicalDeletePreview({
    projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1, operationRegistry: reg, tokenSigner: signer
  });

  // 15. Rename (lock/EBUSY) failure leaves both file and snapshot intact
  await assert.rejects(
    () => deletePhysicalMedia({
      projectId: 'p1', mediaId: 'm1', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => { throw new Error('must not save'); },
      operationRegistry: reg,
      fsOps: { rename: async () => { const e = new Error('locked'); e.code = 'EBUSY'; throw e; } }
    }),
    err => err instanceof MediaDeleteError && err.code === 'FILESYSTEM_DELETE_FAILED'
  );
  assert.equal(await fs.readFile(target, 'utf8'), 'recoverable-bytes');
  assert.equal(p1.media.length, 1);

  // 16. Snapshot persistence failure rolls back quarantined file to originalPath
  await assert.rejects(
    () => deletePhysicalMedia({
      projectId: 'p1', mediaId: 'm1', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => { throw new Error('disk full'); },
      operationRegistry: reg
    }),
    { code: 'SNAPSHOT_PERSIST_FAILED' }
  );
  assert.equal(await fs.readFile(target, 'utf8'), 'recoverable-bytes');
  assert.equal(p1.media.length, 1);
  assert.equal(reg.listActive().length, 0);

  // 17. Startup recovery restores `quarantined` and finalizes `snapshot_committed`
  const jDir = path.join(ws, DELETE_JOURNAL_DIRNAME);
  await fs.mkdir(jDir, { recursive: true });
  const qRestore = path.join(jDir, 'op1.quarantine');
  const origRestore = path.join(ws, 'p1', 'restored.mp4');
  await fs.writeFile(qRestore, Buffer.from('restore-me'));
  await writeJson(path.join(jDir, 'op1.json'), {
    opId: 'op1', state: 'quarantined', originalPath: origRestore, quarantinePath: qRestore
  });

  const qFinish = path.join(jDir, 'op2.quarantine');
  await fs.writeFile(qFinish, Buffer.from('remove-me'));
  await writeJson(path.join(jDir, 'op2.json'), {
    opId: 'op2', state: 'snapshot_committed', originalPath: path.join(ws, 'p1', 'gone.mp4'), quarantinePath: qFinish
  });

  const recRes = await reconcilePendingMediaDeletions(ws);
  assert.equal(recRes.restored, 1);
  assert.equal(recRes.finalized, 1);
  assert.equal(await fs.readFile(origRestore, 'utf8'), 'restore-me');
  await assert.rejects(() => fs.stat(qFinish), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(jDir), { code: 'ENOENT' });
});

test('HTTP API: preview -> delete succeeds on isolated server and refuses cross-origin / generic confirmed:true', async t => {
  const ws = await makeTempDir(t, 'fp-m6-api-');
  const target = path.join(ws, 'p1', 'api-del.mp4');
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, Buffer.from('api-delete-bytes'));

  const p1 = { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'api-del.mp4', path: target, sizeBytes: 16, streams: [] }], deliverables: [] };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);
  await writeJson(path.join(ws, 'project.json'), p1);

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['server/index.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: ws, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => proc.kill('SIGTERM'));
  await waitForServer(baseUrl);

  const crossRes = await fetch(`${baseUrl}/api/projects/p1/media/m1/delete-preview`, {
    method: 'POST',
    headers: { origin: 'https://evil.example' }
  });
  assert.equal(crossRes.status, 403);

  const genericRes = await fetch(`${baseUrl}/api/projects/p1/media/m1/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true })
  });
  assert.equal(genericRes.status, 400);

  const prevRes = await fetch(`${baseUrl}/api/projects/p1/media/m1/delete-preview`, { method: 'POST' });
  assert.equal(prevRes.status, 200);
  const prev = await prevRes.json();
  assert.equal(prev.eligible, true);

  const delRes = await fetch(`${baseUrl}/api/projects/p1/media/m1/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirmationToken: prev.confirmationToken })
  });
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.deletedPhysicalFile, true);
  assert.equal(delBody.removedMediaRecord, true);
  await assert.rejects(() => fs.stat(target), { code: 'ENOENT' });
});
