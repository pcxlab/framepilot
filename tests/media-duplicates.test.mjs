import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DUPLICATE_HASH_ALGORITHM,
  DUPLICATE_REPORT_SCHEMA_VERSION,
  detectDuplicateMedia,
  streamFileSha256
} from '../server/media-duplicates.mjs';
import { createOperationRegistry } from '../server/operations.mjs';
import {
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata
} from '../server/media-storage.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeTempDir(t, prefix = 'fp-m8-dup-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

async function writeBytes(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

async function writeSnapshot(ws, project) {
  await writeBytes(
    path.join(ws, 'projects', `${project.id}.json`),
    JSON.stringify(project, null, 2)
  );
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

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('1 & 4 & 19. identical separate files (same or different names) form exact duplicate groups with exact reclaimable bytes', async t => {
  const ws = await makeTempDir(t);
  const payload = Buffer.from('exact-duplicate-synthetic-media-payload-1234567890');
  const expectedHash = sha256Hex(payload);

  const f1 = path.join(ws, 'p1', 'clip-a.mp4');
  const f2 = path.join(ws, 'p2', 'clip-a.mp4');
  const f3 = path.join(ws, 'p2', 'renamed-copy.mp4');
  await writeBytes(f1, payload);
  await writeBytes(f2, payload);
  await writeBytes(f3, payload);

  await writeSnapshot(ws, {
    id: 'p1',
    name: 'Project One',
    media: [{ id: 'm1', name: 'clip-a.mp4', path: f1, sizeBytes: payload.length, streams: [] }]
  });
  await writeSnapshot(ws, {
    id: 'p2',
    name: 'Project Two',
    media: [
      { id: 'm2', name: 'clip-a.mp4', path: f2, sizeBytes: payload.length, streams: [] },
      { id: 'm3', name: 'renamed-copy.mp4', path: f3, sizeBytes: payload.length, streams: [] }
    ]
  });

  const reg = createOperationRegistry();
  const report = await detectDuplicateMedia({ workspaceRoot: ws, operationRegistry: reg });

  assert.equal(report.schemaVersion, DUPLICATE_REPORT_SCHEMA_VERSION);
  assert.equal(report.readOnly, true);
  assert.equal(report.hashAlgorithm, DUPLICATE_HASH_ALGORITHM);
  assert.equal(report.scan.status, 'complete');
  assert.equal(report.scan.complete, true);
  assert.equal(report.scan.cacheUsed, false);
  assert.equal(report.summary.exactDuplicateGroups, 1);
  assert.equal(report.summary.filesInExactDuplicateGroups, 3);
  assert.equal(report.summary.redundantPhysicalCopies, 2);
  assert.equal(report.summary.estimatedReclaimableBytes, 2 * payload.length);
  assert.equal(report.summary.workspaceReclaimableBytes, 2 * payload.length);
  assert.equal(report.summary.externalReclaimableBytes, 0);
  assert.equal(report.summary.crossBoundaryCopies, 0);
  // Exact duplicates verified across all copies must NOT also show up as weak/unverified candidates
  assert.equal(report.summary.weakCandidateGroups, 0);
  assert.equal(report.summary.sharedReferenceGroups, 0);
  assert.equal(report.summary.skippedFiles, 0);

  const g = report.exactDuplicateGroups[0];
  assert.equal(g.hash, expectedHash);
  assert.equal(g.sizeBytes, payload.length);
  assert.equal(g.physicalFileCount, 3);
  assert.equal(g.redundantCopies, 2);
  assert.equal(g.estimatedReclaimableBytes, 2 * payload.length);
});

test('2 & 18. same filename and size with different content => weak candidate only, zero reclaimable bytes', async t => {
  const ws = await makeTempDir(t);
  const f1 = path.join(ws, 'p1', 'same.mp4');
  const f2 = path.join(ws, 'p2', 'same.mp4');
  await writeBytes(f1, Buffer.from('AAAA-BBBB-CCCC-1111'));
  await writeBytes(f2, Buffer.from('AAAA-BBBB-CCCC-2222'));

  await writeSnapshot(ws, {
    id: 'p1', name: 'P1',
    media: [{ id: 'm1', name: 'same.mp4', path: f1, sizeBytes: 19, streams: [] }]
  });
  await writeSnapshot(ws, {
    id: 'p2', name: 'P2',
    media: [{ id: 'm2', name: 'same.mp4', path: f2, sizeBytes: 19, streams: [] }]
  });

  const report = await detectDuplicateMedia({
    workspaceRoot: ws,
    operationRegistry: createOperationRegistry()
  });

  assert.equal(report.summary.exactDuplicateGroups, 0);
  assert.equal(report.summary.redundantPhysicalCopies, 0);
  assert.equal(report.summary.estimatedReclaimableBytes, 0);
  assert.equal(report.summary.weakCandidateGroups, 1);

  const wg = report.weakCandidateGroups[0];
  assert.equal(wg.label, 'Possible match — not content verified');
  assert.equal(wg.provenIdentical, false);
  assert.equal(wg.contentStatus, 'hashes_differ');
  assert.equal(wg.estimatedReclaimableBytes, 0);
});

test('3 & 14 & 18. same physical file referenced by two projects => shared reference group, hashed once, zero reclaimable', async t => {
  const ws = await makeTempDir(t);
  const shared = path.join(ws, 'p1', 'shared.mp4');
  const bytes = Buffer.from('shared-single-physical-file');
  await writeBytes(shared, bytes);

  await writeSnapshot(ws, {
    id: 'p1', name: 'Owner Project',
    media: [{
      id: 'm1', name: 'shared.mp4', path: shared, sizeBytes: bytes.length, streams: [],
      storage: buildManagedLocalStorageMetadata({ mediaPath: shared, projectId: 'p1', workspaceRoot: ws })
    }]
  });
  await writeSnapshot(ws, {
    id: 'p2', name: 'Referencing Project',
    media: [{
      id: 'm2', name: 'shared.mp4', path: shared, sizeBytes: bytes.length, streams: [],
      storage: buildExternalReferenceStorageMetadata({ originalPath: shared })
    }]
  });

  const report = await detectDuplicateMedia({
    workspaceRoot: ws,
    operationRegistry: createOperationRegistry()
  });

  assert.equal(report.scan.hashesComputed, 1);
  assert.equal(report.summary.uniquePhysicalFilesConsidered, 1);
  assert.equal(report.summary.exactDuplicateGroups, 0);
  assert.equal(report.summary.weakCandidateGroups, 0);
  assert.equal(report.summary.sharedReferenceGroups, 1);
  assert.equal(report.summary.estimatedReclaimableBytes, 0);

  const sg = report.sharedReferenceGroups[0];
  assert.equal(sg.isDuplicateCopy, false);
  assert.equal(sg.estimatedReclaimableBytes, 0);
  assert.equal(sg.projectCount, 2);
  assert.equal(sg.contentVerified, true);
  assert.equal(sg.hash, sha256Hex(bytes));
  assert.match(sg.note, /not duplicate physical storage/i);
});

test('5. empty 0-byte files form verified exact duplicate group with 0 reclaimable bytes', async t => {
  const ws = await makeTempDir(t);
  const e1 = path.join(ws, 'p1', 'empty1.mp4');
  const e2 = path.join(ws, 'p2', 'empty2.mp4');
  await writeBytes(e1, Buffer.alloc(0));
  await writeBytes(e2, Buffer.alloc(0));

  await writeSnapshot(ws, { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'empty1.mp4', path: e1, sizeBytes: 0, streams: [] }] });
  await writeSnapshot(ws, { id: 'p2', name: 'P2', media: [{ id: 'm2', name: 'empty2.mp4', path: e2, sizeBytes: 0, streams: [] }] });

  const report = await detectDuplicateMedia({ workspaceRoot: ws, operationRegistry: createOperationRegistry() });

  assert.equal(report.summary.exactDuplicateGroups, 1);
  assert.equal(report.exactDuplicateGroups[0].sizeBytes, 0);
  assert.equal(report.exactDuplicateGroups[0].redundantCopies, 1);
  assert.equal(report.exactDuplicateGroups[0].estimatedReclaimableBytes, 0);
  assert.equal(report.exactDuplicateGroups[0].hash, sha256Hex(Buffer.alloc(0)));
});

