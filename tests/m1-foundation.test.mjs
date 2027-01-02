import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  collectSyncMediaIds,
  scanProjectSidecars,
  scanWorkspaceStorage
} from '../server/storage.mjs';
import { createOperationRegistry } from '../server/operations.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function makeTempWorkspace(t, prefix = 'fp-m1-test-') {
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

/**
 * Reproduces the old pre-M1 sync extraction logic to prove the regression test
 * fails against the old implementation and passes against M1.
 */
function legacyCollectSyncMediaIds(project) {
  const ids = new Set();
  const sync = project?.sync;
  if (!sync || typeof sync !== 'object') return ids;
  if (typeof sync.reference?.mediaId === 'string' && sync.reference.mediaId) {
    ids.add(sync.reference.mediaId);
  }
  if (Array.isArray(sync.results)) {
    for (const r of sync.results) {
      if (r && typeof r.mediaId === 'string' && r.mediaId) ids.add(r.mediaId);
    }
  }
  return ids;
}

// ---------- PART A: Sync Scanner ----------

test('M1 Sync 1-3 & 5: real sync.referenceStreamId and object-shaped sync.results map to parent media (regression vs legacy)', () => {
  const project = {
    id: 'p1',
    media: [
      { id: 'media-screen', streams: [{ id: 'media-screen:stream:0' }, { id: 'media-screen:stream:1' }] },
      { id: 'media-audio', streams: [{ id: 'media-audio:stream:0' }] },
      { id: 'media-cam', streams: [{ id: 'custom-cam-stream-id' }] }, // non-standard stream id mapped via inventory!
      { id: 'media-unused', streams: [{ id: 'media-unused:stream:0' }] }
    ],
    sync: {
      version: 1,
      status: 'needs_review',
      referenceStreamId: 'media-audio:stream:0',
      results: {
        'media-audio:stream:0': { streamId: 'media-audio:stream:0', offsetSeconds: 0, status: 'reference' },
        'media-screen:stream:0': { streamId: 'media-screen:stream:0', offsetSeconds: 0.12, status: 'synchronized' },
        'custom-cam-stream-id': { streamId: 'custom-cam-stream-id', offsetSeconds: 1.0, status: 'needs_review' }
      }
    }
  };

  // Regression proof: legacy implementation misses ALL real sync references!
  const oldIds = legacyCollectSyncMediaIds(project);
  assert.equal(oldIds.size, 0, 'legacy logic should miss real Record-shaped sync.results and referenceStreamId');

  // Fixed M1 implementation maps every single one accurately
  const newIds = collectSyncMediaIds(project);
  assert.deepEqual(
    [...newIds].sort(),
    ['media-audio', 'media-cam', 'media-screen']
  );
  assert.equal(newIds.has('media-unused'), false);
});

test('M1 Sync: scanWorkspaceStorage marks syncReferenced=true for real persisted sync shape without mutation', async t => {
  const ws = await makeTempWorkspace(t);
  const aPath = path.join(ws, 'p1', 'audio.mp4');
  const sPath = path.join(ws, 'p1', 'screen.mp4');
  const uPath = path.join(ws, 'p1', 'unused.mp4');
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(aPath, Buffer.alloc(128));
  await fs.writeFile(sPath, Buffer.alloc(256));
  await fs.writeFile(uPath, Buffer.alloc(64));

  await writeJson(path.join(ws, 'projects', 'p1.json'), {
    id: 'p1',
    name: 'Real Sync Shape',
    media: [
      { id: 'm-a', name: 'audio.mp4', path: aPath, sizeBytes: 128, streams: [{ id: 'm-a:stream:0', type: 'audio', enabled: true }] },
      { id: 'm-s', name: 'screen.mp4', path: sPath, sizeBytes: 256, streams: [{ id: 'm-s:stream:0', type: 'video', enabled: true }] },
      { id: 'm-u', name: 'unused.mp4', path: uPath, sizeBytes: 64, streams: [{ id: 'm-u:stream:0', type: 'video', enabled: true }] }
    ],
    sync: {
      version: 1,
      status: 'synchronized',
      referenceStreamId: 'm-a:stream:0',
      results: {
        'm-a:stream:0': { streamId: 'm-a:stream:0', status: 'reference', offsetSeconds: 0 },
        'm-s:stream:0': { streamId: 'm-s:stream:0', status: 'synchronized', offsetSeconds: 0.25 }
      }
    }
  });

  const before = await fs.readFile(path.join(ws, 'projects', 'p1.json'), 'utf8');
  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const after = await fs.readFile(path.join(ws, 'projects', 'p1.json'), 'utf8');
  assert.equal(after, before);

  const byId = Object.fromEntries(report.references.map(r => [r.mediaId, r]));
  assert.equal(byId['m-a'].syncReferenced, true);
  assert.equal(byId['m-s'].syncReferenced, true);
  assert.equal(byId['m-u'].syncReferenced, false);
});

