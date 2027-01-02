import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MediaUnlinkError,
  unlinkProjectMedia
} from '../server/media-unlink.mjs';
import {
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata
} from '../server/media-storage.mjs';
import { createOperationRegistry } from '../server/operations.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeTempDir(t, prefix = 'fp-m5-test-') {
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

test('1 & 2. unlinks unreferenced external and project-managed media while leaving physical files untouched', async t => {
  const ws = await makeTempDir(t, 'fp-m5-ws-');
  const extDir = await makeTempDir(t, 'fp-m5-ext-');
  const extFile = path.join(extDir, 'ext.mp4');
  const mgdFile = path.join(ws, 'p1', 'mgd.mp4');
  const keepFile = path.join(ws, 'p1', 'keep.mp4');
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(extFile, Buffer.from('external-precious-bytes'));
  await fs.writeFile(mgdFile, Buffer.from('managed-precious-bytes'));
  await fs.writeFile(keepFile, Buffer.from('keep-bytes'));

  const extBefore = await fs.stat(extFile);
  const mgdBefore = await fs.stat(mgdFile);

  const project = {
    id: 'p1',
    name: 'P1',
    customField: 'keep-me',
    media: [
      { id: 'm-ext', name: 'ext.mp4', path: extFile, sizeBytes: 23, streams: [], storage: buildExternalReferenceStorageMetadata({ originalPath: extFile }) },
      { id: 'm-mgd', name: 'mgd.mp4', path: mgdFile, sizeBytes: 22, streams: [], storage: buildManagedLocalStorageMetadata({ mediaPath: mgdFile, projectId: 'p1', workspaceRoot: ws }) },
      { id: 'm-keep', name: 'keep.mp4', path: keepFile, sizeBytes: 10, streams: [] }
    ],
    edl: { version: 1, edlHash: 'unchanged', segments: [] },
    sync: { version: 1, referenceStreamId: null, results: {} }
  };

  const reg = createOperationRegistry();

  const resExt = await unlinkProjectMedia({
    projectId: 'p1',
    mediaId: 'm-ext',
    workspaceRoot: ws,
    loadTargetProject: async () => project,
    saveTargetProject: async (_id, latest, nextMedia) => { project.media = nextMedia; },
    operationRegistry: reg
  });
  assert.equal(resExt.removed, true);
  assert.equal(resExt.physicalFileRetained, true);
  assert.equal(resExt.ownership, 'external');
  assert.equal(reg.listActive().length, 0);

  const resMgd = await unlinkProjectMedia({
    projectId: 'p1',
    mediaId: 'm-mgd',
    workspaceRoot: ws,
    loadTargetProject: async () => project,
    saveTargetProject: async (_id, latest, nextMedia) => { project.media = nextMedia; },
    operationRegistry: reg
  });
  assert.equal(resMgd.removed, true);
  assert.equal(resMgd.physicalFileRetained, true);
  assert.equal(resMgd.ownership, 'managed');
  assert.equal(reg.listActive().length, 0);

  // Unrelated media and project fields untouched
  assert.deepEqual(project.media.map(m => m.id), ['m-keep']);
  assert.equal(project.customField, 'keep-me');
  assert.equal(project.edl.edlHash, 'unchanged');

  // Both physical files remain untouched (contents, size, mtime)
  const extAfter = await fs.stat(extFile);
  const mgdAfter = await fs.stat(mgdFile);
  assert.equal(extAfter.size, extBefore.size);
  assert.equal(extAfter.mtimeMs, extBefore.mtimeMs);
  assert.equal(await fs.readFile(extFile, 'utf8'), 'external-precious-bytes');
  assert.equal(mgdAfter.size, mgdBefore.size);
  assert.equal(mgdAfter.mtimeMs, mgdBefore.mtimeMs);
  assert.equal(await fs.readFile(mgdFile, 'utf8'), 'managed-precious-bytes');
});

