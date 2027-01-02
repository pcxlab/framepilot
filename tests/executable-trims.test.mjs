import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { computeEdlHash, validateEdl } from '../server/edl.mjs';
import {
  applyApprovedProposal,
  applySafeTrimRangesToEdl,
  approveProposal,
  buildProposedEdl,
  evaluateTrimExecutionGate
} from '../server/proposed-edl.mjs';
import { executeRenderJob } from '../server/render.mjs';

function makeBaseEdl() {
  const edl = {
    schemaVersion: '1.0.0',
    planId: 'plan-trim-base',
    projectId: 'proj-trim',
    version: 3,
    createdAt: '2027-01-01T00:00:00.000Z',
    instruction: 'Trim dead air',
    output: {
      width: 1920,
      height: 1080,
      frameRate: 30,
      container: 'mp4',
      videoCodec: 'libx264',
      audioCodec: 'aac',
      audioSampleRate: 48000,
      audioChannels: 1,
      audioChannelLayout: 'mono'
    },
    totalDurationSeconds: 20,
    timelineStartSeconds: 0,
    sources: {},
    audioPlan: {},
    strategy: {},
    overrides: {},
    segments: [
      {
        id: 'seg-1',
        index: 1,
        timelineIn: 0,
        timelineOut: 10,
        durationSeconds: 10,
        layout: 'screen-with-pip',
        video: {
          mediaId: 'm-scr',
          streamId: 'm-scr:0',
          streamIndex: 0,
          sourceIn: 2,
          sourceOut: 12,
          offsetSeconds: 0,
          verificationState: 'inherited_same_source',
          inheritedFrom: { anchorVerified: true },
          scaleMode: 'contain'
        },
        presenter: {
          visible: true,
          mediaId: 'm-pres',
          streamId: 'm-pres:0',
          streamIndex: 0,
          sourceIn: 5,
          sourceOut: 15,
          offsetSeconds: 0,
          verificationState: 'verified_auto',
          placement: { position: 'bottom-right', widthRatio: 0.24, marginPx: 24, shape: 'circle' }
        },
        audio: {
          mediaId: 'm-scr',
          streamId: 'm-scr:1',
          streamIndex: 1,
          sourceIn: 2,
          sourceOut: 12,
          offsetSeconds: 0,
          verificationState: 'reference',
          muted: false,
          gainDb: 0
        },
        transitionIn: { type: 'none', durationSeconds: 0 }
      },
      {
        id: 'seg-2',
        index: 2,
        timelineIn: 10,
        timelineOut: 20,
        durationSeconds: 10,
        layout: 'screen-full',
        video: {
          mediaId: 'm-scr',
          streamId: 'm-scr:0',
          streamIndex: 0,
          sourceIn: 12,
          sourceOut: 22,
          offsetSeconds: 0,
          verificationState: 'inherited_same_source',
          inheritedFrom: { anchorVerified: true },
          scaleMode: 'contain'
        },
        presenter: null,
        audio: {
          mediaId: 'm-scr',
          streamId: 'm-scr:1',
          streamIndex: 1,
          sourceIn: 12,
          sourceOut: 22,
          offsetSeconds: 0,
          verificationState: 'reference',
          muted: false,
          gainDb: 0
        },
        transitionIn: { type: 'crossfade', durationSeconds: 0.25 }
      }
    ],
    graphics: [
      { id: 'gfx-before', type: 'callout', timelineIn: 0.5, timelineOut: 2.0, width: 400, height: 100, position: 'top-right', marginPx: 24, zIndex: 25, props: { title: 'Early' } },
      { id: 'gfx-after', type: 'callout', timelineIn: 15.0, timelineOut: 18.0, width: 400, height: 100, position: 'top-right', marginPx: 24, zIndex: 25, props: { title: 'Late' } }
    ],
    captions: [
      { id: 'cap-before', text: 'Opening cue', startSeconds: 0.5, endSeconds: 2.0, reviewStatus: 'edited' },
      { id: 'cap-after', text: 'Closing cue', startSeconds: 15.0, endSeconds: 18.0, reviewStatus: 'edited' }
    ],
    history: [],
    validation: { valid: true, errors: [] }
  };
  edl.edlHash = computeEdlHash(edl);
  edl.approval = { status: 'approved', version: 3, edlHash: edl.edlHash, decidedAt: '2027-01-01T00:00:00.000Z' };
  return edl;
}