test('6. bounded-memory streaming hash processes multi-chunk file without loading whole file into one buffer', async t => {
  const dir = await makeTempDir(t);
  const filePath = path.join(dir, 'large-synthetic.bin');
  const totalBytes = 512 * 1024; // 512 KiB
  const chunkLimit = 64 * 1024;  // 64 KiB buffer
  const content = Buffer.alloc(totalBytes, 0xab);
  await writeBytes(filePath, content);

  let maxChunkSeen = 0;
  let chunkCount = 0;
  const result = await streamFileSha256(filePath, {
    highWaterMark: chunkLimit,
    onChunk: buf => {
      chunkCount++;
      if (buf.length > maxChunkSeen) maxChunkSeen = buf.length;
    }
  });

  assert.equal(result.bytesRead, totalBytes);
  assert.equal(result.hash, sha256Hex(content));
  assert.ok(chunkCount >= 8, `Expected at least 8 bounded chunks, got ${chunkCount}`);
  assert.ok(maxChunkSeen <= chunkLimit, `Chunk exceeded bound: ${maxChunkSeen} > ${chunkLimit}`);
});

test('7, 8, 9, 10, 11, 16, 17. skipped cases: missing, permission denied, UNC, cloud URI, symlink/escape, ambiguous ownership, partial scan', async t => {
  const ws = await makeTempDir(t);
  const okFile = path.join(ws, 'p1', 'ok.mp4');
  const missingFile = path.join(ws, 'p1', 'missing.mp4');
  const permFile = path.join(ws, 'p1', 'perm.mp4');
  const symlinkFile = path.join(ws, 'p1', 'link.mp4');
  const outsideDir = await makeTempDir(t, 'fp-m8-outside-');
  const outsideTarget = path.join(outsideDir, 'target.mp4');

  await writeBytes(okFile, Buffer.from('healthy-file-content'));
  await writeBytes(permFile, Buffer.from('protected-file-content'));
  await writeBytes(outsideTarget, Buffer.from('outside-secret'));

  // Create a symlink if supported by OS/permissions; otherwise simulate via lstat override
  let realSymlinkCreated = false;
  try {
    await fs.symlink(outsideTarget, symlinkFile);
    realSymlinkCreated = true;
  } catch {
    await writeBytes(symlinkFile, Buffer.from('placeholder'));
  }

  await writeSnapshot(ws, {
    id: 'p1',
    name: 'Mixed Project',
    media: [
      { id: 'm-ok', name: 'ok.mp4', path: okFile, sizeBytes: 20, streams: [] },
      { id: 'm-miss', name: 'missing.mp4', path: missingFile, sizeBytes: 10, streams: [] },
      { id: 'm-perm', name: 'perm.mp4', path: permFile, sizeBytes: 22, streams: [] },
      { id: 'm-unc', name: 'share.mp4', path: '\\\\fileserver\\share\\share.mp4', sizeBytes: 100, streams: [] },
      { id: 'm-cloud', name: 'cloud.mp4', path: 's3://bucket/cloud.mp4', sizeBytes: 100, streams: [] },
      { id: 'm-sym', name: 'link.mp4', path: symlinkFile, sizeBytes: 14, streams: [] },
      {
        id: 'm-amb', name: 'ambiguous.mp4', path: 'relative/ambiguous.mp4', sizeBytes: 50, streams: []
      },
      {
        id: 'm-escape', name: 'escape.mp4', path: outsideTarget, sizeBytes: 14, streams: [],
        storage: {
          schemaVersion: '1.0.0',
          kind: 'project_managed_local',
          ownership: 'managed',
          provenance: 'local_copy',
          pathMode: 'absolute',
          managedPath: outsideTarget
        }
      },
      {
        id: 'm-badmeta', name: 'badmeta.mp4', path: okFile, sizeBytes: 20, streams: [],
        storage: { kind: 'bogus_kind', ownership: 'managed' }
      }
    ]
  });

  const report = await detectDuplicateMedia({
    workspaceRoot: ws,
    operationRegistry: createOperationRegistry(),
    fsOps: {
      lstat: async p => {
        if (path.resolve(p) === path.resolve(permFile)) {
          const e = new Error('permission denied');
          e.code = 'EACCES';
          throw e;
        }
        if (!realSymlinkCreated && path.resolve(p) === path.resolve(symlinkFile)) {
          const st = await fs.lstat(p);
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            isSymbolicLink: () => true
          });
        }
        return fs.lstat(p);
      }
    }
  });

  assert.equal(report.scan.status, 'partial');
  assert.equal(report.scan.complete, false);
  const reasons = new Map(report.skipped.map(s => [s.fileName, s.reason]));
  assert.equal(reasons.get('missing.mp4'), 'missing');
  assert.equal(reasons.get('perm.mp4'), 'permission_denied');
  assert.equal(reasons.get('share.mp4'), 'unc_network');
  assert.equal(reasons.get('cloud.mp4'), 'cloud_unsupported');
  assert.equal(reasons.get('link.mp4'), 'symlink_or_reparse');
  assert.equal(reasons.get('ambiguous.mp4'), 'unresolved');
  assert.equal(reasons.get('escape.mp4'), 'path_escape');
  // badmeta.mp4 references okFile with invalid_fallback -> marks that path group ambiguous_ownership
  assert.equal(reasons.get('ok.mp4'), 'ambiguous_ownership');
  // Raw host paths for outside/UNC/cloud never leak in skipped displayPath
  const uncSkip = report.skipped.find(s => s.fileName === 'share.mp4');
  assert.equal(uncSkip.displayPath, '[network-path]');
  const cloudSkip = report.skipped.find(s => s.fileName === 'cloud.mp4');
  assert.equal(cloudSkip.displayPath, '[cloud-or-uri]');
});