test('3, 4, 5. blocks unlinking media referenced by EDL segments, sync state, or authoritative sidecars', async t => {
  const ws = await makeTempDir(t);
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });

  // 3. EDL reference blocks
  const edlProj = {
    id: 'p1',
    media: [{ id: 'm1', name: 'a.mp4', path: path.join(ws, 'p1', 'a.mp4'), streams: [{ id: 'm1:stream:0' }] }],
    edl: { segments: [{ id: 'seg1', video: { mediaId: 'm1', streamId: 'm1:stream:0' } }] }
  };
  await assert.rejects(
    () => unlinkProjectMedia({
      projectId: 'p1', mediaId: 'm1', workspaceRoot: ws,
      loadTargetProject: async () => edlProj,
      saveTargetProject: async () => { throw new Error('must not save'); }
    }),
    err => err instanceof MediaUnlinkError && err.statusCode === 409 && err.code === 'MEDIA_REFERENCED' && err.details.blockingReferences.some(r => r.source === 'edl')
  );

  // 4. Sync state reference (Record shape) blocks
  const syncProj = {
    id: 'p1',
    media: [{ id: 'm2', name: 'b.mp4', path: path.join(ws, 'p1', 'b.mp4'), streams: [{ id: 'm2:stream:0' }] }],
    sync: { version: 1, referenceStreamId: 'm2:stream:0', results: { 'm2:stream:0': { streamId: 'm2:stream:0', status: 'reference' } } }
  };
  await assert.rejects(
    () => unlinkProjectMedia({
      projectId: 'p1', mediaId: 'm2', workspaceRoot: ws,
      loadTargetProject: async () => syncProj,
      saveTargetProject: async () => { throw new Error('must not save'); }
    }),
    err => err instanceof MediaUnlinkError && err.statusCode === 409 && err.details.blockingReferences.some(r => r.source === 'sync')
  );

  // 5. Authoritative pending proposal + completed intelligence sidecars block; historical proposal alone does NOT block
  await writeJson(path.join(ws, 'p1', 'proposals.json'), [
    { id: 'prop1', proposedEdl: { segments: [{ video: { mediaId: 'm3', streamId: 'm3:stream:0' } }] } },
    { id: 'prop-old', applied: { appliedAt: '2027-01-01T00:00:00Z' }, proposedEdl: { segments: [{ audio: { mediaId: 'm-hist', streamId: 'm-hist:stream:0' } }] } }
  ]);
  await writeJson(path.join(ws, 'p1', 'intelligence.json'), {
    schemaVersion: '1.0.0', projectId: 'p1', stale: false,
    audioSource: { mediaId: 'm4', streamId: 'm4:stream:0' }
  });

  const sidecarProj = {
    id: 'p1',
    media: [
      { id: 'm3', name: 'c.mp4', path: path.join(ws, 'p1', 'c.mp4'), streams: [{ id: 'm3:stream:0' }] },
      { id: 'm4', name: 'd.mp4', path: path.join(ws, 'p1', 'd.mp4'), streams: [{ id: 'm4:stream:0' }] },
      { id: 'm-hist', name: 'old.mp4', path: path.join(ws, 'p1', 'old.mp4'), streams: [{ id: 'm-hist:stream:0' }] }
    ]
  };
  await assert.rejects(
    () => unlinkProjectMedia({
      projectId: 'p1', mediaId: 'm3', workspaceRoot: ws,
      loadTargetProject: async () => sidecarProj,
      saveTargetProject: async () => { throw new Error('must not save'); }
    }),
    err => err.code === 'MEDIA_REFERENCED' && err.details.blockingReferences.some(r => r.source === 'proposals')
  );
  await assert.rejects(
    () => unlinkProjectMedia({
      projectId: 'p1', mediaId: 'm4', workspaceRoot: ws,
      loadTargetProject: async () => sidecarProj,
      saveTargetProject: async () => { throw new Error('must not save'); }
    }),
    err => err.code === 'MEDIA_REFERENCED' && err.details.blockingReferences.some(r => r.source === 'intelligence')
  );

  // Historical-only applied proposal reference is allowed with warning
  const histRes = await unlinkProjectMedia({
    projectId: 'p1', mediaId: 'm-hist', workspaceRoot: ws,
    loadTargetProject: async () => sidecarProj,
    saveTargetProject: async (_id, _l, nextMedia) => { sidecarProj.media = nextMedia; }
  });
  assert.equal(histRes.removed, true);
  assert.ok(histRes.warnings.some(w => w.code === 'historical_sidecar_reference'));
});