function makeProject(edl) {
  return {
    id: edl.projectId,
    name: 'Trim Test Project',
    media: [
      { id: 'm-scr', name: 'scr.mp4', durationSeconds: 30, streams: [{ id: 'm-scr:0', streamIndex: 0, type: 'video', enabled: true }, { id: 'm-scr:1', streamIndex: 1, type: 'audio', enabled: true }] },
      { id: 'm-pres', name: 'pres.mp4', durationSeconds: 30, streams: [{ id: 'm-pres:0', streamIndex: 0, type: 'video', enabled: true }] }
    ],
    sync: {
      version: 2,
      status: 'complete',
      referenceStreamId: 'm-scr:1',
      results: {
        'm-scr:1': { streamId: 'm-scr:1', offsetSeconds: 0, status: 'reference', verificationState: 'reference', manual: false, confidence: 1 },
        'm-scr:0': { streamId: 'm-scr:0', offsetSeconds: 0, status: 'synchronized', verificationState: 'inherited_same_source', manual: false, confidence: 1 },
        'm-pres:0': { streamId: 'm-pres:0', offsetSeconds: 0, status: 'synchronized', verificationState: 'verified_auto', manual: false, confidence: 0.99 }
      }
    },
    edl
  };
}

function makeHealthyIntelligence() {
  return {
    status: 'complete',
    stale: false,
    silence: { status: 'ok', pauses: [], speechIntervals: [] },
    visualAnalysis: {
      status: 'complete',
      stale: false,
      events: [],
      localizedActivity: { status: 'complete', stale: false, intervals: [] }
    }
  };
}

function makeSafeTrimRec(id, start, end, actionType = 'trim_pause') {
  return {
    id,
    actionType,
    title: `Safe dead air ${start}-${end}s`,
    rationale: 'Verified silence with no localized screen activity.',
    where: { timelineStartSeconds: start, timelineEndSeconds: end },
    safeTrimWindow: {
      safe: true,
      trimStartSeconds: start,
      trimEndSeconds: end,
      removableSeconds: Number((end - start).toFixed(3)),
      speechOverlap: false,
      leadingPadSeconds: 0.15,
      trailingPadSeconds: 0.15,
      reason: 'Safe silence window.'
    },
    deliberatePause: { likelyDeliberate: false, reasons: [] },
    evidence: [{ kind: 'silence', refId: 'p1', sourceId: 'm-scr', streamId: 'm-scr:1', sourceStartSeconds: start + 2, sourceEndSeconds: end + 2, timelineStartSeconds: start, timelineEndSeconds: end }]
  };
}