test('12. file modified during hashing discards hash and reports unstable_during_hash', async t => {
  const ws = await makeTempDir(t);
  const f1 = path.join(ws, 'p1', 'changing.mp4');
  const f2 = path.join(ws, 'p2', 'changing.mp4');
  const content = Buffer.from('original-stable-bytes');
  await writeBytes(f1, content);
  await writeBytes(f2, content);

  await writeSnapshot(ws, { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'changing.mp4', path: f1, sizeBytes: content.length, streams: [] }] });
  await writeSnapshot(ws, { id: 'p2', name: 'P2', media: [{ id: 'm2', name: 'changing.mp4', path: f2, sizeBytes: content.length, streams: [] }] });

  let mutated = false;
  const report = await detectDuplicateMedia({
    workspaceRoot: ws,
    operationRegistry: createOperationRegistry(),
    onHashChunk: async () => {
      if (!mutated) {
        mutated = true;
        // Alter f1 content & size mid-hash
        await fs.writeFile(f1, Buffer.from('changed-during-hash-longer-payload'));
      }
    }
  });

  assert.equal(report.scan.status, 'partial');
  assert.equal(report.summary.exactDuplicateGroups, 0);
  const unstable = report.skipped.find(s => s.reason === 'unstable_during_hash');
  assert.ok(unstable, 'Expected unstable_during_hash skip entry');
  assert.equal(unstable.fileName, 'changing.mp4');
});