test('M1 Sync 4: missing, legacy, array, and malformed sync objects never crash', () => {
  const cases = [
    { id: 'p', media: [] },
    { id: 'p', media: [], sync: null },
    { id: 'p', media: [], sync: 'corrupt' },
    { id: 'p', media: [], sync: [] },
    { id: 'p', media: [], sync: { results: null, referenceStreamId: 123 } },
    { id: 'p', media: [], sync: { reference: { mediaId: 'legacy-m1' }, results: [{ mediaId: 'legacy-m2' }] } }
  ];
  for (const proj of cases) {
    const ids = collectSyncMediaIds(proj);
    assert.ok(ids instanceof Set);
  }
  const legacyIds = collectSyncMediaIds(cases[5]);
  assert.deepEqual([...legacyIds].sort(), ['legacy-m1', 'legacy-m2']);
});

// ---------- PART B: Sidecar Media References ----------

test('M1 Sidecars 6-8 & 10-11: extracts real schema-grounded references, distinguishes active/pending/historical, ignores lookalike strings, flags missing/external paths', async t => {
  const ws = await makeTempWorkspace(t);
  const pDir = path.join(ws, 'p1');
  const outMp4 = path.join(pDir, 'deliverables', 'out.mp4');
  const kfJpg = path.join(pDir, 'intelligence-frames', 'kf-1.jpg');
  const missingOut = path.join(pDir, 'deliverables', 'missing.mp4');
  const externalPath = path.join(os.tmpdir(), 'external-do-not-touch.mp4');
  await fs.mkdir(path.dirname(outMp4), { recursive: true });
  await fs.mkdir(path.dirname(kfJpg), { recursive: true });
  await fs.writeFile(outMp4, Buffer.alloc(100));
  await fs.writeFile(kfJpg, Buffer.alloc(50));

  const mediaClip = path.join(pDir, 'clip.mp4');
  await fs.writeFile(mediaClip, Buffer.alloc(200));

  const projectObj = {
    id: 'p1',
    name: 'Sidecar Test',
    media: [
      { id: 'm1', name: 'clip.mp4', path: mediaClip, sizeBytes: 200, streams: [{ id: 'm1:stream:0', type: 'video', enabled: true }, { id: 'm1:stream:1', type: 'audio', enabled: true }] }
    ]
  };
  await writeJson(path.join(ws, 'projects', 'p1.json'), projectObj);

  // 1. intelligence.json (completed + derived + non-ref lookalike text)
  await writeJson(path.join(pDir, 'intelligence.json'), {
    schemaVersion: '1.0.0',
    projectId: 'p1',
    stale: false,
    audioSource: { mediaId: 'm1', streamId: 'm1:stream:1' },
    transcription: { segments: [{ sourceId: 'm1', streamId: 'm1:stream:1', text: 'fake path C:\\foo\\m999.mp4 and id fake-media-id:stream:0' }] },
    silence: { pauses: [{ sourceId: 'm1', streamId: 'm1:stream:1' }], speechIntervals: [] },
    visualAnalysis: {
      stale: true,
      sources: [{ mediaId: 'm1', streamId: 'm1:stream:0' }],
      keyframes: [{ sourceId: 'm1', streamId: 'm1:stream:0', path: kfJpg }]
    }
  });

  // 2. semantic.json
  await writeJson(path.join(pDir, 'semantic.json'), {
    schemaVersion: '1.0.0',
    projectId: 'p1',
    stale: false,
    events: [{ eventId: 'e1', sourceId: 'm1', streamId: 'm1:stream:1', summary: 'mentions C:\\fake\\path.mp4' }]
  });

  // 3. recommendations.json (pending + dismissed historical)
  await writeJson(path.join(pDir, 'recommendations.json'), {
    schemaVersion: '1.0.0',
    projectId: 'p1',
    recommendations: [
      { id: 'r1', status: 'pending', sourceId: 'm1', streamId: 'm1:stream:1', sourceReferences: [{ mediaId: 'm1', streamId: 'm1:stream:1' }] },
      { id: 'r2', status: 'dismissed', sourceId: 'm1', streamId: 'm1:stream:0', sourceReferences: [] }
    ]
  });

  // 4. proposals.json (array: 1 pending, 1 applied historical)
  await writeJson(path.join(pDir, 'proposals.json'), [
    { id: 'prop-pending', proposedEdl: { segments: [{ video: { mediaId: 'm1', streamId: 'm1:stream:0' } }] } },
    { id: 'prop-applied', applied: { appliedAt: '2027-01-01T00:00:00.000Z' }, proposedEdl: { segments: [{ audio: { mediaId: 'm1', streamId: 'm1:stream:1' } }] } }
  ]);

  // 5. executions.json (1 active running, 1 completed historical + missing/external paths)
  await writeJson(path.join(pDir, 'executions.json'), {
    schemaVersion: '1.0.0',
    projectId: 'p1',
    jobs: [
      { id: 'job-active', status: 'running', outputPath: outMp4, logPath: externalPath },
      { id: 'job-done', status: 'completed', outputPath: missingOut }
    ]
  });

  // 6. qa-reports.json (historical)
  await writeJson(path.join(pDir, 'qa-reports.json'), {
    schemaVersion: '1.0.0',
    projectId: 'p1',
    reports: [
      { qaId: 'qa1', outputPath: outMp4, sampledFrames: [{ evidencePath: kfJpg }] }
    ]
  });

  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const srefs = report.sidecarReferences;

  // All 6 sidecar types scanned cleanly
  assert.equal(report.sidecarCoverage.scannedSidecars.length, 6);
  assert.equal(report.sidecarCoverage.warnings.length, 0);

  // Lookalike strings inside text/summary are NEVER falsely classified as references
  assert.equal(srefs.some(r => r.mediaId === 'fake-media-id' || String(r.path).includes('m999.mp4')), false);
  assert.equal(srefs.some(r => String(r.path).includes('fake\\path.mp4')), false);

  // Lifecycle distinctions
  assert.ok(srefs.some(r => r.sidecarType === 'executions' && r.lifecycleState === 'active' && r.evidenceField === 'jobs[0].outputPath'));
  assert.ok(srefs.some(r => r.sidecarType === 'executions' && r.lifecycleState === 'historical' && r.evidenceField === 'jobs[1].outputPath'));
  assert.ok(srefs.some(r => r.sidecarType === 'proposals' && r.lifecycleState === 'pending' && r.evidenceField.startsWith('proposals[0].')));
  assert.ok(srefs.some(r => r.sidecarType === 'proposals' && r.lifecycleState === 'historical' && r.evidenceField.startsWith('proposals[1].')));
  assert.ok(srefs.some(r => r.sidecarType === 'intelligence' && r.lifecycleState === 'stale' && r.evidenceField === 'visualAnalysis.sources[0]'));
  assert.ok(srefs.some(r => r.sidecarType === 'intelligence' && r.lifecycleState === 'derived' && r.referenceKind === 'derived_frame'));
  assert.ok(srefs.some(r => r.sidecarType === 'qa_reports' && r.lifecycleState === 'historical' && r.referenceKind === 'qa_evidence'));
  assert.ok(srefs.some(r => r.sidecarType === 'recommendations' && r.lifecycleState === 'pending'));
  assert.ok(srefs.some(r => r.sidecarType === 'recommendations' && r.lifecycleState === 'historical'));

  // Missing and external paths reported cleanly without inspecting external disk
  const extRef = srefs.find(r => r.evidenceField === 'jobs[0].logPath');
  assert.equal(extRef.pathStatus, 'outside_workspace');
  const missRef = srefs.find(r => r.evidenceField === 'jobs[1].outputPath');
  assert.equal(missRef.pathStatus, 'missing');

  // Inventory row carries additive source_media sidecar counts
  const invRow = report.references.find(r => r.mediaId === 'm1');
  assert.ok(invRow.sidecarPendingCount >= 2); // rec pending + prop pending
  assert.ok(invRow.sidecarHistoricalCount >= 3); // intel + semantic + rec dismissed + prop applied
});

