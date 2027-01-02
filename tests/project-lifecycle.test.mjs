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
  QUARANTINE_RENAME_BACKOFF_MS,
  QUARANTINE_RENAME_MAX_ATTEMPTS,
  ProjectLifecycleError,
  archiveProject,
  createProjectDeletePreview,
  createProjectDeleteTokenSigner,
  deleteProject,
  evaluateProjectDeletionEligibility,
  reconcilePendingProjectDeletions,
  restoreProject
} from '../server/project-lifecycle.mjs';
import { loadConfigFromFile } from 'vite';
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
      sleepFn: async () => {},
      logger: () => {},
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

test('Quarantine rename retry: EPERM then success proceeds cleanly with safe diagnostics and no duplicate journal items', async t => {
  const ws = await makeTempDir(t, 'fp-m7-retry-eperm-');
  const owned = path.join(ws, 'p-del', 'owned.mp4');
  await fs.mkdir(path.dirname(owned), { recursive: true });
  await fs.writeFile(owned, Buffer.from('retry-bytes'));

  const pDel = { id: 'p-del', name: 'RetryEperm', media: [{ id: 'm1', name: 'owned.mp4', path: owned, sizeBytes: 11, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
  await writeJson(path.join(ws, 'projects', 'p-keep.json'), { id: 'p-keep', name: 'Keep', media: [] });

  const signer = createProjectDeleteTokenSigner();
  const reg = createOperationRegistry();
  const preview = await createProjectDeletePreview({
    projectId: 'p-del', activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, operationRegistry: reg, tokenSigner: signer
  });

  const delays = [];
  const logs = [];
  const recordedJournalItems = [];
  let dirAttempts = 0;

  const res = await deleteProject({
    projectId: 'p-del',
    confirmationToken: preview.confirmationToken,
    tokenSigner: signer,
    activeProjectId: 'p-keep',
    workspaceRoot: ws,
    loadProject: async () => pDel,
    operationRegistry: reg,
    sleepFn: async ms => { delays.push(ms); },
    logger: entry => { logs.push(entry); },
    fsOps: {
      writeJson: async (p, data) => {
        if (data?.state === 'quarantined') recordedJournalItems.push(...(data.items ?? []));
        await writeJson(p, data);
      },
      rename: async (src, dest) => {
        if (path.resolve(src) === path.resolve(path.join(ws, 'p-del'))) {
          dirAttempts++;
          if (dirAttempts === 1) {
            const err = new Error(`EPERM: operation not permitted, rename '${src}' -> '${dest}'`);
            err.code = 'EPERM';
            err.errno = -4048;
            err.syscall = 'rename';
            err.path = src;
            err.dest = dest;
            throw err;
          }
        }
        await fs.rename(src, dest);
      }
    }
  });

  assert.equal(res.deleted, true);
  assert.equal(dirAttempts, 2);
  assert.deepEqual(delays, [QUARANTINE_RENAME_BACKOFF_MS[0]]);
  // Exactly 2 planned items: project_dir + snapshot (no duplicates from retry)
  assert.equal(recordedJournalItems.length, 2);
  assert.deepEqual(recordedJournalItems.map(i => i.kind), ['project_dir', 'snapshot']);

  await assert.rejects(() => fs.stat(path.join(ws, 'p-del')), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(path.join(ws, 'projects', 'p-del.json')), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(path.join(ws, PROJECT_DELETE_JOURNAL_DIRNAME)), { code: 'ENOENT' });
  assert.equal(reg.listActive().length, 0);

  // Verify structured diagnostics (warn + recovered info) and absence of raw host root or secrets
  assert.equal(logs.length, 2);
  const warn = logs[0];
  assert.equal(warn.level, 'warn');
  assert.equal(warn.event, 'project_delete.quarantine_rename_failed');
  assert.equal(warn.phase, 'phase_a_quarantine');
  assert.ok(typeof warn.opId === 'string' && warn.opId.length > 0);
  assert.equal(warn.projectId, 'p-del');
  assert.equal(warn.itemKind, 'project_dir');
  assert.equal(warn.sourcePath, 'workspace/p-del');
  assert.match(warn.destPath, /^workspace\/\.project-delete-journal\/[^/]+\/project-dir$/);
  assert.equal(warn.attempt, 1);
  assert.equal(warn.maxAttempts, QUARANTINE_RENAME_MAX_ATTEMPTS);
  assert.equal(warn.retryable, true);
  assert.equal(warn.willRetry, true);
  assert.equal(warn.delayMs, QUARANTINE_RENAME_BACKOFF_MS[0]);
  assert.deepEqual(warn.error, {
    code: 'EPERM',
    errno: -4048,
    syscall: 'rename',
    path: 'workspace/p-del',
    dest: warn.destPath
  });
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes(ws), false);
  assert.equal(serialized.includes(preview.confirmationToken), false);

  assert.equal(logs[1].level, 'info');
  assert.equal(logs[1].event, 'project_delete.quarantine_rename_recovered');
  assert.equal(logs[1].attempt, 2);
});

test('Quarantine rename retry: EBUSY twice then success on final attempt completes transaction', async t => {
  const ws = await makeTempDir(t, 'fp-m7-retry-ebusy-');
  const owned = path.join(ws, 'p-del', 'owned.mp4');
  await fs.mkdir(path.dirname(owned), { recursive: true });
  await fs.writeFile(owned, Buffer.from('ebusy-bytes'));

  const pDel = { id: 'p-del', name: 'RetryEbusy', media: [{ id: 'm1', name: 'owned.mp4', path: owned, sizeBytes: 11, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
  await writeJson(path.join(ws, 'projects', 'p-keep.json'), { id: 'p-keep', name: 'Keep', media: [] });

  const signer = createProjectDeleteTokenSigner();
  const preview = await createProjectDeletePreview({
    projectId: 'p-del', activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, tokenSigner: signer
  });

  const delays = [];
  const logs = [];
  let attempts = 0;

  const res = await deleteProject({
    projectId: 'p-del',
    confirmationToken: preview.confirmationToken,
    tokenSigner: signer,
    activeProjectId: 'p-keep',
    workspaceRoot: ws,
    loadProject: async () => pDel,
    sleepFn: async ms => { delays.push(ms); },
    logger: entry => { logs.push(entry); },
    fsOps: {
      rename: async (src, dest) => {
        if (path.resolve(src) === path.resolve(path.join(ws, 'p-del'))) {
          attempts++;
          if (attempts < QUARANTINE_RENAME_MAX_ATTEMPTS) {
            const err = new Error('resource busy');
            err.code = 'EBUSY';
            err.errno = -4082;
            err.syscall = 'rename';
            err.path = src;
            err.dest = dest;
            throw err;
          }
        }
        await fs.rename(src, dest);
      }
    }
  });

  assert.equal(res.deleted, true);
  assert.equal(attempts, QUARANTINE_RENAME_MAX_ATTEMPTS);
  assert.deepEqual(delays, [...QUARANTINE_RENAME_BACKOFF_MS]);
  assert.equal(logs.filter(l => l.event === 'project_delete.quarantine_rename_failed').length, 2);
  assert.equal(logs[logs.length - 1].event, 'project_delete.quarantine_rename_recovered');
  assert.equal(logs[logs.length - 1].attempt, 3);
  await assert.rejects(() => fs.stat(path.join(ws, 'p-del')), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(path.join(ws, 'projects', 'p-del.json')), { code: 'ENOENT' });
});

test('Quarantine rename retry: persistent EPERM/EBUSY stops at attempt limit, rolls back, and keeps UI error safe', async t => {
  for (const code of ['EPERM', 'EBUSY']) {
    const ws = await makeTempDir(t, `fp-m7-exhaust-${code.toLowerCase()}-`);
    const owned = path.join(ws, 'p-del', 'owned.mp4');
    await fs.mkdir(path.dirname(owned), { recursive: true });
    await fs.writeFile(owned, Buffer.from(`keep-${code}`));

    const pDel = { id: 'p-del', name: 'Exhaust', media: [{ id: 'm1', name: 'owned.mp4', path: owned, sizeBytes: 4 + code.length, streams: [] }] };
    await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
    await writeJson(path.join(ws, 'projects', 'p-del.edl-v1.json'), { id: 'p-del', edl: { version: 1 } });
    await writeJson(path.join(ws, 'projects', 'p-keep.json'), { id: 'p-keep', name: 'Keep', media: [] });

    const signer = createProjectDeleteTokenSigner();
    const preview = await createProjectDeletePreview({
      projectId: 'p-del', activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, tokenSigner: signer
    });

    const delays = [];
    const logs = [];
    let failCount = 0;

    await assert.rejects(
      () => deleteProject({
        projectId: 'p-del',
        confirmationToken: preview.confirmationToken,
        tokenSigner: signer,
        activeProjectId: 'p-keep',
        workspaceRoot: ws,
        loadProject: async () => pDel,
        sleepFn: async ms => { delays.push(ms); },
        logger: entry => { logs.push(entry); },
        fsOps: {
          rename: async (src, dest) => {
            // Fail on the EDL archive (after project_dir already moved) to verify rollback runs too
            if (path.basename(src) === 'p-del.edl-v1.json' && dest.includes(PROJECT_DELETE_JOURNAL_DIRNAME)) {
              failCount++;
              const err = new Error(`${code} on ${src}`);
              err.code = code;
              err.errno = code === 'EPERM' ? -4048 : -4082;
              err.syscall = 'rename';
              err.path = src;
              err.dest = dest;
              throw err;
            }
            await fs.rename(src, dest);
          }
        }
      }),
      err => {
        assert.equal(err.code, 'FILESYSTEM_DELETE_FAILED');
        assert.equal(err.statusCode, 409);
        assert.equal(err.message, `Could not quarantine project data (${code}). Original project remains intact.`);
        assert.equal(err.message.includes(ws), false);
        return true;
      }
    );

    assert.equal(failCount, QUARANTINE_RENAME_MAX_ATTEMPTS);
    assert.deepEqual(delays, [...QUARANTINE_RENAME_BACKOFF_MS]);
    assert.equal(logs.length, QUARANTINE_RENAME_MAX_ATTEMPTS);
    assert.equal(logs[logs.length - 1].level, 'error');
    assert.equal(logs[logs.length - 1].willRetry, false);
    assert.equal(logs[logs.length - 1].attempt, QUARANTINE_RENAME_MAX_ATTEMPTS);
    assert.equal(logs[logs.length - 1].itemKind, 'edl_archive');

    // Rollback restored project_dir and kept snapshot + EDL archive + cleaned journal
    assert.equal(await fs.readFile(owned, 'utf8'), `keep-${code}`);
    assert.ok(await fs.stat(path.join(ws, 'projects', 'p-del.json')));
    assert.ok(await fs.stat(path.join(ws, 'projects', 'p-del.edl-v1.json')));
    await assert.rejects(() => fs.stat(path.join(ws, PROJECT_DELETE_JOURNAL_DIRNAME)), { code: 'ENOENT' });
  }
});

test('Quarantine rename retry: non-retryable error fails immediately and throwing logger does not mask error', async t => {
  const ws = await makeTempDir(t, 'fp-m7-nonretry-');
  const owned = path.join(ws, 'p-del', 'owned.mp4');
  await fs.mkdir(path.dirname(owned), { recursive: true });
  await fs.writeFile(owned, Buffer.from('stay-put'));

  const pDel = { id: 'p-del', name: 'NonRetry', media: [{ id: 'm1', name: 'owned.mp4', path: owned, sizeBytes: 8, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
  await writeJson(path.join(ws, 'projects', 'p-keep.json'), { id: 'p-keep', name: 'Keep', media: [] });

  const signer = createProjectDeleteTokenSigner();
  const preview = await createProjectDeletePreview({
    projectId: 'p-del', activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, tokenSigner: signer
  });

  const delays = [];
  let attempts = 0;

  await assert.rejects(
    () => deleteProject({
      projectId: 'p-del',
      confirmationToken: preview.confirmationToken,
      tokenSigner: signer,
      activeProjectId: 'p-keep',
      workspaceRoot: ws,
      loadProject: async () => pDel,
      sleepFn: async ms => { delays.push(ms); },
      logger: () => { throw new Error('LOGGER_FAILURE_MUST_BE_SWALLOWED'); },
      fsOps: {
        rename: async (src, dest) => {
          attempts++;
          const err = new Error('cross-device link');
          err.code = 'EXDEV';
          err.syscall = 'rename';
          err.path = src;
          err.dest = dest;
          throw err;
        }
      }
    }),
    err => {
      assert.equal(err.code, 'FILESYSTEM_DELETE_FAILED');
      assert.equal(err.message, 'Could not quarantine project data (EXDEV). Original project remains intact.');
      return true;
    }
  );

  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
  assert.equal(await fs.readFile(owned, 'utf8'), 'stay-put');
  assert.ok(await fs.stat(path.join(ws, 'projects', 'p-del.json')));
  await assert.rejects(() => fs.stat(path.join(ws, PROJECT_DELETE_JOURNAL_DIRNAME)), { code: 'ENOENT' });
});

test('Quarantine rename retry: Phase B commit boundary retries transient EPERM and rolls back on exhaustion', async t => {
  const ws = await makeTempDir(t, 'fp-m7-phaseb-');
  const owned = path.join(ws, 'p-del', 'owned.mp4');
  await fs.mkdir(path.dirname(owned), { recursive: true });
  await fs.writeFile(owned, Buffer.from('phaseb-bytes'));

  const pDel = { id: 'p-del', name: 'PhaseB', media: [{ id: 'm1', name: 'owned.mp4', path: owned, sizeBytes: 12, streams: [] }] };
  await writeJson(path.join(ws, 'projects', 'p-del.json'), pDel);
  await writeJson(path.join(ws, 'projects', 'p-keep.json'), { id: 'p-keep', name: 'Keep', media: [] });

  const signer = createProjectDeleteTokenSigner();
  const preview = await createProjectDeletePreview({
    projectId: 'p-del', activeProjectId: 'p-keep', workspaceRoot: ws, loadProject: async () => pDel, tokenSigner: signer
  });

  const logs = [];
  const delays = [];
  let snapAttempts = 0;

  await assert.rejects(
    () => deleteProject({
      projectId: 'p-del',
      confirmationToken: preview.confirmationToken,
      tokenSigner: signer,
      activeProjectId: 'p-keep',
      workspaceRoot: ws,
      loadProject: async () => pDel,
      sleepFn: async ms => { delays.push(ms); },
      logger: entry => { logs.push(entry); },
      fsOps: {
        rename: async (src, dest) => {
          if (path.resolve(src) === path.resolve(path.join(ws, 'projects', 'p-del.json')) && dest.includes(PROJECT_DELETE_JOURNAL_DIRNAME)) {
            snapAttempts++;
            const err = new Error('locked snapshot');
            err.code = 'EPERM';
            err.syscall = 'rename';
            err.path = src;
            err.dest = dest;
            throw err;
          }
          await fs.rename(src, dest);
        }
      }
    }),
    err => {
      assert.equal(err.code, 'SNAPSHOT_COMMIT_FAILED');
      assert.equal(err.statusCode, 500);
      assert.equal(err.message.includes(ws), false);
      return true;
    }
  );

  assert.equal(snapAttempts, QUARANTINE_RENAME_MAX_ATTEMPTS);
  assert.deepEqual(delays, [...QUARANTINE_RENAME_BACKOFF_MS]);
  assert.ok(logs.every(l => l.phase === 'phase_b_commit' && l.itemKind === 'snapshot'));
  assert.equal(await fs.readFile(owned, 'utf8'), 'phaseb-bytes');
  assert.ok(await fs.stat(path.join(ws, 'projects', 'p-del.json')));
  await assert.rejects(() => fs.stat(path.join(ws, PROJECT_DELETE_JOURNAL_DIRNAME)), { code: 'ENOENT' });
});

test('Vite config preserves proxy settings and excludes only the repository workspace directory from watching', async () => {
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, path.join(repoRoot, 'vite.config.ts'), repoRoot);
  assert.ok(loaded?.config);
  const proxyApi = loaded.config.server?.proxy?.['/api'];
  assert.ok(proxyApi && typeof proxyApi === 'object');
  assert.equal(proxyApi.timeout, 0);
  assert.equal(proxyApi.proxyTimeout, 0);

  const ignored = loaded.config.server?.watch?.ignored;
  assert.ok(Array.isArray(ignored));

  const expectedWs = path.resolve(repoRoot, 'workspace').replace(/\\/g, '/');
  assert.ok(ignored.includes(expectedWs), `Expected ignored to include "${expectedWs}", got ${JSON.stringify(ignored)}`);
  assert.ok(ignored.includes(`${expectedWs}/**`), `Expected ignored to include "${expectedWs}/**", got ${JSON.stringify(ignored)}`);

  // Confirm anchored patterns exclude repository workspace & dot-journals only, not app/server source paths
  const matchesWorkspaceOnly = p => {
    const norm = p.replace(/\\/g, '/');
    return norm === expectedWs || norm.startsWith(`${expectedWs}/`);
  };
  assert.equal(matchesWorkspaceOnly(path.join(repoRoot, 'workspace')), true);
  assert.equal(matchesWorkspaceOnly(path.join(repoRoot, 'workspace', '.project-delete-journal', 'op1', 'project-dir')), true);
  assert.equal(matchesWorkspaceOnly(path.join(repoRoot, 'workspace', '495fe694-9e6b-484b-9ae7-6d08e3ed3b7b', 'deliverables', 'out.mp4')), true);
  assert.equal(matchesWorkspaceOnly(path.join(repoRoot, 'workspace-other', 'file.ts')), false);
  assert.equal(matchesWorkspaceOnly(path.join(repoRoot, 'app', 'src', 'workspace', 'Component.tsx')), false);
  assert.equal(matchesWorkspaceOnly(path.join(repoRoot, 'app', 'src', 'App.tsx')), false);
  assert.equal(matchesWorkspaceOnly(path.join(repoRoot, 'server', 'project-lifecycle.mjs')), false);
});