test('13. active operation skips affected media; missing operation registry skips conservatively', async t => {
  const ws = await makeTempDir(t);
  const f1 = path.join(ws, 'p1', 'busy.mp4');
  const f2 = path.join(ws, 'p2', 'free.mp4');
  await writeBytes(f1, Buffer.from('same-bytes-1234'));
  await writeBytes(f2, Buffer.from('same-bytes-1234'));

  await writeSnapshot(ws, { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'busy.mp4', path: f1, sizeBytes: 15, streams: [] }] });
  await writeSnapshot(ws, { id: 'p2', name: 'P2', media: [{ id: 'm2', name: 'free.mp4', path: f2, sizeBytes: 15, streams: [] }] });

  const reg = createOperationRegistry();
  const op = reg.start({ type: 'render', projectId: 'p1', mediaIds: ['m1'] });
  try {
    const r1 = await detectDuplicateMedia({ workspaceRoot: ws, operationRegistry: reg });
    assert.equal(r1.summary.exactDuplicateGroups, 0);
    assert.equal(r1.skipped.length, 1);
    assert.equal(r1.skipped[0].reason, 'active_operation');
    assert.equal(r1.scan.hashesComputed, 1);
  } finally {
    reg.finish(op.id);
  }

  // Missing operationRegistry -> fail closed (skip all)
  const r2 = await detectDuplicateMedia({ workspaceRoot: ws, operationRegistry: null });
  assert.equal(r2.scan.hashesComputed, 0);
  assert.equal(r2.summary.skippedFiles, 2);
  assert.ok(r2.skipped.every(s => s.reason === 'operation_state_unavailable'));
});