test('applySafeTrimRangesToEdl handles single cut, multi-segment cuts, merging, exact sourceIn/Out, ripple, and immutability', () => {
  const base = makeBaseEdl();
  const snap = JSON.stringify(base);

  // Single cut inside seg-1 (3 -> 5s); preserves offset (+2s video/audio, +5s presenter)
  const r1 = applySafeTrimRangesToEdl(base, [{ startSeconds: 3, endSeconds: 5, recommendationId: 'r1' }]);
  assert.equal(r1.ok, true);
  assert.equal(JSON.stringify(base), snap, 'input EDL must never mutate');
  assert.equal(r1.totalDurationDeltaSeconds, -2);
  assert.equal(r1.edl.totalDurationSeconds, 18);
  assert.equal(r1.edl.segments.length, 3);
  assert.equal(r1.edl.segments[0].video.sourceIn, 2);
  assert.equal(r1.edl.segments[0].video.sourceOut, 5);
  assert.equal(r1.edl.segments[1].video.sourceIn, 7);
  assert.equal(r1.edl.segments[1].video.sourceOut, 12);
  assert.equal(r1.edl.segments[1].presenter.sourceIn, 10);
  assert.equal(r1.edl.segments[1].presenter.sourceOut, 15);
  assert.equal(r1.edl.segments[1].timelineIn, 3);
  assert.equal(r1.edl.segments[1].timelineOut, 8);
  assert.deepEqual(r1.edl.segments[1].transitionIn, { type: 'none', durationSeconds: 0 });
  // Graphics/captions before cut unchanged; after cut rippled left by 2s
  assert.equal(r1.edl.graphics[0].timelineIn, 0.5);
  assert.equal(r1.edl.graphics[1].timelineIn, 13.0);
  assert.equal(r1.edl.graphics[1].timelineOut, 16.0);
  assert.equal(r1.edl.captions[0].startSeconds, 0.5);
  assert.equal(r1.edl.captions[1].startSeconds, 13.0);
  assert.equal(r1.edl.captions[1].endSeconds, 16.0);
  assert.equal(r1.graphicsShiftedCount, 1);
  assert.equal(r1.captionsShiftedCount, 1);

  // Overlapping + adjacent cuts merge deterministically & span segment boundary (8->11s + 11->12s)
  const r2 = applySafeTrimRangesToEdl(base, [
    { startSeconds: 11, endSeconds: 12, recommendationId: 'b' },
    { startSeconds: 8, endSeconds: 11.2, recommendationId: 'a' }
  ]);
  const r2Rev = applySafeTrimRangesToEdl(base, [
    { startSeconds: 8, endSeconds: 11.2, recommendationId: 'a' },
    { startSeconds: 11, endSeconds: 12, recommendationId: 'b' }
  ]);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.removedRanges, r2Rev.removedRanges);
  assert.equal(r2.removedRanges.length, 1);
  assert.equal(r2.removedRanges[0].startSeconds, 8);
  assert.equal(r2.removedRanges[0].endSeconds, 12);
  assert.equal(r2.edl.totalDurationSeconds, 16);

  // Cut exactly at segment boundary (10 -> 12s)
  const r3 = applySafeTrimRangesToEdl(base, [{ startSeconds: 10, endSeconds: 12, recommendationId: 'bound' }]);
  assert.equal(r3.ok, true);
  assert.equal(r3.edl.segments.length, 2);
  assert.equal(r3.edl.segments[1].video.sourceIn, 14);
  assert.equal(r3.edl.totalDurationSeconds, 18);

  // Multiple disjoint cuts
  const r4 = applySafeTrimRangesToEdl(base, [
    { startSeconds: 3, endSeconds: 4, recommendationId: 'd1' },
    { startSeconds: 12, endSeconds: 14, recommendationId: 'd2' }
  ]);
  assert.equal(r4.ok, true);
  assert.equal(r4.edl.totalDurationSeconds, 17);
  assert.equal(r4.edl.graphics[1].timelineIn, 12.0); // rippled by 1 + 2 = 3s
});

