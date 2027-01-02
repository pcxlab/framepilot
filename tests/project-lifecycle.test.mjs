import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_DELETE_JOURNAL_DIRNAME,
  ProjectLifecycleError,
  archiveProject,
  createProjectDeletePreview,
  createProjectDeleteTokenSigner,
  deleteProject,
  evaluateProjectDeletionEligibility,
  reconcilePendingProjectDeletions,
  restoreProject
} from '../server/project-lifecycle.mjs';
import { DELETE_JOURNAL_DIRNAME } from '../server/media-delete.mjs';
import {
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata
} from '../server/media-storage.mjs';
import { createOperationRegistry } from '../server/operations.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeTempDir(t, prefix = 'fp-m7-test-') {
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

test('Archive & Restore: persists cleanly, preserves all fields, refuses active/busy, and is idempotent', async () => {
  const store = new Map([
    ['p1', { id: 'p1', name: 'Active', media: [{ id: 'm1' }], edl: { version: 3 }, sync: { status: 'synchronized' } }],
    ['p2', { id: 'p2', name: 'Inactive', custom: 'keep', media: [{ id: 'm2' }], edl: { version: 7 }, sync: { status: 'needs_review' } }]
  ]);
  const reg = createOperationRegistry();

  // Active project cannot be archived
  await assert.rejects(
    () => archiveProject({
      projectId: 'p1', activeProjectId: 'p1',
      loadProject: async id => store.get(id),
      saveProject: async p => store.set(p.id, p),
      operationRegistry: reg
    }),
    err => err instanceof ProjectLifecycleError && err.code === 'ACTIVE_PROJECT_CANNOT_ARCHIVE'
  );

  // Active operation blocks archive
  const op = reg.start({ type: 'render', projectId: 'p2' });
  await assert.rejects(
    () => archiveProject({
      projectId: 'p2', activeProjectId: 'p1',
      loadProject: async id => store.get(id),
      saveProject: async p => store.set(p.id, p),
      operationRegistry: reg
    }),
    { code: 'OPERATION_ACTIVE' }
  );
  reg.finish(op.id);

  // Archive succeeds & preserves unrelated fields
  const arch = await archiveProject({
    projectId: 'p2', activeProjectId: 'p1', reason: 'Finished',
    loadProject: async id => store.get(id),
    saveProject: async p => store.set(p.id, p),
    operationRegistry: reg
  });
  assert.equal(arch.archived, true);
  assert.equal(arch.alreadyArchived, false);
  assert.ok(store.get('p2').archivedAt);
  assert.equal(store.get('p2').custom, 'keep');
  assert.deepEqual(store.get('p2').edl, { version: 7 });
  assert.deepEqual(store.get('p2').sync, { status: 'needs_review' });

  // Idempotent archive
  const arch2 = await archiveProject({
    projectId: 'p2', activeProjectId: 'p1',
    loadProject: async id => store.get(id),
    saveProject: async p => store.set(p.id, p),
    operationRegistry: reg
  });
  assert.equal(arch2.alreadyArchived, true);

  // Restore succeeds & is idempotent
  const rest = await restoreProject({
    projectId: 'p2',
    loadProject: async id => store.get(id),
    saveProject: async p => store.set(p.id, p),
    operationRegistry: reg
  });
  assert.equal(rest.archived, false);
  assert.equal(store.get('p2').archivedAt, null);

  const rest2 = await restoreProject({
    projectId: 'p2',
    loadProject: async id => store.get(id),
    saveProject: async p => store.set(p.id, p),
    operationRegistry: reg
  });
  assert.equal(rest2.alreadyActive, true);
  assert.equal(reg.listActive().length, 0);

  // Unknown project returns 404
  await assert.rejects(
    () => archiveProject({ projectId: 'nope', activeProjectId: 'p1', loadProject: async () => null, saveProject: async () => {} }),
    { statusCode: 404, code: 'PROJECT_NOT_FOUND' }
  );
});