test('M1 Sidecars 9: unknown sidecar schema produces partial coverage warning, never false clean', async t => {
  const ws = await makeTempWorkspace(t);
  await writeJson(path.join(ws, 'projects', 'p1.json'), { id: 'p1', name: 'P1', media: [] });
  await writeJson(path.join(ws, 'p1', 'proposals.json'), { unexpectedObjectNotArray: true });
  await writeJson(path.join(ws, 'p1', 'executions.json'), { missingJobsArray: 42 });

  const res = await scanProjectSidecars({
    projects: [{ id: 'p1', raw: { id: 'p1', media: [] } }],
    workspaceRoot: ws
  });
  assert.equal(res.partial, true);
  assert.equal(res.warnings.filter(w => w.code === 'sidecar_schema_unknown').length, 2);
});

// ---------- PART C: Operation Registry & Project-Switch Guard ----------

test('M1 Registry 12-20 & 22: tracks all operation types, clears on success/error/abort, isolates projects, and never leaks paths', async () => {
  const reg = createOperationRegistry();
  assert.deepEqual(reg.getBlockingForProject('p1'), []);

  // Different operation types
  for (const type of ['upload', 'probe', 'sync', 'intelligence', 'render', 'qa']) {
    const op = reg.start({ type, projectId: 'p1', mediaIds: ['m1'], label: type });
    assert.equal(reg.getBlockingForProject('p1').length, 1);
    assert.equal(reg.getBlockingForProject('p2').length, 0); // unrelated project NOT blocked!
    const payload = reg.buildSwitchBlockedPayload('p1');
    assert.equal(payload.code, 'PROJECT_OPERATION_ACTIVE');
    assert.deepEqual(payload.blockingTypes, [type]);
    assert.equal(JSON.stringify(payload).includes('C:\\'), false);
    assert.equal(JSON.stringify(payload).includes('/workspace/'), false);
    reg.finish(op.id);
    assert.equal(reg.getBlockingForProject('p1').length, 0);
  }

  // Cleanup on success and thrown error / abort via run()
  const ok = await reg.run({ type: 'sync', projectId: 'p1' }, async () => 'done');
  assert.equal(ok, 'done');
  assert.equal(reg.listActive().length, 0);

  await assert.rejects(
    () => reg.run({ type: 'qa', projectId: 'p1' }, async () => {
      const err = new Error('boom');
      err.code = 'ABORTED';
      throw err;
    }),
    /boom/
  );
  assert.equal(reg.listActive().length, 0);
});