test('applySafeTrimRangesToEdl blocks spanning graphics/captions, tiny fragments, and invalid ranges', () => {
  const base = makeBaseEdl();

  assert.equal(applySafeTrimRangesToEdl(base, [{ startSeconds: 1.5, endSeconds: 3.0 }]).code, 'GRAPHIC_OVERLAPS_CUT');
  assert.equal(applySafeTrimRangesToEdl(base, [{ startSeconds: 14.5, endSeconds: 15.5 }]).code, 'GRAPHIC_OVERLAPS_CUT');

  const capOnly = makeBaseEdl();
  capOnly.graphics = [];
  assert.equal(applySafeTrimRangesToEdl(capOnly, [{ startSeconds: 14.5, endSeconds: 15.5 }]).code, 'CAPTION_OVERLAPS_CUT');

  // Leaves 0.1s fragment (< 0.25s min) -> blocked
  const emptyOverlays = makeBaseEdl();
  emptyOverlays.graphics = [];
  emptyOverlays.captions = [];
  assert.equal(applySafeTrimRangesToEdl(emptyOverlays, [{ startSeconds: 0.1, endSeconds: 3.0 }]).code, 'TINY_FRAGMENT');

  // Negative, reversed, zero-length, past-end, NaN
  for (const bad of [
    { startSeconds: -1, endSeconds: 2 },
    { startSeconds: 5, endSeconds: 4 },
    { startSeconds: 5, endSeconds: 5 },
    { startSeconds: 18, endSeconds: 25 },
    { startSeconds: NaN, endSeconds: 5 }
  ]) {
    assert.equal(applySafeTrimRangesToEdl(capOnly, [bad]).code, 'INVALID_TRIM_RANGE');
  }
});

test('evaluateTrimExecutionGate enforces every Closure 1.1.2, feature, deliberate, and sync gate', () => {
  const base = makeBaseEdl();
  const project = makeProject(base);
  const okAssessment = { classification: 'dead_air_candidate', trimEligible: true };
  const okRec = makeSafeTrimRec('r-ok', 3, 5);

  assert.equal(evaluateTrimExecutionGate({
    rec: okRec, start: 3, end: 5, visualActivityAssessment: okAssessment,
    intelligence: makeHealthyIntelligence(), project, baseEdl: base
  }).executable, true);

  const badCases = [
    ['missing localized', { ...makeHealthyIntelligence(), visualAnalysis: { status: 'complete', stale: false, events: [] } }],
    ['failed localized', { ...makeHealthyIntelligence(), visualAnalysis: { status: 'complete', stale: false, events: [], localizedActivity: { status: 'failed', intervals: [] } } }],
    ['disabled localized', { ...makeHealthyIntelligence(), visualAnalysis: { status: 'complete', stale: false, events: [], localizedActivity: { status: 'disabled', intervals: [] } } }],
    ['preserved localized', { ...makeHealthyIntelligence(), visualAnalysis: { status: 'complete', stale: false, events: [], localizedActivity: { status: 'complete', preservedFromPriorRun: true, intervals: [] } } }],
    ['stale localized', { ...makeHealthyIntelligence(), visualAnalysis: { status: 'complete', stale: false, events: [], localizedActivity: { status: 'complete', stale: true, intervals: [] } } }],
    ['stale visual', { ...makeHealthyIntelligence(), visualAnalysis: { status: 'complete', stale: true, events: [], localizedActivity: { status: 'complete', intervals: [] } } }],
    ['stale audio', { ...makeHealthyIntelligence(), stale: true }],
    ['failed silence', { ...makeHealthyIntelligence(), silence: { status: 'failed', pauses: [] } }]
  ];
  for (const [label, intel] of badCases) {
    const g = evaluateTrimExecutionGate({ rec: okRec, start: 3, end: 5, visualActivityAssessment: okAssessment, intelligence: intel, project, baseEdl: base });
    assert.equal(g.executable, false, label);
    assert.equal(g.status, 'blocked', label);
  }

  // Deliberate pause, unsafe trim window, trimEligible=false, feature disabled, manual unverified sync
  assert.equal(evaluateTrimExecutionGate({
    rec: { ...okRec, deliberatePause: { likelyDeliberate: true, reasons: ['question'] } },
    start: 3, end: 5, visualActivityAssessment: okAssessment, intelligence: makeHealthyIntelligence(), project, baseEdl: base
  }).code, 'DELIBERATE_PAUSE');

  assert.equal(evaluateTrimExecutionGate({
    rec: { ...okRec, safeTrimWindow: { safe: false, reason: 'speech overlap' } },
    start: 3, end: 5, visualActivityAssessment: okAssessment, intelligence: makeHealthyIntelligence(), project, baseEdl: base
  }).code, 'UNSAFE_TRIM_WINDOW');

  assert.equal(evaluateTrimExecutionGate({
    rec: okRec, start: 3, end: 5, visualActivityAssessment: { trimEligible: false, reason: 'active demo' },
    intelligence: makeHealthyIntelligence(), project, baseEdl: base
  }).code, 'VISUAL_ACTIVITY_BLOCKED');

  assert.equal(evaluateTrimExecutionGate({
    rec: okRec, start: 3, end: 5, visualActivityAssessment: okAssessment,
    intelligence: makeHealthyIntelligence(), project: { ...project, features: { 'localized-activity': false } }, baseEdl: base
  }).code, 'FEATURE_DISABLED');

  const unverifiedProj = structuredClone(project);
  unverifiedProj.sync.results['m-pres:0'].manual = true;
  unverifiedProj.sync.results['m-pres:0'].verificationState = 'manual_unverified';
  assert.equal(evaluateTrimExecutionGate({
    rec: okRec, start: 3, end: 5, visualActivityAssessment: okAssessment,
    intelligence: makeHealthyIntelligence(), project: unverifiedProj, baseEdl: base
  }).code, 'SYNC_NOT_VERIFIED');
});