test('Preview & Delete: deletes exact owned manifest including EDL archives, retains external files, leaves other projects untouched', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t);
  const extFile = path.join(extDir, 'external-orig.mp4');
  const ownedMedia = path.join(ws, 'p-del', 'owned.mp4');
  const deliv = path.join(ws, 'p-del', 'deliverables', 'out.mp4');
  const otherMedia = path.join(ws, 'p-active', 'keep.mp4');

  await fs.mkdir(path.dirname(deliv), { recursive: true });
  await fs.mkdir(path.dirname(otherMedia), { recursive: true });
  await fs.writeFile(extFile, Buffer.from('external-keep-bytes'));
  await fs.writeFile(ownedMedia, Buffer.from('owned-delete-bytes'));
  await fs.writeFile(deliv, Buffer.from('deliv-delete-bytes'));
  await fs.writeFile(otherMedia, Buffer.from('active-keep-bytes'));

  const pActive = { id: 'p-active', name: 'Active Proj', media: [{ id: 'm-act', name: 'keep.mp4', path: otherMedia, sizeBytes: 17, streams: [] }] };
  const pDel = {
    id: 'p-del',
    name: 'Delete Me',
    media: [
      { id: 'm-own', name: 'owned.mp4', path: ownedMedia, sizeBytes: 18, streams: [], storage: buildManagedLocalStorageMetadata({ mediaPath: ownedMedia, projectId: 'p-del', workspaceRoot: ws }) },
      { id: 'm-ext', name: 'external-orig.mp4', path: extFile, sizeBytes: 19, streams: [], storage: buildExternalReferenceStorageMetadata({ originalPath: extFile }) }
    ]
  };
  await writeJson(path.join(ws, 'projects', 'p-active.json'), pActive);
  await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
  await writeJson(path.join(ws, 'projects', 'p-del.edl-v1.json'), { id: 'p-del', edl: { version: 1 } });

  const signer = createProjectDeleteTokenSigner();
  const reg = createOperationRegistry();

  const preview = await createProjectDeletePreview({
    projectId: 'p-del',
    activeProjectId: 'p-active',
    workspaceRoot: ws,
    loadProject: async id => (id === 'p-del' ? pDel : pActive),
    operationRegistry: reg,
    tokenSigner: signer
  });

  assert.equal(preview.eligible, true);
  assert.equal(preview.retainedFiles.length, 1);
  assert.equal(preview.retainedFiles[0].name, 'external-orig.mp4');
  assert.ok(preview.candidates.some(c => c.category === 'snapshot'));
  assert.ok(preview.candidates.some(c => c.category === 'edl_archive'));
  assert.ok(preview.candidates.some(c => c.category === 'media'));
  assert.ok(preview.candidates.some(c => c.category === 'deliverables'));

  const res = await deleteProject({
    projectId: 'p-del',
    confirmationToken: preview.confirmationToken,
    tokenSigner: signer,
    activeProjectId: 'p-active',
    workspaceRoot: ws,
    loadProject: async id => (id === 'p-del' ? pDel : pActive),
    operationRegistry: reg
  });

  assert.equal(res.deleted, true);
  assert.equal(res.retainedFiles.length, 1);
  await assert.rejects(() => fs.stat(path.join(ws, 'p-del')), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(path.join(ws, 'projects', 'p-del.json')), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(path.join(ws, 'projects', 'p-del.edl-v1.json')), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(path.join(ws, PROJECT_DELETE_JOURNAL_DIRNAME)), { code: 'ENOENT' });

  // External file and other project completely untouched!
  assert.equal(await fs.readFile(extFile, 'utf8'), 'external-keep-bytes');
  assert.equal(await fs.readFile(otherMedia, 'utf8'), 'active-keep-bytes');
  assert.ok(await fs.stat(path.join(ws, 'projects', 'p-active.json')));
  assert.equal(reg.listActive().length, 0);
});