test('6. shared media can be unlinked from current project without affecting other project or file', async t => {
  const ws = await makeTempDir(t);
  const sharedFile = path.join(ws, 'p-owner', 'shared.mp4');
  await fs.mkdir(path.dirname(sharedFile), { recursive: true });
  await fs.writeFile(sharedFile, Buffer.from('shared-video-bytes'));

  const pOwner = { id: 'p-owner', name: 'Owner', media: [{ id: 'm-own', name: 'shared.mp4', path: sharedFile, sizeBytes: 18, streams: [] }] };
  const pRef = { id: 'p-ref', name: 'Referencing', media: [{ id: 'm-ref', name: 'shared.mp4', path: sharedFile, sizeBytes: 18, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p-owner.json'), pOwner);
  await writeJson(path.join(ws, 'projects', 'p-ref.json'), pRef);
  const ownerSnapBefore = await fs.readFile(path.join(ws, 'projects', 'p-owner.json'), 'utf8');

  const res = await unlinkProjectMedia({
    projectId: 'p-ref',
    mediaId: 'm-ref',
    workspaceRoot: ws,
    loadTargetProject: async id => (id === 'p-ref' ? pRef : pOwner),
    saveTargetProject: async (id, latest, nextMedia) => {
      const next = { ...latest, media: nextMedia };
      await writeJson(path.join(ws, 'projects', `${id}.json`), next);
    }
  });
  assert.equal(res.removed, true);
  assert.equal(res.physicalFileRetained, true);
  assert.equal(res.ownership, 'external');
  assert.equal(await fs.readFile(path.join(ws, 'projects', 'p-owner.json'), 'utf8'), ownerSnapBefore);
  assert.equal(await fs.readFile(sharedFile, 'utf8'), 'shared-video-bytes');
});

test('7-11. handles not-found, active-op blocking, switch blocking, registry cleanup, and persistence failure safely', async t => {
  const ws = await makeTempDir(t);
  const snapPath = path.join(ws, 'projects', 'p1.json');
  const p1 = { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'a.mp4', path: path.join(ws, 'p1', 'a.mp4'), streams: [] }] };
  await writeJson(snapPath, p1);
  const snapBefore = await fs.readFile(snapPath, 'utf8');

  // Unknown project / missing media
  await assert.rejects(
    () => unlinkProjectMedia({ projectId: 'missing', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => null, saveTargetProject: async () => {} }),
    { statusCode: 404, code: 'PROJECT_NOT_FOUND' }
  );
  await assert.rejects(
    () => unlinkProjectMedia({ projectId: 'p1', mediaId: 'nope', workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => {} }),
    { statusCode: 404, code: 'MEDIA_NOT_FOUND' }
  );

  // Active operation blocks unlink
  const reg = createOperationRegistry();
  const renderOp = reg.start({ type: 'render', projectId: 'p1', label: 'render' });
  await assert.rejects(
    () => unlinkProjectMedia({ projectId: 'p1', mediaId: 'm1', workspaceRoot: ws, loadTargetProject: async () => p1, saveTargetProject: async () => {}, operationRegistry: reg }),
    { statusCode: 409, code: 'MEDIA_OPERATION_ACTIVE' }
  );
  reg.finish(renderOp.id);

  // Active unlink blocks project switch with 409 PROJECT_OPERATION_ACTIVE
  const unlinkOp = reg.start({ type: 'unlink', projectId: 'p1', mediaIds: ['m1'], label: 'unlink' });
  const switchPayload = reg.buildSwitchBlockedPayload('p1');
  assert.equal(switchPayload.code, 'PROJECT_OPERATION_ACTIVE');
  assert.deepEqual(switchPayload.blockingTypes, ['unlink']);
  reg.finish(unlinkOp.id);

  // Persistence failure leaves snapshot unchanged and cleans up registry
  await assert.rejects(
    () => unlinkProjectMedia({
      projectId: 'p1', mediaId: 'm1', workspaceRoot: ws,
      loadTargetProject: async () => p1,
      saveTargetProject: async () => { throw new Error('write error'); },
      operationRegistry: reg
    }),
    /write error/
  );
  assert.equal(reg.listActive().length, 0);
  assert.equal(await fs.readFile(snapPath, 'utf8'), snapBefore);
});

test('HTTP API: POST /api/projects/:projectId/media/:mediaId/unlink works on isolated server, keeps file, and rejects cross-origin', async t => {
  const ws = await makeTempDir(t, 'fp-m5-api-');
  const legacyFile = path.join(ws, 'p1', 'legacy.mp4');
  await fs.mkdir(path.dirname(legacyFile), { recursive: true });
  await fs.writeFile(legacyFile, Buffer.from('keep-me-forever'));

  const p1 = { id: 'p1', name: 'P1', media: [{ id: 'leg1', name: 'legacy.mp4', path: legacyFile, sizeBytes: 15, streams: [] }], deliverables: [] };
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

  const crossRes = await fetch(`${baseUrl}/api/projects/p1/media/leg1/unlink`, {
    method: 'POST',
    headers: { origin: 'https://evil.example' }
  });
  assert.equal(crossRes.status, 403);

  const okRes = await fetch(`${baseUrl}/api/projects/p1/media/leg1/unlink`, { method: 'POST' });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.removed, true);
  assert.equal(body.physicalFileRetained, true);
  assert.deepEqual(body.media, []);

  // File still intact on disk
  assert.equal(await fs.readFile(legacyFile, 'utf8'), 'keep-me-forever');

  // Persisted snapshot updated cleanly
  const diskProj = JSON.parse(await fs.readFile(path.join(ws, 'projects', 'p1.json'), 'utf8'));
  assert.deepEqual(diskProj.media, []);
});