test('proposal lifecycle: create -> approve -> apply executable trim, block stale, and leave review-only untouched', () => {
  const base = makeBaseEdl();
  const project = makeProject(base);
  const syncSnap = JSON.stringify(project.sync);
  const recExec = makeSafeTrimRec('rec-cut', 4, 6);
  const recBlocked = makeSafeTrimRec('rec-span', 14.5, 16); // overlaps gfx-after (15->18)

  const prop = buildProposedEdl({
    project,
    baseEdl: base,
    recommendations: [recExec, recBlocked],
    approvedRecommendationIds: ['rec-cut', 'rec-span'],
    intelligence: makeHealthyIntelligence()
  });

  assert.equal(prop.diff.executableTrimCount, 1);
  assert.equal(prop.diff.blockedTrimCount, 1);
  assert.equal(prop.diff.segmentsChanged, true);
  assert.equal(prop.diff.totalDurationDeltaSeconds, -2);
  assert.equal(prop.diff.removedRanges.length, 1);
  assert.equal(prop.operations.find(o => o.recommendationId === 'rec-span').blockedCode, 'GRAPHIC_OVERLAPS_CUT');
  assert.equal(base.totalDurationSeconds, 20); // base immutable!

  const approved = approveProposal(prop, { decision: 'approved', currentEdl: base });
  const { newEdl: nextEdl } = applyApprovedProposal({ project, proposal: approved });
  assert.equal(nextEdl.version, 4);
  assert.equal(nextEdl.approval.status, 'pending');
  assert.equal(nextEdl.totalDurationSeconds, 18);
  assert.equal(nextEdl.validation.valid, true);
  assert.equal(nextEdl.history.some(h => h.version === 3 && h.edlHash === base.edlHash), true);
  assert.equal(JSON.stringify(project.sync), syncSnap);

  // Blocked-only proposal apply produces zero segment or duration change
  const blockedOnlyProp = buildProposedEdl({
    project,
    baseEdl: base,
    recommendations: [recBlocked],
    approvedRecommendationIds: ['rec-span'],
    intelligence: makeHealthyIntelligence()
  });
  assert.equal(blockedOnlyProp.diff.segmentsChanged, false);
  assert.equal(blockedOnlyProp.diff.totalDurationDeltaSeconds, 0);
  const blockedApproved = approveProposal(blockedOnlyProp, { decision: 'approved', currentEdl: base });
  const { newEdl: unchangedEdl } = applyApprovedProposal({ project, proposal: blockedApproved });
  assert.equal(unchangedEdl.totalDurationSeconds, 20);
  assert.equal(unchangedEdl.segments.length, 2);

  // Stale apply rejected
  assert.throws(
    () => applyApprovedProposal({ project: { ...project, edl: nextEdl }, proposal: approved }),
    err => err.code === 'STALE_PROPOSAL'
  );
});

