import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  RECOMMENDATION_ENGINE_SCHEMA_VERSION,
  convertRecommendationsToProposedEdl,
  loadProjectRecommendations,
  runRecommendationEngine,
  summarizeUpstreamAnalysisStatus,
  updateRecommendationStatus,
  validateEngineRecommendation
} from '../server/recommendation-engine.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function waitForServer(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // keep waiting
    }
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error(`Test server did not start within ${timeoutMs}ms`);
}
import { applyApprovedProposal, approveProposal } from '../server/proposed-edl.mjs';
import { computeEdlHash, validateEdl } from '../server/edl.mjs';
import { understandProjectContent } from '../server/content-intel.mjs';

function makeFixtureProject() {
  const project = {
    id: 'rec-engine-proj',
    name: 'Recommendation Fixture',
    media: [
      {
        id: 'm1', name: 'screen.mp4', durationSeconds: 30,
        streams: [
          { id: 'v1', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', sourceLabel: 'Main Screen', durationSeconds: 30 },
          { id: 'a1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'primary', sourceLabel: 'Mic', durationSeconds: 30 }
        ]
      }
    ],
    sync: {
      version: 2, status: 'needs_review', referenceStreamId: 'a1',
      results: {
        a1: { streamId: 'a1', mediaId: 'm1', mediaName: 'screen.mp4', streamIndex: 1, offsetSeconds: 0, status: 'reference', manual: false, confidence: 1 },
        v1: { streamId: 'v1', mediaId: 'm1', mediaName: 'screen.mp4', streamIndex: 0, offsetSeconds: 1.0, status: 'synchronized', manual: true, confidence: 1, method: 'manual' }
      }
    }
  };
  const edl = {
    schemaVersion: '1.0.0', planId: 'base-p', projectId: project.id, projectName: project.name, version: 5,
    createdAt: '2027-01-01T00:00:00.000Z', instruction: '',
    output: { width: 1920, height: 1080, frameRate: 30 }, totalDurationSeconds: 30, timelineStartSeconds: 0,
    synchronization: { referenceStreamId: 'a1', syncStatus: 'needs_review', streams: [] },
    sources: {}, audioPlan: { continuous: true }, strategy: { summary: 'Base' }, overrides: {},
    segments: [
      {
        id: 'seg-1', timelineIn: 0, timelineOut: 15, durationSeconds: 15, layout: 'screen-full',
        video: { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn: 0, sourceOut: 15, sourceDurationSeconds: 30 },
        presenter: null,
        audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 0, sourceOut: 15, sourceDurationSeconds: 30, muted: false },
        transitionIn: { type: 'none', durationSeconds: 0 }
      },
      {
        id: 'seg-2', timelineIn: 15, timelineOut: 30, durationSeconds: 15, layout: 'screen-full',
        video: { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn: 15, sourceOut: 30, sourceDurationSeconds: 30 },
        presenter: null,
        audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 15, sourceOut: 30, sourceDurationSeconds: 30, muted: true },
        transitionIn: { type: 'cut', durationSeconds: 0 }
      }
    ],
    warnings: [], unresolvedDecisions: [], history: []
  };
  edl.edlHash = computeEdlHash(edl);
  edl.validation = validateEdl(edl);
  edl.approval = { status: 'approved', version: 5, edlHash: edl.edlHash, decidedAt: '2027-01-01T00:00:00.000Z', note: null };
  project.edl = edl;
  return project;
}