test('Eligibility blockers: active project, shared media, other-project sidecar, corrupt scan, hardlink, ambiguous ownership, pending journals, active ops', async t => {
  const ws = await makeTempDir(t);
  const owned = path.join(ws, 'p-del', 'owned.mp4');
  await fs.mkdir(path.dirname(owned), { recursive: true });
  await fs.writeFile(owned, Buffer.from('bytes'));

  const pDel = {
    id: 'p-del', name: 'Target',
    media: [{ id: 'm1', name: 'owned.mp4', path: owned, sizeBytes: 5, streams: [] }]
  };
  await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
  await writeJson(path.join(ws, 'projects', 'p-other.json'), { id: 'p-other', name: 'Other', media: [] });

  // 1. Active project
  const activeDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-del', workspaceRoot: ws, loadProject: async () => pDel
  });
  assert.ok(activeDec.blockers.some(b => b.code === 'ACTIVE_PROJECT_PROTECTED'));

  // 2. Active operation
  const reg = createOperationRegistry();
  const op = reg.start({ type: 'sync', projectId: 'p-other' });
  const opDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-other', workspaceRoot: ws, loadProject: async () => pDel, operationRegistry: reg
  });
  assert.ok(opDec.blockers.some(b => b.code === 'OPERATION_ACTIVE'));
  reg.finish(op.id);

  // 3. Pending M6 journal
  await writeJson(path.join(ws, DELETE_JOURNAL_DIRNAME, 'pending.json'), { state: 'quarantined' });
  const jDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-other', workspaceRoot: ws, loadProject: async () => pDel
  });
  assert.ok(jDec.blockers.some(b => b.code === 'PENDING_MEDIA_DELETE_JOURNAL'));
  await fs.rm(path.join(ws, DELETE_JOURNAL_DIRNAME), { recursive: true, force: true });

  // 4. Shared media referenced by another project
  await writeJson(path.join(ws, 'projects', 'p-other.json'), {
    id: 'p-other', name: 'Other', media: [{ id: 'm-ref', name: 'owned.mp4', path: owned, sizeBytes: 5, streams: [] }]
  });
  const shDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-other', workspaceRoot: ws, loadProject: async () => pDel
  });
  assert.ok(shDec.blockers.some(b => b.code === 'SHARED_ACROSS_PROJECTS'));

  // 5. Other-project sidecar ref
  await writeJson(path.join(ws, 'projects', 'p-other.json'), { id: 'p-other', name: 'Other', media: [] });
  await writeJson(path.join(ws, 'p-other', 'proposals.json'), [
    { id: 'pr1', proposedEdl: { segments: [{ video: { mediaId: 'm1', streamId: 'm1:stream:0' } }] } }
  ]);
  const scDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-other', workspaceRoot: ws, loadProject: async () => pDel
  });
  assert.ok(scDec.blockers.some(b => b.code === 'REFERENCED_BY_OTHER_PROJECT_SIDECAR'));

  // 6. Corrupt sidecar scan
  await fs.writeFile(path.join(ws, 'p-other', 'proposals.json'), '{bad-json');
  const incDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-other', workspaceRoot: ws, loadProject: async () => pDel
  });
  assert.ok(incDec.blockers.some(b => b.code === 'SCAN_INCOMPLETE'));
  await fs.rm(path.join(ws, 'p-other', 'proposals.json'));

  // 7. Hardlink detected
  const hl = path.join(ws, 'p-del', 'owned-link.mp4');
  await fs.link(owned, hl);
  const hlDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-other', workspaceRoot: ws, loadProject: async () => pDel
  });
  assert.ok(hlDec.blockers.some(b => b.code === 'HARDLINK_DETECTED'));
  await fs.rm(hl);

  // 8. Ambiguous ownership
  const pAmb = { id: 'p-del', name: 'Target', media: [{ id: 'm-amb', name: 'rel.mp4', path: 'relative/rel.mp4', streams: [] }] };
  const ambDec = await evaluateProjectDeletionEligibility({
    projectId: 'p-del', activeProjectId: 'p-other', workspaceRoot: ws, loadProject: async () => pAmb
  });
  assert.ok(ambDec.blockers.some(b => b.code === 'AMBIGUOUS_OWNERSHIP'));
});

