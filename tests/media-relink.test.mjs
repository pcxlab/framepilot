import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkProjectMediaAvailability,
  checkSingleMediaAvailability,
  relinkProjectMedia
} from '../server/media-relink.mjs';
import {
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata
} from '../server/media-storage.mjs';
import { createOperationRegistry } from '../server/operations.mjs';
import { LocalImportError } from '../server/local-import.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FAKE_PROBE = {
  format: { duration: '10.0', bit_rate: '500000' },
  streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', duration: '10.0' }]
};

async function makeTempDir(t, prefix = 'fp-m4-test-') {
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

test('1-4. distinguishes available vs missing for both external references and managed project media', async t => {
  const ws = await makeTempDir(t, 'fp-m4-ws-');
  const extDir = await makeTempDir(t, 'fp-m4-ext-');

  const extOk = path.join(extDir, 'ext-ok.mp4');
  const extGone = path.join(extDir, 'ext-gone.mp4');
  const mgdOk = path.join(ws, 'p1', 'mgd-ok.mp4');
  const mgdGone = path.join(ws, 'p1', 'mgd-gone.mp4');

  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(extOk, Buffer.alloc(64));
  await fs.writeFile(mgdOk, Buffer.alloc(64));

  const project = {
    id: 'p1',
    name: 'M4 Check',
    media: [
      { id: 'm1', name: 'ext-ok.mp4', path: extOk, sizeBytes: 64, storage: buildExternalReferenceStorageMetadata({ originalPath: extOk }) },
      { id: 'm2', name: 'ext-gone.mp4', path: extGone, sizeBytes: 64, storage: buildExternalReferenceStorageMetadata({ originalPath: extGone }) },
      { id: 'm3', name: 'mgd-ok.mp4', path: mgdOk, sizeBytes: 64, storage: buildManagedLocalStorageMetadata({ mediaPath: mgdOk, projectId: 'p1', workspaceRoot: ws }) },
      { id: 'm4', name: 'mgd-gone.mp4', path: mgdGone, sizeBytes: 64, storage: buildManagedLocalStorageMetadata({ mediaPath: mgdGone, projectId: 'p1', workspaceRoot: ws }) }
    ]
  };

  const report = await checkProjectMediaAvailability(project, { workspaceRoot: ws });
  assert.deepEqual(report.counts, { total: 4, available: 2, missing: 2, unresolved: 0 });
  const byId = Object.fromEntries(report.items.map(i => [i.mediaId, i]));
  assert.equal(byId.m1.status, 'available');
  assert.equal(byId.m1.ownership, 'external');
  assert.equal(byId.m2.status, 'missing');
  assert.equal(byId.m2.ownership, 'external');
  assert.equal(byId.m3.status, 'available');
  assert.equal(byId.m3.ownership, 'managed');
  assert.equal(byId.m4.status, 'missing');
  assert.equal(byId.m4.ownership, 'managed');
});

test('5 & 6. permission, UNC, relative, URI, directory, and thrown errors return unresolved (never false missing) without breaking scan', async t => {
  const ws = await makeTempDir(t);
  const dir = path.join(ws, 'p1');
  const okFile = path.join(dir, 'ok.mp4');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(okFile, Buffer.alloc(32));

  // Permission error on stat
  const eacces = await checkSingleMediaAvailability(
    { id: 'e1', name: 'locked.mp4', path: okFile },
    {
      projectId: 'p1',
      workspaceRoot: ws,
      fsOps: {
        stat: async () => {
          const err = new Error('denied');
          err.code = 'EACCES';
          throw err;
        },
        access: async () => {}
      }
    }
  );
  assert.equal(eacces.status, 'unresolved');
  assert.equal(eacces.errorCode, 'EACCES');

  // Permission error on access (exists but unreadable)
  const unreadable = await checkSingleMediaAvailability(
    { id: 'e2', name: 'unreadable.mp4', path: okFile },
    {
      projectId: 'p1',
      workspaceRoot: ws,
      fsOps: {
        stat: p => fs.stat(p),
        access: async () => {
          const err = new Error('unreadable');
          err.code = 'EACCES';
          throw err;
        }
      }
    }
  );
  assert.equal(unreadable.status, 'unresolved');
  assert.match(unreadable.reason, /not readable/i);

  // Disconnected UNC path returning ENOENT must NOT falsely claim missing!
  const unc = await checkSingleMediaAvailability(
    { id: 'e3', name: 'share.mp4', path: '\\\\nas-server\\share\\video.mp4' },
    {
      projectId: 'p1',
      workspaceRoot: 'C:\\FramePilot\\workspace',
      platform: 'win32',
      fsOps: {
        stat: async () => {
          const err = new Error('gone');
          err.code = 'ENOENT';
          throw err;
        },
        access: async () => {}
      }
    }
  );
  assert.equal(unc.status, 'unresolved');
  assert.equal(unc.isUncPath, true);

  // Project scan isolates bad items so healthy items still report available
  const projReport = await checkProjectMediaAvailability(
    {
      id: 'p1',
      media: [
        { id: 'ok', name: 'ok.mp4', path: okFile },
        { id: 'rel', name: 'rel.mp4', path: 'relative/clip.mp4' },
        { id: 'uri', name: 'uri.mp4', path: 'https://example.com/a.mp4' },
        { id: 'dir', name: 'folder', path: dir },
        { id: 'empty', name: 'empty', path: '' }
      ]
    },
    { workspaceRoot: ws }
  );
  assert.deepEqual(projReport.counts, { total: 5, available: 1, missing: 0, unresolved: 4 });
});

test('7-8 & 11. relinking external reference preserves media ID, streams, classification, external ownership, and creates zero copies', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const oldPath = path.join(extDir, 'old-name.mp4');
  const newPath = path.join(extDir, 'moved-name.mp4');
  const payload = Buffer.from('moved-original-media-bytes');
  await fs.writeFile(newPath, payload);
  const beforeNewStat = await fs.stat(newPath);

  const streams = [
    { id: 'm-ext:stream:0', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', syncReference: true, sourceLabel: 'MainScreen' }
  ];
  const project = {
    id: 'p1',
    name: 'P1',
    media: [
      {
        id: 'm-ext',
        name: 'old-name.mp4',
        path: oldPath,
        sizeBytes: 999,
        streams,
        storage: buildExternalReferenceStorageMetadata({ originalPath: oldPath })
      }
    ],
    edl: { version: 2, edlHash: 'abc123', segments: [{ id: 's1' }] },
    sync: { version: 1, referenceStreamId: 'm-ext:stream:0', results: {} }
  };

  const reg = createOperationRegistry();
  const res = await relinkProjectMedia({
    mediaId: 'm-ext',
    targetPath: newPath,
    targetProjectId: 'p1',
    workspaceRoot: ws,
    loadTargetProject: async () => project,
    saveTargetProject: async (_id, latest, updated) => {
      project.media = latest.media.map(m => (m.id === updated.id ? updated : m));
    },
    probeFn: async () => FAKE_PROBE,
    operationRegistry: reg
  });

  assert.equal(reg.listActive().length, 0);
  assert.equal(res.ownershipChanged, false);
  assert.equal(res.availability.status, 'available');
  assert.equal(res.media.id, 'm-ext');
  assert.deepEqual(res.media.streams, streams);
  assert.equal(res.media.path, path.resolve(newPath));
  assert.equal(res.media.sizeBytes, payload.length);
  assert.equal(res.media.storage.kind, 'external_local_reference');
  assert.equal(res.media.storage.ownership, 'external');
  assert.equal(res.media.storage.provenance, 'external_reference');
  assert.equal(res.media.storage.managedPath, null);
  // Zero copies created in workspace/<projectId>
  assert.deepEqual(await fs.readdir(path.join(ws, 'p1')).catch(() => []), []);
  // Selected file untouched
  const afterNewStat = await fs.stat(newPath);
  assert.equal(afterNewStat.size, beforeNewStat.size);
  assert.equal(afterNewStat.mtimeMs, beforeNewStat.mtimeMs);
  // EDL and sync untouched
  assert.equal(project.edl.edlHash, 'abc123');
  assert.equal(project.sync.referenceStreamId, 'm-ext:stream:0');
});

test('managed media relink to external file requires explicit confirmation and updates ownership honestly', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const missingManaged = path.join(ws, 'p1', 'gone-copy.mp4');
  const replacement = path.join(extDir, 'restored-external.mp4');
  await fs.writeFile(replacement, Buffer.alloc(128));

  const project = {
    id: 'p1',
    media: [
      {
        id: 'm-mgd',
        name: 'gone-copy.mp4',
        path: missingManaged,
        sizeBytes: 128,
        streams: [],
        storage: buildManagedLocalStorageMetadata({ mediaPath: missingManaged, projectId: 'p1', workspaceRoot: ws })
      }
    ]
  };
  const reg = createOperationRegistry();

  // Without confirmation -> 409 OWNERSHIP_TRANSITION_REQUIRED, project unchanged
  await assert.rejects(
    () => relinkProjectMedia({
      mediaId: 'm-mgd',
      targetPath: replacement,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => project,
      saveTargetProject: async () => { throw new Error('must not save'); },
      probeFn: async () => FAKE_PROBE,
      operationRegistry: reg,
      confirmExternalTransition: false
    }),
    err => err instanceof LocalImportError && err.statusCode === 409 && err.code === 'OWNERSHIP_TRANSITION_REQUIRED'
  );
  assert.equal(project.media[0].path, missingManaged);
  assert.equal(reg.listActive().length, 0);

  // With explicit confirmation -> transitions honestly to external_local_reference
  const res = await relinkProjectMedia({
    mediaId: 'm-mgd',
    targetPath: replacement,
    targetProjectId: 'p1',
    workspaceRoot: ws,
    loadTargetProject: async () => project,
    saveTargetProject: async (_id, latest, updated) => {
      project.media = latest.media.map(m => (m.id === updated.id ? updated : m));
    },
    probeFn: async () => FAKE_PROBE,
    operationRegistry: reg,
    confirmExternalTransition: true
  });
  assert.equal(res.ownershipChanged, true);
  assert.equal(res.media.storage.kind, 'external_local_reference');
  assert.equal(res.media.storage.ownership, 'external');
  assert.equal(res.media.storage.managedPath, null);
  assert.equal(reg.listActive().length, 0);
});