test('deterministic engine generates evidence-backed recommendations across all 5 categories without mutating EDL/sync', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-rec-eng-'));
  try {
    const project = makeFixtureProject();
    const edlSnap = JSON.stringify(project.edl);
    const syncSnap = JSON.stringify(project.sync);

    const intelligence = {
      audioSource: { mediaId: 'm1', streamId: 'a1', durationSeconds: 30 },
      transcription: { status: 'ok', segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'a1', text: 'Intro', sourceStartSeconds: 0, sourceEndSeconds: 3, durationSeconds: 3, timelineStartSeconds: 0, timelineEndSeconds: 3 }] },
      silence: {
        status: 'ok',
        pauses: [
          { id: 'p-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 3, sourceEndSeconds: 6, durationSeconds: 3, timelineStartSeconds: 3, timelineEndSeconds: 6 },
          { id: 'p-2', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 10, sourceEndSeconds: 11.2, durationSeconds: 1.2, timelineStartSeconds: 10, timelineEndSeconds: 11.2 }
        ],
        speechIntervals: [{ id: 'sp-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 0, sourceEndSeconds: 3, durationSeconds: 3, timelineStartSeconds: 0, timelineEndSeconds: 3 }]
      },
      visualAnalysis: {
        events: [
          { id: 'vis-1', sourceId: 'm1', streamId: 'v1', type: 'freeze', sourceStartSeconds: 6, sourceEndSeconds: 10, durationSeconds: 4, timelineStartSeconds: 7, timelineEndSeconds: 11, detectionMethod: 'ffmpeg-freezedetect', score: null },
          { id: 'vis-2', sourceId: 'm1', streamId: 'v1', type: 'black_frame', sourceStartSeconds: 12, sourceEndSeconds: 13.5, durationSeconds: 1.5, timelineStartSeconds: 13, timelineEndSeconds: 14.5, detectionMethod: 'ffmpeg-blackdetect', score: null },
          { id: 'vis-3', sourceId: 'm1', streamId: 'v1', type: 'scene_change', sourceStartSeconds: 15, sourceEndSeconds: 15, durationSeconds: 0, timelineStartSeconds: 16, timelineEndSeconds: 16, detectionMethod: 'ffmpeg-scdet', score: 28.4 }
        ]
      }
    };

    const run1 = await runRecommendationEngine({ project, intelligence, workspaceDir: tmpDir });
    const run2 = await runRecommendationEngine({ project, intelligence, workspaceDir: tmpDir });

    assert.equal(run1.schemaVersion, RECOMMENDATION_ENGINE_SCHEMA_VERSION);
    assert.equal(run1.guarantees.noAutoApply, true);
    assert.ok(run1.stats.addedThisRun > 0);

    // Duplicate prevention on repeated runs!
    assert.equal(run2.stats.addedThisRun, 0);
    assert.equal(run2.stats.duplicatesSkipped, run1.stats.generatedThisRun);
    assert.equal(run2.recommendations.length, run1.recommendations.length);
    assert.deepEqual(run1.recommendations.map(r => r.id), run2.recommendations.map(r => r.id));

    // All 5 categories covered
    const cats = new Set(run1.recommendations.map(r => r.category));
    for (const c of ['pacing', 'audio', 'visual', 'presentation', 'timeline_sync']) {
      assert.ok(cats.has(c), `missing category ${c}`);
    }

    // All recommendations strictly valid & carry evidence & findingKind
    for (const r of run1.recommendations) {
      assert.deepEqual(validateEngineRecommendation(r), []);
      assert.equal(r.projectId, project.id);
      assert.equal(r.autoApply, false);
      assert.equal(r.status, 'pending');
    }

    // Persistence & project isolation
    const loaded = await loadProjectRecommendations(tmpDir, project.id);
    assert.equal(loaded.recommendations.length, run1.recommendations.length);
    assert.equal(await loadProjectRecommendations(tmpDir, 'other-project'), null);

    // EDL and sync strictly untouched
    assert.equal(JSON.stringify(project.edl), edlSnap);
    assert.equal(JSON.stringify(project.sync), syncSnap);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('missing and incomplete intelligence fail with clear errors', async () => {
  const project = makeFixtureProject();
  await assert.rejects(
    () => runRecommendationEngine({ project, intelligence: null, persist: false }),
    err => err.code === 'INTELLIGENCE_UNAVAILABLE'
  );
  await assert.rejects(
    () =>
      runRecommendationEngine({
        project,
        intelligence: { transcription: { status: 'skipped', segments: [] }, silence: { status: 'skipped', pauses: [], speechIntervals: [] }, visualAnalysis: { events: [] } },
        persist: false
      }),
    err => err.code === 'INTELLIGENCE_INCOMPLETE'
  );
});

test('engine recommendations integrate cleanly with Milestone 5 Proposed EDL approval & apply workflow', async () => {
  const project = makeFixtureProject();
  const baseSnap = JSON.stringify(project.edl);
  const syncSnap = JSON.stringify(project.sync);

  const understanding = await understandProjectContent({ project, providerId: 'mock' });
  const recDoc = await runRecommendationEngine({ project, understanding, persist: false });
  const calloutRec = recDoc.recommendations.find(r => r.actionType === 'add_callout');
  assert.ok(calloutRec, 'expected callout recommendation from mock understanding');

  // Invalid ID rejected
  assert.throws(
    () =>
      convertRecommendationsToProposedEdl({
        project,
        baseEdl: project.edl,
        recommendations: recDoc.recommendations,
        approvedRecommendationIds: ['does-not-exist']
      }),
    err => err.code === 'UNKNOWN_RECOMMENDATION_ID'
  );

  // Convert ONLY the approved recommendation to a Milestone 5 proposal
  const proposal = convertRecommendationsToProposedEdl({
    project,
    baseEdl: project.edl,
    recommendations: recDoc.recommendations,
    approvedRecommendationIds: [calloutRec.id]
  });
  assert.equal(proposal.status, 'pending_approval');
  assert.equal(proposal.operations.length, 1);
  assert.equal(proposal.operations[0].recommendationId, calloutRec.id);
  assert.match(proposal.operations[0].rationale, /Evidence:/);
  assert.equal(JSON.stringify(project.edl), baseSnap);

  // Stale base EDL hash rejected during approval
  assert.throws(
    () => approveProposal(proposal, { decision: 'approved', proposalId: proposal.proposalId, baseEdlHash: 'stale-hash' }),
    err => err.code === 'STALE_PROPOSAL'
  );

  // Explicit approval & application creates a new EDL version without mutating base EDL or sync
  const approved = approveProposal(proposal, {
    decision: 'approved',
    proposalId: proposal.proposalId,
    baseEdlHash: project.edl.edlHash
  });
  const { newEdl } = applyApprovedProposal({ project, proposal: approved });
  assert.equal(JSON.stringify(project.edl), baseSnap);
  assert.equal(JSON.stringify(project.sync), syncSnap);
  assert.equal(newEdl.version, 6);
  assert.equal(newEdl.approval.status, 'pending');
  assert.equal(newEdl.graphics.length, 1);
});

test('validateEngineRecommendation rejects bad confidence, severity, missing evidence, and autoApply true', () => {
  const valid = {
    id: 'r1', projectId: 'p1', category: 'pacing', type: 'long_silence',
    title: 'T', description: 'D', severity: 'low',
    confidence: { level: 'high', score: 0.9, basis: 'test' },
    findingKind: 'verified', rationale: 'R',
    evidence: [{ kind: 'audioEvent', refId: 'a1' }],
    sourceReferences: [], status: 'pending', autoApply: false, createdAt: '2027-01-01T00:00:00Z'
  };
  assert.deepEqual(validateEngineRecommendation(valid), []);
  assert.ok(validateEngineRecommendation({ ...valid, severity: 'extreme' }).length > 0);
  assert.ok(validateEngineRecommendation({ ...valid, confidence: { level: 'high', score: 2.0, basis: 'x' } }).length > 0);
  assert.ok(validateEngineRecommendation({ ...valid, evidence: [] }).length > 0);
  assert.ok(validateEngineRecommendation({ ...valid, autoApply: true }).length > 0);
  assert.ok(validateEngineRecommendation({ ...valid, status: 'auto_applied' }).length > 0);
  assert.deepEqual(validateEngineRecommendation({ ...valid, status: 'reviewed' }), []);
  assert.deepEqual(validateEngineRecommendation({ ...valid, status: 'dismissed' }), []);
});

test('updateRecommendationStatus persists review/dismiss across reruns, isolates projects, and records upstreamStatus', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-rec-status-'));
  try {
    const project = makeFixtureProject();
    const stalePartialIntel = {
      status: 'partial',
      stale: true,
      staleReason: 'Mic file replaced.',
      audioSource: { mediaId: 'm1', streamId: 'a1', durationSeconds: 30 },
      transcription: { status: 'failed', error: 'Whisper model missing', segments: [] },
      silence: {
        status: 'ok',
        pauses: [{ id: 'p-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 3, sourceEndSeconds: 6, durationSeconds: 3, timelineStartSeconds: 3, timelineEndSeconds: 6 }],
        speechIntervals: []
      },
      visualAnalysis: {
        status: 'partial',
        stale: true,
        staleReason: 'Video changed.',
        error: 'secondary cam failed',
        events: []
      }
    };

    const firstRun = await runRecommendationEngine({ project, intelligence: stalePartialIntel, workspaceDir: tmpDir });
    assert.equal(firstRun.upstreamStatus.source, 'intelligence_sidecar');
    assert.equal(firstRun.upstreamStatus.stale, true);
    assert.equal(firstRun.upstreamStatus.partial, true);
    assert.ok(firstRun.upstreamStatus.warnings.some(w => /Mic file replaced/i.test(w)));
    assert.ok(firstRun.upstreamStatus.warnings.some(w => /Whisper model missing/i.test(w)));
    assert.ok(firstRun.upstreamStatus.warnings.some(w => /secondary cam failed/i.test(w)));

    // summarizeUpstreamAnalysisStatus for clean understanding input
    assert.deepEqual(summarizeUpstreamAnalysisStatus(null, true), {
      source: 'understanding', stale: false, partial: false,
      audioStatus: null, silenceStatus: null, transcriptionStatus: null, visualStatus: null, warnings: []
    });

    const targetId = firstRun.recommendations[0].id;
    // Reject invalid status
    await assert.rejects(
      () => updateRecommendationStatus(tmpDir, project.id, targetId, { status: 'applied' }),
      err => err.code === 'INVALID_RECOMMENDATION_STATUS' && err.statusCode === 400
    );
    // Reject cross-project update
    await assert.rejects(
      () => updateRecommendationStatus(tmpDir, 'other-project', targetId, { status: 'reviewed' }),
      err => err.code === 'RECOMMENDATION_NOT_FOUND' && err.statusCode === 404
    );

    // Mark reviewed with note
    const reviewed = await updateRecommendationStatus(tmpDir, project.id, targetId, {
      status: 'reviewed',
      note: 'Checked manually'
    });
    assert.equal(reviewed.recommendation.status, 'reviewed');
    assert.equal(reviewed.recommendation.reviewNote, 'Checked manually');
    assert.ok(reviewed.recommendation.reviewedAt);

    // Rerun engine -> reviewed status and note MUST be preserved
    const secondRun = await runRecommendationEngine({ project, intelligence: stalePartialIntel, workspaceDir: tmpDir });
    const afterRerun = secondRun.recommendations.find(r => r.id === targetId);
    assert.equal(afterRerun.status, 'reviewed');
    assert.equal(afterRerun.reviewNote, 'Checked manually');

    // Dismiss then reopen
    const dismissed = await updateRecommendationStatus(tmpDir, project.id, targetId, { status: 'dismissed' });
    assert.equal(dismissed.recommendation.status, 'dismissed');
    assert.equal(dismissed.recommendation.reviewNote, 'Checked manually');
    const reopened = await updateRecommendationStatus(tmpDir, project.id, targetId, { status: 'pending', note: '' });
    assert.equal(reopened.recommendation.status, 'pending');
    assert.equal(reopened.recommendation.reviewedAt, null);
    assert.equal(reopened.recommendation.reviewNote, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: recommendations flag-off preserves savedCount, flag-on supports PATCH review without mutating project', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-rec-api-'));
  const portOn = 4521;
  const portOff = 4522;
  let srvOn = null;
  let srvOff = null;

  try {
    const project = makeFixtureProject();
    const projectFile = path.join(tmpWs, 'project.json');
    await fs.writeFile(projectFile, JSON.stringify(project, null, 2), 'utf8');
    const projectBefore = await fs.readFile(projectFile, 'utf8');

    const intelDir = path.join(tmpWs, project.id);
    await fs.mkdir(intelDir, { recursive: true });
    await fs.writeFile(
      path.join(intelDir, 'intelligence.json'),
      JSON.stringify({
        schemaVersion: '1.0.0',
        projectId: project.id,
        status: 'complete',
        audioSource: { mediaId: 'm1', streamId: 'a1', durationSeconds: 30 },
        silence: {
          status: 'ok',
          error: null,
          pauses: [{ id: 'p-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 3, sourceEndSeconds: 6, durationSeconds: 3, timelineStartSeconds: 3, timelineEndSeconds: 6 }],
          speechIntervals: []
        },
        transcription: { status: 'ok', error: null, segments: [] }
      }),
      'utf8'
    );

    // 1. Flag ON: generate, PATCH status, verify persistence and zero project.json mutation
    srvOn = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: tmpWs, FRAMEPILOT_RECOMMENDATIONS: '1', PORT: String(portOn) },
      stdio: 'ignore'
    });
    const baseOn = `http://127.0.0.1:${portOn}`;
    await waitForServer(baseOn);

    const genRes = await fetch(`${baseOn}/api/intelligence/recommend`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ useEngine: true })
    });
    assert.equal(genRes.status, 200);
    const genBody = await genRes.json();
    assert.ok(genBody.recommendations.length > 0);
    assert.equal(genBody.upstreamStatus.source, 'intelligence_sidecar');

    const recId = genBody.recommendations[0].id;
    const patchRes = await fetch(`${baseOn}/api/intelligence/recommendations/${encodeURIComponent(recId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'reviewed', note: 'Verified note' })
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.recommendation.status, 'reviewed');
    assert.equal(patchBody.recommendation.reviewNote, 'Verified note');

    const badPatch = await fetch(`${baseOn}/api/intelligence/recommendations/${encodeURIComponent(recId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'auto_apply' })
    });
    assert.equal(badPatch.status, 400);

    const missingPatch = await fetch(`${baseOn}/api/intelligence/recommendations/does-not-exist`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'dismissed' })
    });
    assert.equal(missingPatch.status, 404);

    // project.json (EDL, sync, approval) MUST be untouched
    const projectAfterOn = await fs.readFile(projectFile, 'utf8');
    assert.equal(projectAfterOn, projectBefore);
    srvOn.kill();
    srvOn = null;
    await new Promise(r => setTimeout(r, 200));

    // 2. Flag OFF: status reports savedCount, GET/POST/PATCH blocked with 403, saved file intact
    srvOff = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: tmpWs, FRAMEPILOT_RECOMMENDATIONS: '0', PORT: String(portOff) },
      stdio: 'ignore'
    });
    const baseOff = `http://127.0.0.1:${portOff}`;
    await waitForServer(baseOff);

    const stRes = await fetch(`${baseOff}/api/intelligence/recommend/status`);
    assert.equal(stRes.status, 200);
    const stBody = await stRes.json();
    assert.equal(stBody.enabled, false);
    assert.equal(stBody.savedCount, genBody.recommendations.length);

    assert.equal((await fetch(`${baseOff}/api/intelligence/recommendations`)).status, 403);
    assert.equal(
      (await fetch(`${baseOff}/api/intelligence/recommendations/${encodeURIComponent(recId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'pending' })
      })).status,
      403
    );

    const savedOnDisk = await loadProjectRecommendations(tmpWs, project.id);
    assert.equal(savedOnDisk.recommendations.find(r => r.id === recId).status, 'reviewed');
  } finally {
    if (srvOn && !srvOn.killed) srvOn.kill();
    if (srvOff && !srvOff.killed) srvOff.kill();
    await new Promise(r => setTimeout(r, 200));
    await fs.rm(tmpWs, { recursive: true, force: true }).catch(() => {});
  }
});