test('Token mismatch, stale manifest, quarantine failure rollback, and idempotent crash recovery', async t => {
  const ws = await makeTempDir(t);
  const owned = path.join(ws, 'p-del', 'owned.mp4');
  await fs.mkdir(path.dirname(owned), { recursive: true });
  await fs.writeFile(owned, Buffer.from('original-bytes'));

  const pDel = { id: 'p-del', name: 'Del', media: [{ id: 'm1', name: 'owned.mp4', path: owned, sizeBytes: 14, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
  await writeJson(path.join(ws, 'projects', 'p-keep.json'), { id: 'p-keep', name: 'Keep', media: [] });

  const signer = createProjectDeleteTokenSigner();
  const reg = createOperationRegistry();
  const preview = await createProjectDeletePreview({
    projectId: 'p-del', activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, operationRegistry: reg, tokenSigner: signer
  });

  // Wrong project token rejected
  await assert.rejects(
    () => deleteProject({
      projectId: 'p-other', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, operationRegistry: reg
    }),
    { code: 'CONFIRMATION_TOKEN_MISMATCH' }
  );

  // Generic token rejected
  await assert.rejects(
    () => deleteProject({
      projectId: 'p-del', confirmationToken: 'true', tokenSigner: signer,
      activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, operationRegistry: reg
    }),
    { code: 'INVALID_CONFIRMATION_TOKEN' }
  );

  // Quarantine rename failure leaves original state intact
  await assert.rejects(
    () => deleteProject({
      projectId: 'p-del', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, operationRegistry: reg,
      fsOps: { rename: async () => { const e = new Error('locked'); e.code = 'EBUSY'; throw e; } }
    }),
    { code: 'FILESYSTEM_DELETE_FAILED' }
  );
  assert.equal(await fs.readFile(owned, 'utf8'), 'original-bytes');
  assert.ok(await fs.stat(path.join(ws, 'projects', 'p-del.json')));

  // Stale manifest after file changes rejected
  await fs.writeFile(owned, Buffer.from('original-bytes-MODIFIED'));
  await assert.rejects(
    () => deleteProject({
      projectId: 'p-del', confirmationToken: preview.confirmationToken, tokenSigner: signer,
      activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, operationRegistry: reg
    }),
    { code: 'PREVIEW_STALE' }
  );

  // Crash recovery: `quarantined` restores dir & snapshot; `committed` finalizes deletion; idempotent on repeat
  const jRoot = path.join(ws, PROJECT_DELETE_JOURNAL_DIRNAME);
  const stage1 = path.join(jRoot, 'op-restore');
  await fs.mkdir(path.join(stage1, 'project-dir'), { recursive: true });
  await fs.mkdir(path.join(stage1, 'snapshots'), { recursive: true });
  await fs.writeFile(path.join(stage1, 'project-dir', 'r.mp4'), 'restored-file');
  await fs.writeFile(path.join(stage1, 'snapshots', 'p-r.json'), '{"id":"p-r"}');
  await writeJson(path.join(jRoot, 'op-restore.json'), {
    opId: 'op-restore', state: 'quarantined', stageDir: stage1,
    items: [
      { kind: 'project_dir', originalPath: path.join(ws, 'p-r'), quarantinePath: path.join(stage1, 'project-dir') },
      { kind: 'snapshot', originalPath: path.join(ws, 'projects', 'p-r.json'), quarantinePath: path.join(stage1, 'snapshots', 'p-r.json') }
    ]
  });

  const stage2 = path.join(jRoot, 'op-commit');
  await fs.mkdir(stage2, { recursive: true });
  await fs.writeFile(path.join(stage2, 'leftover.bin'), 'gone');
  await writeJson(path.join(jRoot, 'op-commit.json'), {
    opId: 'op-commit', state: 'committed', stageDir: stage2, items: []
  });

  const rec1 = await reconcilePendingProjectDeletions(ws);
  assert.equal(rec1.restored, 1);
  assert.equal(rec1.finalized, 1);
  assert.equal(await fs.readFile(path.join(ws, 'p-r', 'r.mp4'), 'utf8'), 'restored-file');
  assert.ok(await fs.stat(path.join(ws, 'projects', 'p-r.json')));
  await assert.rejects(() => fs.stat(jRoot), { code: 'ENOENT' });

  // Second run is idempotent no-op
  const rec2 = await reconcilePendingProjectDeletions(ws);
  assert.deepEqual(rec2, { scanned: 0, restored: 0, finalized: 0, errors: [] });
});

test('HTTP API: archive, restore, open-blocked-when-archived, preview -> delete, and no EDL-archive resurrection', async t => {
  const ws = await makeTempDir(t, 'fp-m7-api-');
  const pActive = { id: 'p-act', name: 'Active', media: [], deliverables: [] };
  const pArch = { id: 'p-arch', name: 'ArchiveMe', media: [], deliverables: [] };
  await writeJson(path.join(ws, 'projects', 'p-act.json'), pActive);
  await writeJson(path.join(ws, 'projects', 'p-arch.json'), pArch);
  await writeJson(path.join(ws, 'projects', 'p-arch.edl-v1.json'), { id: 'p-arch', name: 'ArchiveMe', edl: { version: 1 } });
  await writeJson(path.join(ws, 'project.json'), pActive);

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['server/index.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: ws, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => proc.kill('SIGTERM'));
  await waitForServer(baseUrl);

  // Archive p-arch
  const archRes = await fetch(`${baseUrl}/api/projects/p-arch/archive`, { method: 'POST' });
  assert.equal(archRes.status, 200);
  assert.equal((await archRes.json()).archived, true);

  // Opening archived project is rejected with 409
  const openArchRes = await fetch(`${baseUrl}/api/projects/p-arch/open`, { method: 'POST' });
  assert.equal(openArchRes.status, 409);
  assert.equal((await openArchRes.json()).code, 'PROJECT_ARCHIVED');

  // Restore p-arch
  const restRes = await fetch(`${baseUrl}/api/projects/p-arch/restore`, { method: 'POST' });
  assert.equal(restRes.status, 200);
  assert.equal((await restRes.json()).archived, false);

  // Delete preview -> confirm delete
  const prevRes = await fetch(`${baseUrl}/api/projects/p-arch/delete-preview`, { method: 'POST' });
  assert.equal(prevRes.status, 200);
  const prev = await prevRes.json();
  assert.equal(prev.eligible, true);

  const delRes = await fetch(`${baseUrl}/api/projects/p-arch/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirmationToken: prev.confirmationToken })
  });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).deleted, true);

  // Verify deleted project does NOT appear in GET /api/projects (no EDL-archive resurrection)
  const listRes = await fetch(`${baseUrl}/api/projects`);
  const list = await listRes.json();
  assert.equal(list.projects.some(p => p.id === 'p-arch'), false);
  assert.equal(list.projects.some(p => p.id === 'p-act'), true);
});