test('M1 API 12-13, 19, 21-24: live isolated server blocks project switch with 409 during active upload, allows switch when idle, and keeps storage APIs compatible', async t => {
  const ws = await makeTempWorkspace(t, 'fp-m1-api-');
  const p1 = { id: 'p1', name: 'Project One', media: [], deliverables: [] };
  const p2 = { id: 'p2', name: 'Project Two', media: [], deliverables: [] };
  await writeJson(path.join(ws, 'projects', 'p1.json'), p1);
  await writeJson(path.join(ws, 'projects', 'p2.json'), p2);
  await writeJson(path.join(ws, 'project.json'), p1);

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

  // Storage endpoints remain compatible with additive sidecarCoverage/sidecarReferences
  const sumRes = await fetch(`${baseUrl}/api/storage/summary`);
  assert.equal(sumRes.status, 200);
  const sum = await sumRes.json();
  assert.equal(sum.readOnly, true);
  assert.ok(sum.sidecarCoverage);

  const refRes = await fetch(`${baseUrl}/api/storage/media-references`);
  assert.equal(refRes.status, 200);
  const refs = await refRes.json();
  assert.equal(refs.readOnly, true);
  assert.ok(Array.isArray(refs.sidecarReferences));
  assert.ok(refs.sidecarCoverage);

  // Start a streaming upload that stays open mid-transfer (zero real media, 16-byte declared stream)
  const uploadReq = http.request(`${baseUrl}/api/media/upload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-file-name': encodeURIComponent('held-upload.mp4'),
      'x-file-size': '1024'
    }
  });
  uploadReq.on('error', () => {});
  uploadReq.write(Buffer.alloc(64)); // keep request open!

  // Give server a moment to register active upload op
  await new Promise(r => setTimeout(r, 120));

  // Project switch MUST be rejected with 409 and stable code, zero leaked filesystem paths!
  const blockedRes = await fetch(`${baseUrl}/api/projects/p2/open`, { method: 'POST' });
  assert.equal(blockedRes.status, 409);
  const blockedBody = await blockedRes.json();
  assert.equal(blockedBody.code, 'PROJECT_OPERATION_ACTIVE');
  assert.deepEqual(blockedBody.blockingTypes, ['upload']);
  assert.equal(blockedBody.projectId, 'p1');
  assert.equal(JSON.stringify(blockedBody).includes(ws), false);

  // Abort the stalled upload -> lock MUST clear automatically
  uploadReq.destroy();
  await new Promise(r => setTimeout(r, 200));

  // Now project switch MUST succeed when idle!
  const okRes = await fetch(`${baseUrl}/api/projects/p2/open`, { method: 'POST' });
  assert.equal(okRes.status, 200);
  const opened = await okRes.json();
  assert.equal(opened.id, 'p2');
});