test('9, 10, 13. invalid inputs, cancellation, probe failure leave record intact and clean up operation registry', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const good = path.join(extDir, 'good.mp4');
  const txt = path.join(extDir, 'bad.txt');
  const empty = path.join(extDir, 'empty.mp4');
  await fs.writeFile(good, Buffer.alloc(64));
  await fs.writeFile(txt, 'txt');
  await fs.writeFile(empty, Buffer.alloc(0));

  const project = {
    id: 'p1',
    media: [{ id: 'm1', name: 'old.mp4', path: path.join(extDir, 'missing.mp4'), sizeBytes: 10, streams: [] }]
  };
  const reg = createOperationRegistry();
  let saveCalls = 0;
  const save = async () => { saveCalls++; };

  for (const badPath of [txt, empty, extDir, 'https://example.com/a.mp4', 'relative.mp4']) {
    await assert.rejects(() => relinkProjectMedia({
      mediaId: 'm1',
      targetPath: badPath,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => project,
      saveTargetProject: save,
      probeFn: async () => FAKE_PROBE,
      operationRegistry: reg
    }));
  }

  // Cancellation
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => relinkProjectMedia({
      mediaId: 'm1',
      targetPath: good,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => project,
      saveTargetProject: save,
      probeFn: async () => FAKE_PROBE,
      operationRegistry: reg,
      signal: ac.signal
    }),
    { code: 'ABORTED' }
  );

  // Probe failure
  await assert.rejects(
    () => relinkProjectMedia({
      mediaId: 'm1',
      targetPath: good,
      targetProjectId: 'p1',
      workspaceRoot: ws,
      loadTargetProject: async () => project,
      saveTargetProject: save,
      probeFn: async () => { throw new Error('bad container'); },
      operationRegistry: reg
    }),
    /bad container/
  );

  assert.equal(saveCalls, 0);
  assert.equal(reg.listActive().length, 0);
  assert.equal(project.media[0].path, path.join(extDir, 'missing.mp4'));
});