test('15 & 19. legacy managed vs external cross-boundary exact duplicates separate workspace vs external reclaimable bytes', async t => {
  const ws = await makeTempDir(t);
  const extDir = await makeTempDir(t, 'fp-m8-ext-');
  const content = Buffer.from('cross-boundary-exact-content-999');

  const managed = path.join(ws, 'p1', 'clip.mp4');
  const external = path.join(extDir, 'clip-original.mp4');
  await writeBytes(managed, content);
  await writeBytes(external, content);

  // Legacy records (no storage field)
  await writeSnapshot(ws, {
    id: 'p1', name: 'P1',
    media: [{ id: 'm1', name: 'clip.mp4', path: managed, sizeBytes: content.length, streams: [] }]
  });
  await writeSnapshot(ws, {
    id: 'p2', name: 'P2',
    media: [{ id: 'm2', name: 'clip-original.mp4', path: external, sizeBytes: content.length, streams: [] }]
  });

  const report = await detectDuplicateMedia({
    workspaceRoot: ws,
    operationRegistry: createOperationRegistry()
  });

  assert.equal(report.summary.exactDuplicateGroups, 1);
  assert.equal(report.summary.redundantPhysicalCopies, 1);
  assert.equal(report.summary.estimatedReclaimableBytes, content.length);
  assert.equal(report.summary.workspaceReclaimableBytes, 0);
  assert.equal(report.summary.externalReclaimableBytes, 0);
  assert.equal(report.summary.crossBoundaryCopies, 1);

  const g = report.exactDuplicateGroups[0];
  const refs = g.files.flatMap(f => f.references);
  const mRef = refs.find(r => r.mediaId === 'm1');
  const eRef = refs.find(r => r.mediaId === 'm2');
  assert.equal(mRef.ownership, 'managed');
  assert.equal(mRef.metadataStatus, 'legacy_inferred');
  assert.equal(eRef.ownership, 'external');
  assert.equal(eRef.metadataStatus, 'legacy_inferred');
});

test('20. GET /api/storage/duplicates returns read-only structured report and ignores caller-supplied path params', async t => {
  const ws = await makeTempDir(t, 'fp-m8-api-');
  const payload = Buffer.from('http-api-dup-bytes');
  const f1 = path.join(ws, 'p1', 'a.mp4');
  const f2 = path.join(ws, 'p2', 'b.mp4');
  await writeBytes(f1, payload);
  await writeBytes(f2, payload);

  const p1 = { id: 'p1', name: 'One', media: [{ id: 'm1', name: 'a.mp4', path: f1, sizeBytes: payload.length, streams: [] }], deliverables: [] };
  const p2 = { id: 'p2', name: 'Two', media: [{ id: 'm2', name: 'b.mp4', path: f2, sizeBytes: payload.length, streams: [] }], deliverables: [] };
  await writeSnapshot(ws, p1);
  await writeSnapshot(ws, p2);
  await writeBytes(path.join(ws, 'project.json'), JSON.stringify(p1));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['server/index.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: ws, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => proc.kill('SIGTERM'));
  await waitForServer(baseUrl);

  const res = await fetch(`${baseUrl}/api/storage/duplicates?root=${encodeURIComponent('C:\\Windows')}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.readOnly, true);
  assert.equal(body.hashAlgorithm, 'sha256');
  assert.equal(body.summary.exactDuplicateGroups, 1);
  assert.equal(body.summary.estimatedReclaimableBytes, payload.length);
  assert.equal(body.scan.cacheUsed, false);
});

test('21. StoragePanel renders reporting-only duplicate detection states and exposes zero remediation controls', async () => {
  const source = await fs.readFile(path.join(repoRoot, 'app', 'src', 'components', 'StoragePanel.tsx'), 'utf8');
  assert.match(source, /Duplicate detection/);
  assert.match(source, /Reporting only/);
  assert.match(source, /Run duplicate check/);
  assert.match(source, /Rescan duplicates/);
  assert.match(source, /Possible match — not content verified/);
  assert.match(source, /Verified exact duplicate groups/);
  assert.match(source, /Shared physical files/);
  assert.match(source, /Skipped \/ unresolved items/);
  assert.match(source, /Duplicate check failed/);
  assert.match(source, /Partial verification/);
  assert.match(source, /Copy full hash/);
  assert.match(source, /disabled=\{dupLoading\}/);
  // Zero remediation buttons / placeholders
  assert.doesNotMatch(source, />\s*(Delete duplicate|Remove copy|Merge|Consolidate|Auto-clean)\s*</i);
});
