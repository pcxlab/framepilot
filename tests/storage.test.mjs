import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  STORAGE_CATEGORIES,
  STORAGE_SCHEMA_VERSION,
  collectMediaReferences,
  isPathWithinRoot,
  normalizeCanonicalPath,
  scanWorkspaceStorage
} from '../server/storage.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeTempWorkspace(t, prefix = 'fp-storage-test-') {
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

async function writeSnapshot(workspaceDir, project) {
  await writeBytes(
    path.join(workspaceDir, 'projects', `${project.id}.json`),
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
      // keep waiting
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for test server at ${baseUrl}`);
}

test('1. computes accurate byte totals across all 7 categories for synthetic workspace', async t => {
  const ws = await makeTempWorkspace(t);
  const mediaPath = path.join(ws, 'p1', 'clip.mp4');
  const delivPath = path.join(ws, 'p1', 'deliverables', 'out.mp4');
  const logPath = path.join(ws, 'p1', 'executions.json');
  const auditPath = path.join(ws, 'p1', 'audit.log.jsonl');
  const qaPath = path.join(ws, 'p1', 'qa', 'frame-1.png');
  const qaJsonPath = path.join(ws, 'p1', 'qa-reports.json');
  const tempPath = path.join(ws, 'p1', 'upload.mp4.part');
  const frameCachePath = path.join(ws, 'p1', 'intelligence-frames', 'f1.png');
  const otherPath = path.join(ws, 'p1', 'notes.txt');
  const rootKeep = path.join(ws, '.gitkeep');
  const pointerPath = path.join(ws, 'project.json');
  const edlArchivePath = path.join(ws, 'projects', 'p1.edl-v1.json');

  await writeBytes(mediaPath, Buffer.alloc(100));
  await writeBytes(delivPath, Buffer.alloc(200));
  await writeBytes(logPath, Buffer.from(JSON.stringify({ schemaVersion: '1.0.0', projectId: 'p1', jobs: [] })));
  await writeBytes(auditPath, Buffer.alloc(40));
  await writeBytes(qaPath, Buffer.alloc(50));
  await writeBytes(qaJsonPath, Buffer.from(JSON.stringify({ schemaVersion: '1.0.0', projectId: 'p1', reports: [] })));
  await writeBytes(tempPath, Buffer.alloc(15));
  await writeBytes(frameCachePath, Buffer.alloc(35));
  await writeBytes(otherPath, Buffer.alloc(10));
  await writeBytes(rootKeep, Buffer.alloc(0));
  await writeBytes(pointerPath, Buffer.alloc(12));
  await writeBytes(edlArchivePath, Buffer.alloc(18));

  await writeSnapshot(ws, {
    id: 'p1',
    name: 'Project One',
    media: [{ id: 'm1', name: 'clip.mp4', path: mediaPath, sizeBytes: 100, streams: [] }]
  });
  const snapSize = (await fs.stat(path.join(ws, 'projects', 'p1.json'))).size;
  const logSize = (await fs.stat(logPath)).size;
  const qaJsonSize = (await fs.stat(qaJsonPath)).size;

  const report = await scanWorkspaceStorage({ workspaceRoot: ws, activeProjectId: 'p1' });
  assert.equal(report.schemaVersion, STORAGE_SCHEMA_VERSION);
  assert.equal(report.readOnly, true);
  assert.equal(report.scan.partial, false);
  assert.equal(report.scan.complete, true);
  assert.equal(report.scan.hashingPerformed, false);
  assert.equal(report.scan.mediaContentsRead, false);

  const byCat = Object.fromEntries(report.categories.map(c => [c.key, c]));
  assert.deepEqual(report.categories.map(c => c.key), STORAGE_CATEGORIES);
  assert.equal(byCat.media.bytes, 100);
  assert.equal(byCat.deliverables.bytes, 200);
  assert.equal(byCat.logs_executions.bytes, logSize + 40);
  assert.equal(byCat.qa_reports.bytes, 50 + qaJsonSize);
  assert.equal(byCat.temp_cache.bytes, 50);
  assert.equal(byCat.other.bytes, 10);
  assert.equal(byCat.snapshots_metadata.bytes, 12 + 18 + snapSize);

  const expectedTotal = 100 + 200 + logSize + 40 + 50 + qaJsonSize + 50 + 10 + 0 + 12 + 18 + snapSize;
  assert.equal(report.totals.physicalBytes, expectedTotal);
  assert.equal(report.totals.physicalFiles, 13);
  assert.equal(report.totals.projectsScanned, 1); // p1.edl-v1.json not counted as extra project
  assert.equal(report.totals.workspaceOverheadBytes, 12);
});

test('2 & 3. distinguishes logical per-project vs physical bytes and avoids double-counting repeated canonical path', async t => {
  const ws = await makeTempWorkspace(t);
  const clipPath = path.join(ws, 'p1', 'clip.mp4');
  await writeBytes(clipPath, Buffer.alloc(1000));

  await writeSnapshot(ws, {
    id: 'p1',
    name: 'Project One',
    media: [
      { id: 'm1', name: 'clip.mp4', path: clipPath, sizeBytes: 1000, streams: [{ id: 's1', type: 'video', category: 'screen', priority: 'primary', enabled: true }] },
      { id: 'm2', name: 'clip.mp4', path: clipPath, sizeBytes: 1000, streams: [] }
    ],
    edl: { segments: [{ id: 'seg1', base: { mediaId: 'm1' } }] },
    sync: { reference: { mediaId: 'm1' }, results: [] }
  });

  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const snapSize = (await fs.stat(path.join(ws, 'projects', 'p1.json'))).size;

  assert.equal(report.totals.physicalBytes, 1000 + snapSize);
  assert.equal(report.projects[0].ownedPhysicalBytes, 1000 + snapSize);
  assert.equal(report.projects[0].logicalBytes, 1000 + snapSize);
  assert.equal(report.projects[0].repeatedReferenceCount, 2);
  assert.equal(report.duplicateGroups.length, 1);
  assert.equal(report.duplicateGroups[0].matchBasis, 'exact_canonical_path');
  assert.equal(report.duplicateGroups[0].physicalCopiesInWorkspace, 1);
  assert.equal(report.duplicateGroups[0].referenceCount, 2);
  assert.equal(report.references[0].edlReferenced, true);
  assert.equal(report.references[0].syncReferenced, true);
  assert.equal(report.references[0].classification, 'repeated_reference_same_project');
});

test('4. Windows-style case-insensitive path identity deduplicates differently-cased paths', async () => {
  const wsWin = 'C:\\FramePilot\\workspace';
  const a = normalizeCanonicalPath('C:\\FramePilot\\workspace\\P1\\Clip.MP4', { workspaceRoot: wsWin, platform: 'win32' });
  const b = normalizeCanonicalPath('c:\\framepilot\\workspace\\p1\\clip.mp4', { workspaceRoot: wsWin, platform: 'win32' });

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.identityKey, b.identityKey);
  assert.equal(a.inWorkspace, true);
  assert.equal(b.inWorkspace, true);
  assert.equal(isPathWithinRoot(wsWin, 'c:\\FRAMEPILOT\\workspace\\p1\\file.mp4', { platform: 'win32' }), true);
  assert.equal(isPathWithinRoot(wsWin, 'C:\\Other\\file.mp4', { platform: 'win32' }), false);

  const mockStats = new Map([[a.identityKey, { exists: true, isRegularFile: true, sizeBytes: 512, mtimeIso: '2027-01-01T00:00:00.000Z' }]]);
  const res = await collectMediaReferences({
    workspaceRoot: wsWin,
    platform: 'win32',
    knownFileStats: mockStats,
    projects: [
      { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'Clip.MP4', path: 'C:\\FramePilot\\workspace\\P1\\Clip.MP4', sizeBytes: 512 }] },
      { id: 'p2', name: 'P2', media: [{ id: 'm2', name: 'clip.mp4', path: 'c:\\framepilot\\workspace\\p1\\clip.mp4', sizeBytes: 512 }] }
    ]
  });

  assert.equal(res.duplicateGroups.length, 1);
  assert.equal(res.duplicateGroups[0].projectCount, 2);
  assert.equal(res.references[0].classification, 'shared_across_projects');
  assert.equal(res.references[1].classification, 'shared_across_projects');
});

test('5. shared media across two projects counts once physically and attributes logically to both', async t => {
  const ws = await makeTempWorkspace(t);
  const sharedPath = path.join(ws, 'origin', 'source.mp4');
  await writeBytes(sharedPath, Buffer.alloc(2048));
  await writeSnapshot(ws, {
    id: 'origin',
    name: 'Origin Project',
    media: [{ id: 'm1', name: 'source.mp4', path: sharedPath, sizeBytes: 2048, streams: [] }]
  });
  await writeSnapshot(ws, {
    id: 'val',
    name: 'Validation Project',
    media: [{ id: 'm2', name: 'source.mp4', path: sharedPath, sizeBytes: 2048, streams: [] }]
  });

  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const originSnap = (await fs.stat(path.join(ws, 'projects', 'origin.json'))).size;
  const valSnap = (await fs.stat(path.join(ws, 'projects', 'val.json'))).size;

  assert.equal(report.totals.physicalBytes, 2048 + originSnap + valSnap);
  assert.equal(report.totals.sharedMediaBytes, 2048);
  assert.equal(report.totals.sharedMediaFiles, 1);

  const originProj = report.projects.find(p => p.projectId === 'origin');
  const valProj = report.projects.find(p => p.projectId === 'val');
  assert.equal(originProj.ownedPhysicalBytes, 2048 + originSnap);
  assert.equal(originProj.referencedExternalMediaBytes, 0);
  assert.equal(originProj.logicalBytes, 2048 + originSnap);
  assert.equal(valProj.ownedPhysicalBytes, valSnap);
  assert.equal(valProj.referencedExternalMediaBytes, 2048);
  assert.equal(valProj.logicalBytes, 2048 + valSnap);
  assert.equal(report.totals.logicalProjectBytes, originProj.logicalBytes + valProj.logicalBytes);
  assert.equal(report.references.every(r => r.classification === 'shared_across_projects'), true);
});

test('6 & 7. same filename at different paths is distinct; same name+size is weak duplicate candidate only', async t => {
  const ws = await makeTempWorkspace(t);
  const aPath = path.join(ws, 'p1', 'same.mp4');
  const bPath = path.join(ws, 'p2', 'same.mp4');
  const cPath = path.join(ws, 'p3', 'same.mp4');
  await writeBytes(aPath, Buffer.alloc(500, 'a'));
  await writeBytes(bPath, Buffer.alloc(500, 'b')); // different content, same name & size!
  await writeBytes(cPath, Buffer.alloc(900, 'c')); // same name, different size

  await writeSnapshot(ws, { id: 'p1', name: 'P1', media: [{ id: 'm1', name: 'same.mp4', path: aPath, sizeBytes: 500 }] });
  await writeSnapshot(ws, { id: 'p2', name: 'P2', media: [{ id: 'm2', name: 'same.mp4', path: bPath, sizeBytes: 500 }] });
  await writeSnapshot(ws, { id: 'p3', name: 'P3', media: [{ id: 'm3', name: 'same.mp4', path: cPath, sizeBytes: 900 }] });

  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  // Must NOT be grouped as exact canonical duplicate or shared!
  assert.equal(report.duplicateGroups.length, 0);
  assert.equal(report.totals.sharedMediaBytes, 0);
  // Weak candidate group contains only aPath and bPath, NEVER cPath!
  assert.equal(report.weakDuplicateCandidates.length, 1);
  const weak = report.weakDuplicateCandidates[0];
  assert.equal(weak.matchBasis, 'filename_and_size_only');
  assert.equal(weak.provenIdentical, false);
  assert.match(weak.disclaimer, /not proof of identical content/i);
  assert.equal(weak.distinctPathCount, 2);

  const p1Ref = report.references.find(r => r.projectId === 'p1');
  const p3Ref = report.references.find(r => r.projectId === 'p3');
  assert.equal(p1Ref.classification, 'weak_duplicate_candidate');
  assert.equal(p3Ref.classification, 'single_reference');
  assert.equal(p3Ref.weakDuplicateCandidate, false);
});

test('8. classifies missing files and unresolved or external paths cleanly', async t => {
  const ws = await makeTempWorkspace(t);
  const outsideFile = path.join(os.tmpdir(), `fp-outside-${Date.now()}.mp4`);
  await writeBytes(outsideFile, Buffer.alloc(123));
  t.after(async () => fs.rm(outsideFile, { force: true }).catch(() => {}));

  const missingPath = path.join(ws, 'p1', 'gone.mp4');
  await writeSnapshot(ws, {
    id: 'p1',
    name: 'P1',
    media: [
      { id: 'm1', name: 'gone.mp4', path: missingPath, sizeBytes: 400 },
      { id: 'm2', name: 'rel.mp4', path: 'relative/clip.mp4', sizeBytes: 300 },
      { id: 'm3', name: 'outside.mp4', path: outsideFile, sizeBytes: 123 }
    ]
  });

  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const byId = Object.fromEntries(report.references.map(r => [r.mediaId, r]));
  assert.equal(byId.m1.classification, 'missing_file');
  assert.equal(byId.m1.exists, false);
  assert.equal(byId.m2.classification, 'path_unresolved');
  assert.equal(byId.m2.pathIdentity, 'uncertain');
  assert.equal(byId.m3.classification, 'path_unresolved');
  assert.equal(byId.m3.inWorkspace, false);
  assert.equal(byId.m3.exists, null); // outside path was NOT inspected on disk
  assert.equal(report.scan.partial, true);
  assert.ok(report.scan.warnings.some(w => w.code === 'external_media_path_skipped'));
});

test('9. rejects path traversal and skips symlinks pointing outside workspace', async t => {
  const ws = await makeTempWorkspace(t);
  const outsideDir = await makeTempWorkspace(t, 'fp-outside-target-');
  const outsideSecret = path.join(outsideDir, 'secret.mp4');
  await writeBytes(outsideSecret, Buffer.alloc(4096));

  assert.equal(isPathWithinRoot(ws, path.join(ws, '..', path.basename(outsideDir), 'secret.mp4')), false);

  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  const linkPath = path.join(ws, 'p1', 'escape.mp4');
  let symlinkCreated = false;
  try {
    await fs.symlink(outsideSecret, linkPath, 'file');
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / elevated symlink privilege: simulate via fsOps below
  }

  if (symlinkCreated) {
    await writeSnapshot(ws, {
      id: 'p1',
      name: 'P1',
      media: [{ id: 'm1', name: 'escape.mp4', path: linkPath, sizeBytes: 4096 }]
    });
    const report = await scanWorkspaceStorage({ workspaceRoot: ws });
    assert.equal(report.scan.partial, true);
    assert.ok(report.scan.warnings.some(w => w.code === 'symlink_skipped'));
    assert.equal(report.references[0].classification, 'unknown');
    assert.equal(report.totals.physicalBytes < 4096, true);
  } else {
    // Deterministic symlink simulation when OS disallows unprivileged symlink creation
    const fakeWs = path.join(ws, 'sim');
    await writeSnapshot(fakeWs, {
      id: 'p1',
      name: 'P1',
      media: [{ id: 'm1', name: 'escape.mp4', path: path.join(fakeWs, 'p1', 'escape.mp4'), sizeBytes: 4096 }]
    });
    await fs.mkdir(path.join(fakeWs, 'p1'), { recursive: true });
    await writeBytes(path.join(fakeWs, 'p1', 'escape.mp4'), Buffer.alloc(1));
    const report = await scanWorkspaceStorage({
      workspaceRoot: fakeWs,
      fsOps: {
        readdir: (d, opts) => fs.readdir(d, opts),
        readFile: (p, enc) => fs.readFile(p, enc),
        realpath: async () => outsideSecret,
        lstat: async p => {
          if (p.endsWith('escape.mp4')) {
            return {
              isSymbolicLink: () => true,
              isDirectory: () => false,
              isFile: () => false,
              size: 0,
              mtime: new Date()
            };
          }
          return fs.lstat(p);
        }
      }
    });
    assert.equal(report.scan.partial, true);
    assert.ok(report.scan.warnings.some(w => w.code === 'symlink_skipped'));
    assert.equal(report.references[0].classification, 'unknown');
    assert.equal(report.references[0].isSymlink, true);
  }
});

test('10 & 11. handles permission errors and files disappearing during scan as partial results', async t => {
  const ws = await makeTempWorkspace(t);
  await writeBytes(path.join(ws, 'p1', 'good.mp4'), Buffer.alloc(100));
  await writeBytes(path.join(ws, 'p1', 'locked.mp4'), Buffer.alloc(200));
  await writeBytes(path.join(ws, 'p1', 'vanished.mp4'), Buffer.alloc(300));
  await writeSnapshot(ws, { id: 'p1', name: 'P1', media: [] });

  const report = await scanWorkspaceStorage({
    workspaceRoot: ws,
    fsOps: {
      readdir: (d, opts) => fs.readdir(d, opts),
      readFile: (p, enc) => fs.readFile(p, enc),
      realpath: p => fs.realpath(p),
      lstat: async p => {
        if (p.endsWith('locked.mp4')) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        if (p.endsWith('vanished.mp4')) {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        return fs.lstat(p);
      }
    }
  });

  assert.equal(report.scan.partial, true);
  assert.equal(report.scan.complete, false);
  assert.ok(report.scan.warnings.some(w => w.code === 'stat_error'));
  assert.ok(report.scan.warnings.some(w => w.code === 'file_disappeared'));
  const mediaCat = report.categories.find(c => c.key === 'media');
  assert.equal(mediaCat.bytes, 100);
});

test('12. handles empty workspace and missing projects directory cleanly', async t => {
  const ws = await makeTempWorkspace(t);
  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  assert.equal(report.totals.projectsScanned, 0);
  assert.equal(report.totals.physicalFiles, 0);
  assert.equal(report.totals.physicalBytes, 0);
  assert.equal(report.scan.projectsDirExists, false);
  assert.equal(report.scan.partial, false);
  assert.deepEqual(report.references, []);
});

test('13. large file metadata scan never reads or hashes media file contents', async t => {
  const ws = await makeTempWorkspace(t);
  const hugePath = path.join(ws, 'p1', 'huge-recording.mp4');
  await writeBytes(hugePath, Buffer.alloc(1));
  await writeSnapshot(ws, {
    id: 'p1',
    name: 'Huge Project',
    media: [{ id: 'm1', name: 'huge-recording.mp4', path: hugePath, sizeBytes: 12 * 1024 ** 3 }]
  });

  const readFileCalls = [];
  const report = await scanWorkspaceStorage({
    workspaceRoot: ws,
    fsOps: {
      readdir: (d, opts) => fs.readdir(d, opts),
      realpath: p => fs.realpath(p),
      readFile: async (p, enc) => {
        readFileCalls.push(p);
        if (p.endsWith('.mp4')) throw new Error('Must NEVER read media file contents!');
        return fs.readFile(p, enc);
      },
      lstat: async p => {
        if (p.endsWith('huge-recording.mp4')) {
          return {
            isSymbolicLink: () => false,
            isDirectory: () => false,
            isFile: () => true,
            size: 12 * 1024 ** 3,
            mtime: new Date('2027-01-01T00:00:00.000Z')
          };
        }
        return fs.lstat(p);
      }
    }
  });

  assert.equal(report.scan.hashingPerformed, false);
  assert.equal(report.scan.mediaContentsRead, false);
  assert.equal(readFileCalls.some(p => p.endsWith('.mp4')), false);
  const mediaCat = report.categories.find(c => c.key === 'media');
  assert.equal(mediaCat.bytes, 12 * 1024 ** 3);
});

test('14. API endpoints return read-only storage reports and ignore caller-supplied path params', async t => {
  const ws = await makeTempWorkspace(t, 'fp-storage-api-');
  const clipPath = path.join(ws, 'api-p1', 'video.mp4');
  await writeBytes(clipPath, Buffer.alloc(512));
  await writeSnapshot(ws, {
    id: 'api-p1',
    name: 'API Test Project',
    media: [{ id: 'm1', name: 'video.mp4', path: clipPath, sizeBytes: 512, streams: [] }]
  });
  await writeBytes(
    path.join(ws, 'project.json'),
    JSON.stringify({
      id: 'api-p1',
      name: 'API Test Project',
      media: [{ id: 'm1', name: 'video.mp4', path: clipPath, sizeBytes: 512, streams: [] }],
      deliverables: []
    })
  );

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
  t.after(() => {
    proc.kill('SIGTERM');
  });

  await waitForServer(baseUrl);

  const sumRes = await fetch(`${baseUrl}/api/storage/summary?path=${encodeURIComponent(os.tmpdir())}&root=C:\\Windows`);
  assert.equal(sumRes.status, 200);
  const sum = await sumRes.json();
  assert.equal(sum.readOnly, true);
  assert.equal(sum.schemaVersion, STORAGE_SCHEMA_VERSION);
  assert.equal(sum.totals.projectsScanned, 1);
  assert.equal(sum.categories.find(c => c.key === 'media').bytes, 512);
  assert.equal(sum.scan.workspaceLabel, 'workspace/');
  assert.equal(sum.scan.hashingPerformed, false);
  assert.ok(sum.scan.scannedAt);
  assert.equal('env' in sum, false);

  const refRes = await fetch(`${baseUrl}/api/storage/media-references?workspaceRoot=C:\\Windows`);
  assert.equal(refRes.status, 200);
  const refs = await refRes.json();
  assert.equal(refs.readOnly, true);
  assert.equal(refs.references.length, 1);
  assert.equal(refs.references[0].classification, 'single_reference');
  assert.deepEqual(refs.duplicateGroups, []);
  assert.deepEqual(refs.weakDuplicateCandidates, []);
});

test('15. StoragePanel exposes safe idle/loading/empty/partial/refresh/error states and no destructive controls', async () => {
  const src = await fs.readFile(path.join(repoRoot, 'app/src/components/StoragePanel.tsx'), 'utf8');
  const projectsView = await fs.readFile(path.join(repoRoot, 'app/src/components/ProjectsView.tsx'), 'utf8');

  // Mounted in ProjectsView without cluttering project cards
  assert.ok(projectsView.includes('<StoragePanel />'));
  assert.ok(src.includes('api.getStorageSummary()'));
  assert.ok(src.includes('api.getStorageMediaReferences()'));

  // Required UI states
  assert.ok(src.includes('Scan storage'));
  assert.ok(src.includes('Refresh scan'));
  assert.ok(src.includes('Scanning…'));
  assert.ok(src.includes('Storage scan failed'));
  assert.ok(src.includes('Partial scan'));
  assert.ok(src.includes('No projects or workspace files were found'));

  // Required honest disclaimers
  assert.ok(src.includes('not proof of identical content'));
  assert.ok(src.includes('do not mean multiple copies exist on'));
  assert.ok(src.includes('Shared media cannot be safely deleted'));
  assert.ok(src.includes('does not delete, move, archive, or clean up any files'));

  // Zero destructive action buttons
  assert.equal(/Delete file|Delete project|Remove from project|Archive project|Cleanup now/i.test(src), false);
});