test('12 & 14. active relink blocks project switch with 409 PROJECT_OPERATION_ACTIVE and API serves availability read-only', async t => {
  const ws = await makeTempDir(t, 'fp-m4-api-');
  const legacyMissing = path.join(ws, 'p1', 'legacy-missing.mp4');
  const p1 = { id: 'p1', name: 'P1', media: [{ id: 'leg1', name: 'legacy-missing.mp4', path: legacyMissing, sizeBytes: 10, streams: [] }], deliverables: [] };
  const p2 = { id: 'p2', name: 'P2', media: [], deliverables: [] };
  await fs.mkdir(path.join(ws, 'projects'), { recursive: true });
  await fs.writeFile(path.join(ws, 'projects', 'p1.json'), JSON.stringify(p1));
  await fs.writeFile(path.join(ws, 'projects', 'p2.json'), JSON.stringify(p2));
  await fs.writeFile(path.join(ws, 'project.json'), JSON.stringify(p1));

  // Verify registry blocking payload directly for relink op
  const reg = createOperationRegistry();
  const op = reg.start({ type: 'relink', projectId: 'p1', mediaIds: ['leg1'], label: 'relink' });
  const payload = reg.buildSwitchBlockedPayload('p1');
  assert.equal(payload.code, 'PROJECT_OPERATION_ACTIVE');
  assert.deepEqual(payload.blockingTypes, ['relink']);
  reg.finish(op.id);
  assert.equal(reg.listActive().length, 0);

  // Live isolated API test for read-only /api/media/availability & legacy compatibility
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['server/index.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: ws, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => proc.kill('SIGTERM'));
  await waitForServer(baseUrl);

  const availRes = await fetch(`${baseUrl}/api/media/availability`);
  assert.equal(availRes.status, 200);
  const avail = await availRes.json();
  assert.deepEqual(avail.counts, { total: 1, available: 0, missing: 1, unresolved: 0 });
  assert.equal(avail.items[0].metadataStatus, 'legacy_inferred');
  assert.equal(avail.items[0].ownership, 'managed');

  // Legacy project snapshot was NOT rewritten
  const diskP1 = JSON.parse(await fs.readFile(path.join(ws, 'projects', 'p1.json'), 'utf8'));
  assert.equal('storage' in diskP1.media[0], false);

  // Cross-origin relink call rejected with 403
  const crossRes = await fetch(`${baseUrl}/api/media/leg1/relink`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ filePath: 'C:\\nope.mp4' })
  });
  assert.equal(crossRes.status, 403);
  assert.equal((await crossRes.json()).code, 'LOCAL_ACCESS_REQUIRED');
});