test('real FFmpeg end-to-end: approved safe trim shortens render, preserves sync, and ripples graphic + caption', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-exec-trim-e2e-'));
  try {
    const scrPath = path.join(tmp, 'scr.mp4');
    const presPath = path.join(tmp, 'pres.mp4');

    // 10s screen + tone(0-3s 440Hz) -> silence(3-6s) -> tone(6-10s 660Hz)
    const mkScr = spawnSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=640x360:r=30:d=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=4',
      '-filter_complex', '[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]',
      '-map', '0:v', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ac', '1',
      scrPath
    ]);
    assert.equal(mkScr.status, 0);

    const mkPres = spawnSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x334155:s=320x320:r=30:d=10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      presPath
    ]);
    assert.equal(mkPres.status, 0);

    const edl = {
      schemaVersion: '1.0.0',
      planId: 'plan-e2e',
      projectId: 'proj-e2e',
      version: 1,
      totalDurationSeconds: 10,
      output: { width: 640, height: 360, frameRate: 30, container: 'mp4', videoCodec: 'libx264', audioCodec: 'aac', audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono' },
      segments: [{
        id: 'seg-1', index: 1, timelineIn: 0, timelineOut: 10, durationSeconds: 10, layout: 'screen-with-pip',
        video: { mediaId: 'm-scr', streamId: 'm-scr:0', streamIndex: 0, sourceIn: 0, sourceOut: 10, offsetSeconds: 0, verificationState: 'inherited_same_source', inheritedFrom: { anchorVerified: true }, scaleMode: 'contain' },
        presenter: { visible: true, mediaId: 'm-pres', streamId: 'm-pres:0', streamIndex: 0, sourceIn: 0, sourceOut: 10, offsetSeconds: 0, verificationState: 'verified_auto', placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 16, shape: 'circle' } },
        audio: { mediaId: 'm-scr', streamId: 'm-scr:1', streamIndex: 1, sourceIn: 0, sourceOut: 10, offsetSeconds: 0, verificationState: 'reference', muted: false, gainDb: 0 },
        transitionIn: { type: 'none', durationSeconds: 0 }
      }],
      graphics: [
        { id: 'gfx-post', type: 'callout', timelineIn: 7.0, timelineOut: 9.0, width: 220, height: 76, position: 'top-right', marginPx: 16, zIndex: 25, props: { title: 'Post-Cut', body: 'Rippled to 5-7s', badge: 'OK', animation: 'none' } }
      ],
      captions: [
        { id: 'cap-post', text: 'Rippled caption cue', startSeconds: 7.0, endSeconds: 9.0, reviewStatus: 'edited' }
      ],
      overrides: { captionStyle: { presetId: 'clean_dark' } },
      sources: {}, audioPlan: {}, strategy: {}, history: [], validation: { valid: true, errors: [] }
    };
    edl.edlHash = computeEdlHash(edl);
    edl.approval = { status: 'approved', version: 1, edlHash: edl.edlHash, decidedAt: new Date().toISOString() };

    const project = {
      id: 'proj-e2e',
      name: 'Exec Trim E2E',
      media: [
        { id: 'm-scr', name: 'scr.mp4', path: scrPath, sizeBytes: statSync(scrPath).size, durationSeconds: 10, streams: [{ id: 'm-scr:0', streamIndex: 0, type: 'video', enabled: true }, { id: 'm-scr:1', streamIndex: 1, type: 'audio', enabled: true }] },
        { id: 'm-pres', name: 'pres.mp4', path: presPath, sizeBytes: statSync(presPath).size, durationSeconds: 10, streams: [{ id: 'm-pres:0', streamIndex: 0, type: 'video', enabled: true }] }
      ],
      sync: {
        version: 1, status: 'complete', referenceStreamId: 'm-scr:1',
        results: {
          'm-scr:1': { streamId: 'm-scr:1', offsetSeconds: 0, status: 'reference', verificationState: 'reference', manual: false, confidence: 1 },
          'm-scr:0': { streamId: 'm-scr:0', offsetSeconds: 0, status: 'synchronized', verificationState: 'inherited_same_source', manual: false, confidence: 1 },
          'm-pres:0': { streamId: 'm-pres:0', offsetSeconds: 0, status: 'synchronized', verificationState: 'verified_auto', manual: false, confidence: 0.99 }
        }
      },
      edl
    };

    const rec = makeSafeTrimRec('rec-silence', 3.5, 5.5);
    const prop = buildProposedEdl({
      project,
      baseEdl: edl,
      recommendations: [rec],
      approvedRecommendationIds: ['rec-silence'],
      intelligence: makeHealthyIntelligence()
    });
    assert.equal(prop.diff.executableTrimCount, 1);
    assert.equal(prop.diff.totalDurationDeltaSeconds, -2);
    assert.equal(prop.proposedEdl.graphics[0].timelineIn, 5.0);
    assert.equal(prop.proposedEdl.captions[0].startSeconds, 5.0);

    const approved = approveProposal(prop, { decision: 'approved', currentEdl: edl });
    const { newEdl: nextEdl } = applyApprovedProposal({ project, proposal: approved });
    const renderEdl = { ...nextEdl, approval: { status: 'approved', version: nextEdl.version, edlHash: nextEdl.edlHash, decidedAt: new Date().toISOString() } };
    const deliv = await executeRenderJob({
      project: { ...project, edl: renderEdl },
      deliverablesDir: path.join(tmp, 'deliv'),
      rawOptions: { normalizeAudio: false, videoPreset: 'ultrafast', videoCrf: 23 }
    });

    assert.ok(Math.abs(deliv.durationSeconds - 8.0) <= 1 / 30 + 0.01, `got ${deliv.durationSeconds}s`);
    // Full decode clean
    const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', deliv.outputPath, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.equal(dec.status, 0);
    assert.equal(dec.stderr.trim(), '');
    // Verify silence after cut shrunk from 3s to ~1s
    const sil = spawnSync('ffmpeg', ['-i', deliv.outputPath, '-af', 'silencedetect=n=-35dB:d=0.5', '-vn', '-f', 'null', '-'], { encoding: 'utf8' });
    const durMatch = sil.stderr.match(/silence_duration:\s*(\d+(?:\.\d+)?)/);
    assert.ok(durMatch, sil.stderr);
    const silDur = Number(durMatch[1]);
    assert.ok(silDur >= 0.8 && silDur <= 1.25, `expected ~1.0s silence after removing 2s, got ${silDur}s`);
    // Extract representative frames before cut, right after cut, during rippled graphic+caption, and tail
    const framesDir = 'C:\\Users\\Admin\\.gemini\\antigravity\\brain\\47c6e62c-a924-4f87-bbf2-97543de732cd\\scratch\\exec-trims\\frames';
    await fs.mkdir(framesDir, { recursive: true });
    for (const [label, sec] of [['01-pre-cut-2.0s', 2.0], ['02-post-cut-3.8s', 3.8], ['03-rippled-gfx-cap-6.0s', 6.0], ['04-post-gfx-cap-7.5s', 7.5]]) {
      spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(sec), '-i', deliv.outputPath, '-frames:v', '1', '-q:v', '2', path.join(framesDir, `${label}.jpg`)]);
    }
    // Extract 1.5s audio clip centered across the cut (3.0 -> 4.5s) for real click/pop inspection
    spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '2.5', '-t', '3.0', '-i', deliv.outputPath, '-vn', '-ar', '16000', '-ac', '1', path.join(framesDir, 'cut-boundary-audio.wav')]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
