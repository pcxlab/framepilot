import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDITING_QUALITY_DIMENSIONS,
  SUPPORTED_PROPOSED_ACTIONS,
  assessDeliberatePause,
  computePriorityRanking,
  computeSafeTrimWindow,
  detectAdjacentSpanDependencies,
  detectCompositionOverlapRisks,
  detectContextDependencies,
  detectNoisySceneBursts,
  detectRecommendationConflicts,
  detectRepetitionAndRecaps,
  resolveEventTimeMapping
} from '../server/editing-quality.mjs';
import {
  runRecommendationEngine,
  validateEngineRecommendation
} from '../server/recommendation-engine.mjs';
import { assessWhisperLanguageCompatibility } from '../server/audio-intel.mjs';
import { createEmptyUnifiedDocument } from '../server/content-intel.mjs';
import { buildProposedEdl } from '../server/proposed-edl.mjs';
import { computeEdlHash, validateEdl } from '../server/edl.mjs';
import {
  formatExecutionModeLabel,
  summarizeRecommendationSafety
} from '../app/src/intelligencePresentation.ts';

function makeProject({
  id = 'eq-proj',
  duration = 40,
  sourceIn = 0,
  sourceOut = 40,
  videoOffset = 0,
  videoSyncStatus = 'synchronized',
  videoManual = false,
  presenter = null,
  graphics = [],
  captions = [],
  audioMuted = false,
  hasVideo = true,
  hasAudio = true
} = {}) {
  const streams = [];
  if (hasVideo) {
    streams.push({ id: 'v1', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', sourceLabel: 'Screen', durationSeconds: 60 });
  }
  if (hasAudio) {
    streams.push({ id: 'a1', streamIndex: hasVideo ? 1 : 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', sourceLabel: 'Mic', durationSeconds: 60 });
  }
  const results = {};
  if (hasAudio) {
    results.a1 = { streamId: 'a1', mediaId: 'm1', mediaName: 'rec.mp4', streamIndex: hasVideo ? 1 : 0, offsetSeconds: 0, status: 'reference', manual: false, confidence: 1, verificationState: 'reference' };
  }
  if (hasVideo) {
    results.v1 = {
      streamId: 'v1', mediaId: 'm1', mediaName: 'rec.mp4', streamIndex: 0,
      offsetSeconds: videoOffset, status: videoSyncStatus, manual: videoManual,
      confidence: videoManual ? null : 0.95,
      verificationState: videoManual ? 'manual_unverified' : 'verified_auto',
      method: videoManual ? 'manual' : 'same_file'
    };
  }
  const segDur = Math.max(0.5, sourceOut - sourceIn);
  const edl = {
    schemaVersion: '1.0.0', planId: 'plan-1', projectId: id, projectName: 'Quality Fixture', version: 1,
    createdAt: '2027-01-01T00:00:00.000Z', instruction: '',
    output: { width: 1920, height: 1080, frameRate: 30 },
    totalDurationSeconds: segDur, timelineStartSeconds: 0,
    synchronization: { referenceStreamId: hasAudio ? 'a1' : 'v1', syncStatus: videoManual ? 'needs_review' : 'verified', streams: [] },
    sources: {}, audioPlan: { continuous: true }, strategy: { summary: 'Test' }, overrides: {},
    ...(graphics.length ? { graphics } : {}),
    ...(captions.length ? { captions } : {}),
    segments: [
      {
        id: 'seg-1', timelineIn: 0, timelineOut: segDur, durationSeconds: segDur,
        layout: presenter ? 'screen-pip' : 'screen-full',
        video: hasVideo ? { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn, sourceOut, sourceDurationSeconds: 60 } : null,
        presenter,
        audio: hasAudio ? { mediaId: 'm1', streamId: 'a1', streamIndex: hasVideo ? 1 : 0, sourceIn, sourceOut, sourceDurationSeconds: 60, muted: audioMuted } : { muted: true },
        transitionIn: { type: 'none', durationSeconds: 0 }
      }
    ],
    warnings: [], unresolvedDecisions: [], history: []
  };
  edl.edlHash = computeEdlHash(edl);
  edl.validation = validateEdl(edl);
  edl.approval = { status: 'approved', version: 1, edlHash: edl.edlHash, decidedAt: '2027-01-01T00:00:00.000Z', note: null };
  return {
    id, name: 'Quality Fixture',
    media: [{ id: 'm1', name: 'rec.mp4', durationSeconds: duration, streams }],
    sync: { version: 2, status: videoManual ? 'needs_review' : 'complete', referenceStreamId: hasAudio ? 'a1' : 'v1', results },
    edl
  };
}

function makeUnderstanding(projectId, patch = {}) {
  return {
    ...createEmptyUnifiedDocument({
      projectId,
      provider: { id: 'test-synth', kind: 'deterministic', label: 'Synthetic Quality Harness', capabilities: { shotBoundaries: true, freezes: true, blacks: true, captions: true, audioEvents: true, topics: true, highlights: true } }
    }),
    ...patch
  };
}

test('quality model exposes all 8 explicit dimensions and safe trim padding respects speech boundaries', () => {
  assert.equal(EDITING_QUALITY_DIMENSIONS.length, 8);
  const safe = computeSafeTrimWindow({
    startTime: 5.0, endTime: 8.0,
    speechIntervals: [{ timelineStartSeconds: 1.0, timelineEndSeconds: 5.0 }, { timelineStartSeconds: 8.0, timelineEndSeconds: 12.0 }]
  });
  assert.equal(safe.safe, true);
  assert.equal(safe.trimStartSeconds, 5.2);
  assert.equal(safe.trimEndSeconds, 7.8);
  assert.equal(safe.removableSeconds, 2.6);

  const overlap = computeSafeTrimWindow({
    startTime: 5.0, endTime: 8.0,
    captions: [{ timelineStartSeconds: 6.0, timelineEndSeconds: 7.5 }]
  });
  assert.equal(overlap.safe, false);
  assert.equal(overlap.speechOverlap, true);

  const tooTight = computeSafeTrimWindow({
    startTime: 5.0, endTime: 5.6,
    speechIntervals: [{ timelineStartSeconds: 2.0, timelineEndSeconds: 5.0 }, { timelineStartSeconds: 5.6, timelineEndSeconds: 9.0 }]
  });
  assert.equal(tooTight.safe, false);
  assert.equal(tooTight.speechOverlap, false);
});

test('context dependency, deliberate pause, repetition vs recap, and noisy scene bursts behave honestly', () => {
  const deps = detectContextDependencies({
    startTime: 10, endTime: 12,
    captions: [
      { id: 'c1', text: 'Step 2: click here to apply this setting as shown above.', timelineStartSeconds: 10.5, timelineEndSeconds: 13.0 }
    ]
  });
  assert.ok(deps.some(d => d.kind === 'sequential_step'));
  assert.ok(deps.some(d => d.kind === 'visual_reference'));
  assert.ok(deps.some(d => d.kind === 'deictic_reference'));

  const qPause = assessDeliberatePause({
    startTime: 10, endTime: 12.5,
    captions: [{ text: 'Why does that happen?', timelineStartSeconds: 7.5, timelineEndSeconds: 9.8 }]
  });
  assert.equal(qPause.likelyDeliberate, true);

  const rep = detectRepetitionAndRecaps([
    { id: 'r1', text: 'Configure project output format before rendering final deliverable audio', timelineStartSeconds: 0, timelineEndSeconds: 4 },
    { id: 'r2', text: 'Configure project output format before rendering final deliverable audio', timelineStartSeconds: 10, timelineEndSeconds: 14 },
    { id: 'r3', text: 'To recap, configure project output format before rendering final deliverable audio', timelineStartSeconds: 22, timelineEndSeconds: 26 }
  ]);
  assert.equal(rep.length, 2);
  assert.equal(rep[0].kind, 'possible_repetition');
  assert.equal(rep[1].kind, 'deliberate_recap');

  const noisy = detectNoisySceneBursts([
    { id: 's1', timelineTimeSeconds: 5.0 },
    { id: 's2', timelineTimeSeconds: 5.8 },
    { id: 's3', timelineTimeSeconds: 6.7 },
    { id: 's4', timelineTimeSeconds: 20.0 }
  ]);
  assert.ok(noisy.has('s1') && noisy.has('s2') && noisy.has('s3'));
  assert.ok(!noisy.has('s4'));
});

test('composition overlap risks respect circular Presenter PiP, existing graphics, and captions', () => {
  const project = makeProject({
    presenter: {
      visible: true, mediaId: 'p1', streamId: 'pv1',
      placement: { position: 'top-right', shape: 'circle', widthRatio: 0.2, marginPx: 24 }
    },
    graphics: [{ id: 'g-bl', type: 'lower-third', timelineIn: 0, timelineOut: 10, width: 500, height: 110, position: 'bottom-left', marginPx: 32 }],
    captions: [{ id: 'c1', timelineStartSeconds: 0, timelineEndSeconds: 10, text: 'Hello' }]
  });
  const calloutRisks = detectCompositionOverlapRisks({ actionType: 'add_callout', startTime: 2, endTime: 5, edl: project.edl });
  assert.ok(calloutRisks.some(r => r.includes('circle Presenter PiP')));

  const ltRisks = detectCompositionOverlapRisks({ actionType: 'add_lower_third', startTime: 2, endTime: 5, edl: project.edl });
  assert.ok(ltRisks.some(r => r.includes('Overlaps existing graphic "g-bl"')));
  assert.ok(ltRisks.some(r => r.includes('caption safe zone')));
});

test('unsupported actions are rejected explicitly by buildProposedEdl', () => {
  const project = makeProject();
  assert.ok(Object.hasOwn(SUPPORTED_PROPOSED_ACTIONS, 'add_callout'));
  assert.throws(
    () =>
      buildProposedEdl({
        project,
        baseEdl: project.edl,
        recommendations: [
          { id: 'bad-1', actionType: 'auto_color_grade', title: 'Grade', rationale: 'Fake', where: { timelineStartSeconds: 0, timelineEndSeconds: 2 } }
        ],
        approvedRecommendationIds: ['bad-1']
      }),
    err => err.code === 'UNSUPPORTED_ACTION_TYPE'
  );
});

test('conflict detection catches contradiction, redundant_scope, overlap, and blocked_by_sync', () => {
  const recs = [
    { id: 'a', title: 'Freeze', actionType: 'trim_freeze', type: 'freeze_frame', startTime: 5, endTime: 10 },
    { id: 'b', title: 'Callout', actionType: 'add_callout', type: 'callout_opportunity', startTime: 6, endTime: 9 },
    { id: 'c', title: 'Pause', actionType: 'trim_pause', type: 'long_silence', startTime: 6, endTime: 8 },
    { id: 'd', title: 'Density', actionType: 'trim_pause', type: 'poor_pacing_density', startTime: 1, endTime: 20 },
    { id: 'e', title: 'Sync', actionType: 'review_sync', type: 'sync_uncertainty', startTime: 7, endTime: 7 }
  ];
  const map = detectRecommendationConflicts(recs);
  assert.ok(map.get('a').some(c => c.kind === 'contradiction' && c.recId === 'b'));
  assert.ok(map.get('a').some(c => c.kind === 'overlap' && c.recId === 'c'));
  assert.ok(map.get('c').some(c => c.kind === 'redundant_scope' && c.recId === 'd'));
  assert.ok(map.get('c').some(c => c.kind === 'blocked_by_sync' && c.recId === 'e'));
});

test('Scenario 1: concise well-paced recording emits zero recommendations with clear explanation', async () => {
  const project = makeProject({
    id: 's1', duration: 20, sourceIn: 0, sourceOut: 20,
    presenter: { visible: true, mediaId: 'p1', streamId: 'pv1', placement: { position: 'bottom-right', shape: 'circle', widthRatio: 0.2, marginPx: 24 } }
  });
  const edlSnap = JSON.stringify(project.edl);
  const understanding = makeUnderstanding('s1', {
    audioEvents: [
      { id: 'sp-1', sourceId: 'm1', streamId: 'a1', eventType: 'speech', sourceStartSeconds: 0, sourceEndSeconds: 19.6, durationSeconds: 19.6, method: 'ffmpeg-silencedetect-complement' },
      { id: 'p-short', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 9.0, sourceEndSeconds: 9.4, durationSeconds: 0.4, method: 'ffmpeg-silencedetect' }
    ],
    captions: [{ id: 'c1', sourceId: 'm1', streamId: 'a1', text: 'Here is a clean, concise explanation of the feature.', sourceStartSeconds: 0, sourceEndSeconds: 19, timelineStartSeconds: 0, timelineEndSeconds: 19 }]
  });
  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  assert.equal(doc.recommendations.length, 0);
  assert.ok(doc.noRecommendationReasons.length >= 3);
  assert.equal(JSON.stringify(project.edl), edlSnap);
});

test('Scenario 2: long silence dead air ranks higher than deliberate post-question pause', async () => {
  const project = makeProject({ id: 's2', duration: 30, sourceIn: 0, sourceOut: 30 });
  const understanding = makeUnderstanding('s2', {
    audioEvents: [
      { id: 'sp1', sourceId: 'm1', streamId: 'a1', eventType: 'speech', sourceStartSeconds: 0, sourceEndSeconds: 4, durationSeconds: 4, method: 'ffmpeg-silencedetect-complement' },
      { id: 'p-dead', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 4, sourceEndSeconds: 7.5, durationSeconds: 3.5, method: 'ffmpeg-silencedetect' },
      { id: 'sp2', sourceId: 'm1', streamId: 'a1', eventType: 'speech', sourceStartSeconds: 7.5, sourceEndSeconds: 12, durationSeconds: 4.5, method: 'ffmpeg-silencedetect-complement' },
      { id: 'p-delib', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 12, sourceEndSeconds: 14.5, durationSeconds: 2.5, method: 'ffmpeg-silencedetect' }
    ],
    captions: [
      { id: 'c1', sourceId: 'm1', streamId: 'a1', text: 'Opening the preferences pane.', sourceStartSeconds: 0, sourceEndSeconds: 4, timelineStartSeconds: 0, timelineEndSeconds: 4 },
      { id: 'c2', sourceId: 'm1', streamId: 'a1', text: 'What happens if we disable caching?', sourceStartSeconds: 7.5, sourceEndSeconds: 11.9, timelineStartSeconds: 7.5, timelineEndSeconds: 11.9 }
    ]
  });
  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  const dead = doc.recommendations.find(r => r.evidence[0]?.refId === 'p-dead');
  const delib = doc.recommendations.find(r => r.evidence[0]?.refId === 'p-delib');
  assert.ok(dead && delib);
  assert.equal(dead.safeTrimWindow.safe, true);
  assert.equal(dead.safeTrimWindow.trimStartSeconds, 4.2);
  assert.equal(dead.safeTrimWindow.trimEndSeconds, 7.3);
  assert.equal(delib.deliberatePause.likelyDeliberate, true);
  assert.equal(delib.findingKind, 'requires_review');
  assert.ok(dead.ranking.priorityIndex > delib.ranking.priorityIndex);
  assert.equal(dead.ranking.isProbability, false);
});

test('Scenario 3: repeated explanation and deliberate recap are separated and marked low-confidence review', async () => {
  const project = makeProject({ id: 's3', duration: 30, sourceIn: 0, sourceOut: 30 });
  const understanding = makeUnderstanding('s3', {
    captions: [
      { id: 'c1', sourceId: 'm1', streamId: 'a1', text: 'Save approved project changes before exporting final video deliverables', sourceStartSeconds: 0, sourceEndSeconds: 5, timelineStartSeconds: 0, timelineEndSeconds: 5 },
      { id: 'c2', sourceId: 'm1', streamId: 'a1', text: 'Save approved project changes before exporting final video deliverables', sourceStartSeconds: 8, sourceEndSeconds: 13, timelineStartSeconds: 8, timelineEndSeconds: 13 },
      { id: 'c3', sourceId: 'm1', streamId: 'a1', text: 'To recap, save approved project changes before exporting final video deliverables', sourceStartSeconds: 20, sourceEndSeconds: 25, timelineStartSeconds: 20, timelineEndSeconds: 25 }
    ]
  });
  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  const rep = doc.recommendations.find(r => r.type === 'repetition_candidate');
  const recap = doc.recommendations.find(r => r.type === 'deliberate_recap_note');
  assert.ok(rep && recap);
  assert.equal(rep.confidence.level, 'low');
  assert.equal(rep.confidence.score, null);
  assert.equal(rep.findingKind, 'requires_review');
  assert.equal(recap.severity, 'info');
  assert.equal(recap.findingKind, 'requires_review');
});

test('Scenario 4: demo freeze overlapping speech and dependent step is protected from cutting', async () => {
  const project = makeProject({ id: 's4', duration: 25, sourceIn: 0, sourceOut: 25 });
  const understanding = makeUnderstanding('s4', {
    freezes: [{ id: 'fr1', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 4, sourceEndSeconds: 10, durationSeconds: 6, method: 'ffmpeg-freezedetect' }],
    captions: [{ id: 'c1', sourceId: 'm1', streamId: 'a1', text: 'Step 2: look at this config option on the screen.', sourceStartSeconds: 5, sourceEndSeconds: 9, timelineStartSeconds: 5, timelineEndSeconds: 9 }]
  });
  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  const fr = doc.recommendations.find(r => r.type === 'freeze_frame');
  assert.ok(fr);
  assert.equal(fr.safeTrimWindow.safe, false);
  assert.equal(fr.safeTrimWindow.speechOverlap, true);
  assert.ok(fr.contextDependencies.length >= 2);
  assert.equal(fr.findingKind, 'requires_review');
  assert.equal(fr.severity, 'info');
});

test('Scenario 5: visually significant rapid scene burst is flagged as noisy visual churn', async () => {
  const project = makeProject({ id: 's5', duration: 25, sourceIn: 0, sourceOut: 25 });
  const understanding = makeUnderstanding('s5', {
    shotBoundaries: [
      { id: 'sb1', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 5.0, score: 26, method: 'ffmpeg-scdet' },
      { id: 'sb2', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 5.9, score: 24, method: 'ffmpeg-scdet' },
      { id: 'sb3', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 6.8, score: 22, method: 'ffmpeg-scdet' },
      { id: 'sb4', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 18.0, score: 28, method: 'ffmpeg-scdet' }
    ]
  });
  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  const burst = doc.recommendations.find(r => r.evidence[0]?.refId === 'sb1');
  const clean = doc.recommendations.find(r => r.evidence[0]?.refId === 'sb4');
  assert.ok(burst && clean);
  assert.equal(burst.noisyVisualBurst, true);
  assert.equal(burst.findingKind, 'requires_review');
  assert.equal(clean.noisyVisualBurst, undefined);
  assert.ok(clean.ranking.priorityIndex > burst.ranking.priorityIndex);
});

test('Scenario 6: nonzero sync offset and trimmed EDL segment map accurately and flag out-of-trim events', async () => {
  const project = makeProject({ id: 's6', sourceIn: 10, sourceOut: 30, videoOffset: 4.5 });
  const inTrim = resolveEventTimeMapping(
    { sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 15, sourceEndSeconds: 18 },
    { project }
  );
  assert.equal(inTrim.status, 'mapped_edl');
  assert.equal(inTrim.timelineStartSeconds, 5);
  assert.equal(inTrim.timelineEndSeconds, 8);

  const outTrim = resolveEventTimeMapping(
    { sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 2, sourceEndSeconds: 5 },
    { project }
  );
  assert.equal(outTrim.status, 'outside_edl_trim');
  assert.equal(outTrim.timelineStartSeconds, null);

  const unmapped = resolveEventTimeMapping(
    { sourceId: 'other-src', streamId: 'other-stream', sourceStartSeconds: 2, sourceEndSeconds: 4 },
    { project: makeProject({ id: 's6b', hasVideo: false, hasAudio: true }) }
  );
  assert.equal(unmapped.status, 'source_only_unmapped');
  assert.equal(unmapped.timelineStartSeconds, null);

  const understanding = makeUnderstanding('s6', {
    audioEvents: [
      { id: 'p-in', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 15, sourceEndSeconds: 18, durationSeconds: 3, method: 'ffmpeg-silencedetect' },
      { id: 'p-out', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 2, sourceEndSeconds: 5, durationSeconds: 3, method: 'ffmpeg-silencedetect' }
    ]
  });
  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  const recIn = doc.recommendations.find(r => r.evidence[0]?.refId === 'p-in');
  const recOut = doc.recommendations.find(r => r.evidence[0]?.refId === 'p-out');
  assert.equal(recIn.startTime, 5);
  assert.equal(recIn.endTime, 8);
  assert.equal(recOut.timeMapping.status, 'outside_edl_trim');
  assert.equal(recOut.findingKind, 'requires_review');
  assert.equal(recOut.startTime, null);
});

test('Scenario 7: ambiguous unverified sync evidence triggers review, blocks auto-trust, and keeps source-combo compatibility', async () => {
  const project = makeProject({ id: 's7', sourceIn: 0, sourceOut: 20, videoOffset: 2.0, videoManual: true, videoSyncStatus: 'manual_unverified' });
  const understanding = makeUnderstanding('s7', {
    audioEvents: [
      { id: 'p-amb', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 1.5, sourceEndSeconds: 4.0, durationSeconds: 2.5, method: 'ffmpeg-silencedetect' }
    ],
    highlights: [
      { id: 'hl-1', kind: 'callout', title: 'Check step', reason: 'Uncalibrated hint', timelineStartSeconds: 2.0, timelineEndSeconds: 5.0, basis: 'mock' }
    ]
  });
  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  for (const r of doc.recommendations) {
    assert.deepEqual(validateEngineRecommendation(r), []);
    assert.equal(r.autoApply, false);
  }
  const pause = doc.recommendations.find(r => r.evidence[0]?.refId === 'p-amb');
  assert.equal(pause.findingKind, 'requires_review');
  assert.ok(pause.conflictsWith.some(c => c.kind === 'blocked_by_sync'));
  assert.ok(pause.conflictsWith.some(c => c.kind === 'contradiction'));

  // Audio-only and video-only projects work cleanly
  const audioOnlyDoc = await runRecommendationEngine({
    project: makeProject({ id: 'ao', hasVideo: false, hasAudio: true }),
    understanding: makeUnderstanding('ao', {
      audioEvents: [{ id: 'pa', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 2, sourceEndSeconds: 5, durationSeconds: 3, method: 'ffmpeg-silencedetect' }]
    }),
    persist: false
  });
  assert.equal(audioOnlyDoc.recommendations.length, 1);

  const videoOnlyDoc = await runRecommendationEngine({
    project: makeProject({ id: 'vo', hasVideo: true, hasAudio: false }),
    understanding: makeUnderstanding('vo', {
      blacks: [{ id: 'b1', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 1, sourceEndSeconds: 2, durationSeconds: 1, method: 'ffmpeg-blackdetect' }]
    }),
    persist: false
  });
  assert.ok(videoOnlyDoc.recommendations.some(r => r.type === 'black_frame'));

  // Presentation helpers work accurately
  assert.equal(formatExecutionModeLabel({ actionSupported: true, executionMode: 'edl_graphic_patch' }).tone, 'supported');
  assert.equal(formatExecutionModeLabel({ actionSupported: true, executionMode: 'manual_review_operation' }).tone, 'review');
  assert.equal(formatExecutionModeLabel({ actionSupported: false, executionMode: 'unsupported' }).tone, 'unsupported');
  const tags = summarizeRecommendationSafety(pause);
  assert.ok(tags.some(t => t.includes('conflict')));

  // Ranking sanity check
  const ranked = computePriorityRanking(pause);
  assert.ok(ranked.priorityIndex >= 0 && ranked.priorityIndex <= 100);
  assert.equal(ranked.isProbability, false);
});

test('non-zero EDL offset (+1.836s muted opening segment) aligns safe-trim, context, and deliberate-pause coordinates without false overlaps', async () => {
  // Mirrors TEST01: muted opening segment-01 [0 -> 1.836], active audio segment-02 [1.836 -> 54.895] (src 0 -> 53.059),
  // and trailing segment-03 [54.895 -> 62.039] (src 53.059 -> 60.202).
  const offset = 1.836;
  const project = {
    id: 'test01-coord',
    name: 'Offset Regression',
    media: [
      {
        id: 'm1', name: 'screen.mp4', durationSeconds: 60.203,
        streams: [
          { id: 'v1', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', durationSeconds: 60.203 },
          { id: 'a1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'primary', durationSeconds: 60.203 }
        ]
      }
    ],
    sync: {
      version: 2, status: 'complete', referenceStreamId: 'a1',
      results: {
        a1: { streamId: 'a1', mediaId: 'm1', mediaName: 'screen.mp4', streamIndex: 1, offsetSeconds: 0, status: 'reference', manual: false, confidence: 1, method: 'reference' },
        v1: { streamId: 'v1', mediaId: 'm1', mediaName: 'screen.mp4', streamIndex: 0, offsetSeconds: 0, status: 'synchronized', manual: false, confidence: 1, method: 'same-source' }
      }
    },
    edl: {
      version: 11, edlHash: 'offset11', totalDurationSeconds: 62.039,
      output: { width: 1920, height: 1080, frameRate: 30 },
      segments: [
        {
          id: 'segment-01', timelineIn: 0, timelineOut: offset, durationSeconds: offset, layout: 'screen-full',
          video: { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn: 0, sourceOut: offset, sourceDurationSeconds: 60.203 },
          presenter: null,
          audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 0, sourceOut: offset, sourceDurationSeconds: 60.203, muted: true }
        },
        {
          id: 'segment-02', timelineIn: offset, timelineOut: 54.895, durationSeconds: 53.059, layout: 'screen-full',
          video: { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn: 0, sourceOut: 53.059, sourceDurationSeconds: 60.203 },
          presenter: null,
          audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 0, sourceOut: 53.059, sourceDurationSeconds: 60.203, muted: false }
        },
        {
          id: 'segment-03', timelineIn: 54.895, timelineOut: 62.039, durationSeconds: 7.144, layout: 'screen-full',
          video: { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn: 53.059, sourceOut: 60.202, sourceDurationSeconds: 60.203 },
          presenter: null,
          audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 53.059, sourceOut: 60.202, sourceDurationSeconds: 60.203, muted: false }
        }
      ],
      graphics: [], captions: []
    }
  };

  // Source-time events (sync-projected timelineStartSeconds == sourceStartSeconds, NO +1.836s EDL shift yet)
  const speechIntervals = [
    { id: 'sp-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 3.0, sourceEndSeconds: 48.2, timelineStartSeconds: 3.0, timelineEndSeconds: 48.2 }
  ];
  const captions = [
    { id: 'c-q', sourceId: 'm1', streamId: 'a1', text: 'Did that make sense?', sourceStartSeconds: 44.0, sourceEndSeconds: 48.0, timelineStartSeconds: 44.0, timelineEndSeconds: 48.0 }
  ];
  const shotBoundaries = [
    { id: 'sb-1', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 10.0, timelineTimeSeconds: 10.0, score: 25 }
  ];

  // 1. Opening dead air [src 0 -> 2.8] mapped to [tl 1.836 -> 4.636]
  const openMap = resolveEventTimeMapping(
    { sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 0, sourceEndSeconds: 2.8 },
    { project }
  );
  assert.equal(openMap.timelineStartSeconds, 1.836);
  assert.equal(openMap.timelineEndSeconds, 4.636);

  const openSafe = computeSafeTrimWindow({
    startTime: openMap.timelineStartSeconds,
    endTime: openMap.timelineEndSeconds,
    speechIntervals,
    captions,
    project,
    leadingPadSeconds: 0.2,
    trailingPadSeconds: 0.2
  });
  assert.equal(openSafe.safe, true);
  assert.equal(openSafe.speechOverlap, false);
  assert.equal(openSafe.trimStartSeconds, 1.936); // no speech before opening -> 0.1s lead
  assert.equal(openSafe.trimEndSeconds, 4.436); // speech starts at tl 4.836 (src 3.0) -> 0.2s tail

  // 2. Trailing dead air [src 48.205 -> 60.202] mapped to [tl 50.041 -> 62.038]
  const tailMap = resolveEventTimeMapping(
    { sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 48.205, sourceEndSeconds: 60.202 },
    { project }
  );
  const tailSafe = computeSafeTrimWindow({
    startTime: tailMap.timelineStartSeconds,
    endTime: tailMap.timelineEndSeconds,
    speechIntervals,
    captions,
    project,
    leadingPadSeconds: 0.2,
    trailingPadSeconds: 0.2
  });
  assert.equal(tailSafe.safe, true);
  assert.equal(tailSafe.speechOverlap, false);
  assert.equal(tailSafe.trimStartSeconds, 50.241); // preserves 0.2s lead after src 48.2 (tl 50.036)

  // 3. Deliberate pause immediately after EDL-mapped question (src 48.0 -> tl 49.836)
  const delib = assessDeliberatePause({
    startTime: tailMap.timelineStartSeconds, // tl 50.041 (only 0.205s after question!)
    endTime: tailMap.timelineEndSeconds,
    captions,
    shotBoundaries,
    project
  });
  assert.equal(delib.likelyDeliberate, true);
  assert.match(delib.reasons[0], /spoken question/i);

  // 4. Context dependency does NOT falsely match unshifted coordinates
  const ctxAtWrongUnshifted = detectContextDependencies({
    startTime: 41.0, // src ~39.164 -> far from src 44.0 (tl 45.836)
    endTime: 41.5,
    captions: [{ id: 'c-dep', sourceId: 'm1', streamId: 'a1', text: 'Click here next', sourceStartSeconds: 44.0, sourceEndSeconds: 46.0 }],
    project,
    lookaroundSeconds: 3.0
  });
  assert.equal(ctxAtWrongUnshifted.length, 0);

  // 5. Genuine speech overlap & short natural pause MUST remain protected
  const realOverlap = computeSafeTrimWindow({
    startTime: offset + 10,
    endTime: offset + 12,
    speechIntervals,
    captions,
    project
  });
  assert.equal(realOverlap.safe, false);
  assert.equal(realOverlap.speechOverlap, true);

  const shortNatural = computeSafeTrimWindow({
    startTime: offset + 0.0,
    endTime: offset + 0.5,
    speechIntervals: [{ id: 'sp-adj', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 0.5, sourceEndSeconds: 5.0 }],
    captions: [],
    project,
    leadingPadSeconds: 0.2,
    trailingPadSeconds: 0.2,
    minRemovableSeconds: 0.4
  });
  assert.equal(shortNatural.safe, false);
  assert.equal(shortNatural.speechOverlap, false);

  // 6. Zero-offset EDL maps identically
  const zeroProj = makeProject({ id: 'zero-off', sourceIn: 0, sourceOut: 30 });
  const zeroSafe = computeSafeTrimWindow({
    startTime: 0,
    endTime: 3,
    speechIntervals: [{ id: 'sz', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 3, sourceEndSeconds: 10 }],
    captions: [],
    project: zeroProj
  });
  assert.equal(zeroSafe.safe, true);
  assert.equal(zeroSafe.trimEndSeconds, 2.8);
});

test('Whisper language/model compatibility surfaces warnings honestly and qualifies/suppresses unreliable semantic cues', async () => {
  const enOnlyEn = assessWhisperLanguageCompatibility({ modelFile: 'ggml-base.en.bin', language: 'en' });
  assert.equal(enOnlyEn.status, 'english_only_unverified');
  assert.equal(enOnlyEn.englishOnlyModel, true);
  assert.equal(enOnlyEn.autoLanguageDetectionSupported, false);
  assert.equal(enOnlyEn.reliableForSemanticEvidence, false);
  assert.match(enOnlyEn.warning, /Hinglish|mixed-language/i);

  const mismatch = assessWhisperLanguageCompatibility({ modelFile: 'ggml-base.en.bin', language: 'hi' });
  assert.equal(mismatch.status, 'mismatch');
  assert.equal(mismatch.reliableForSemanticEvidence, false);
  assert.match(mismatch.warning, /English-only/i);

  const multi = assessWhisperLanguageCompatibility({ modelFile: 'ggml-base.bin', language: 'hi' });
  assert.equal(multi.status, 'multilingual_configured');
  assert.equal(multi.englishOnlyModel, false);
  assert.equal(multi.warning, null);

  // Recommendation engine qualifies semantic cues on english_only_unverified and warns in upstreamStatus
  const project = makeProject({ id: 'lang-proj', sourceIn: 0, sourceOut: 20 });
  const unverifiedIntel = {
    status: 'complete',
    audioSource: { mediaId: 'm1', streamId: 'a1', durationSeconds: 20 },
    model: { engine: 'ffmpeg-whisper.cpp', file: 'ggml-base.en.bin', language: 'en' },
    transcription: {
      status: 'ok',
      languageCompatibility: enOnlyEn,
      segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'a1', text: 'Hallucinated question?', sourceStartSeconds: 0, sourceEndSeconds: 3, durationSeconds: 3, timelineStartSeconds: 0, timelineEndSeconds: 3 }]
    },
    silence: {
      status: 'ok',
      pauses: [{ id: 'p-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 3.1, sourceEndSeconds: 5.5, durationSeconds: 2.4, timelineStartSeconds: 3.1, timelineEndSeconds: 5.5 }],
      speechIntervals: [{ id: 'sp-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 0, sourceEndSeconds: 3.0, durationSeconds: 3.0, timelineStartSeconds: 0, timelineEndSeconds: 3.0 }]
    }
  };
  const docUnverified = await runRecommendationEngine({ project, intelligence: unverifiedIntel, persist: false });
  assert.equal(docUnverified.upstreamStatus.languageCompatibility.status, 'english_only_unverified');
  assert.ok(docUnverified.upstreamStatus.warnings.some(w => /English-only model/i.test(w)));
  const pauseUnv = docUnverified.recommendations.find(r => r.evidence[0]?.refId === 'p-1');
  assert.ok(pauseUnv.risks.some(r => /without automatic language detection/i.test(r)));

  // Mismatch suppresses unreliable semantic caption cues while keeping speech-boundary protection active
  const mismatchIntel = {
    ...unverifiedIntel,
    model: { engine: 'ffmpeg-whisper.cpp', file: 'ggml-base.en.bin', language: 'hi' },
    transcription: { ...unverifiedIntel.transcription, languageCompatibility: mismatch }
  };
  const docMismatch = await runRecommendationEngine({ project, intelligence: mismatchIntel, persist: false });
  const pauseMis = docMismatch.recommendations.find(r => r.evidence[0]?.refId === 'p-1');
  assert.equal(pauseMis.deliberatePause.likelyDeliberate, false);
  assert.deepEqual(pauseMis.contextDependencies, []);
  assert.equal(docMismatch.upstreamStatus.languageCompatibility.status, 'mismatch');
});

test('Stage 5.1: deliberate-pause assessment excludes noisy scene bursts, recognizes reflection/incomplete cues, preserves provenance & uncertainty', () => {
  // 1. Rapid noisy visual burst (scroll/flicker) must NOT disguise dead air as a deliberate slide transition
  const noisyShots = [
    { id: 'sb-n1', timelineTimeSeconds: 10.0, score: 22 },
    { id: 'sb-n2', timelineTimeSeconds: 10.8, score: 25 },
    { id: 'sb-n3', timelineTimeSeconds: 11.4, score: 21 }
  ];
  const noisyDeadAir = assessDeliberatePause({
    startTime: 9.8,
    endTime: 12.2,
    captions: [{ id: 'c-plain', text: 'Opening the preferences pane.', timelineStartSeconds: 6.5, timelineEndSeconds: 9.5 }],
    shotBoundaries: noisyShots
  });
  assert.equal(noisyDeadAir.observationType, 'deliberate_pause_assessment');
  assert.equal(noisyDeadAir.likelyDeliberate, false);
  assert.equal(noisyDeadAir.methodClass, 'deterministic_no_signal');
  assert.equal(noisyDeadAir.ignoredNoisySceneCount, 3);
  assert.equal(noisyDeadAir.signals.length, 0);
  assert.equal(noisyDeadAir.evidenceRefs.length, 0);
  assert.equal(noisyDeadAir.confidence.level, 'uncalibrated');
  assert.equal(noisyDeadAir.confidence.score, null);
  assert.ok(noisyDeadAir.uncertainty.some(u => /Ignored 3 rapid visual-burst/i.test(u)));

  // 2. Isolated meaningful scene change IS classified as deliberate transition beat
  const isolatedScene = assessDeliberatePause({
    startTime: 20.0,
    endTime: 22.0,
    captions: [{ id: 'c-plain2', text: 'Opening the preferences pane.', timelineStartSeconds: 17.0, timelineEndSeconds: 19.7 }],
    shotBoundaries: [{ id: 'sb-meaningful', timelineTimeSeconds: 20.3, score: 28 }]
  });
  assert.equal(isolatedScene.likelyDeliberate, true);
  assert.equal(isolatedScene.methodClass, 'deterministic');
  assert.deepEqual(isolatedScene.evidenceRefs, ['sb-meaningful']);
  assert.equal(isolatedScene.signals[0].kind, 'meaningful_scene_change');
  assert.equal(isolatedScene.confidence.level, 'low');
  assert.equal(isolatedScene.confidence.score, null);

  // 3. Reflection prompt and incomplete mid-thought clause cues
  const reflection = assessDeliberatePause({
    startTime: 10.0,
    endTime: 12.0,
    captions: [{ id: 'c-ref', text: 'Take a look at the timeline.', timelineStartSeconds: 7.0, timelineEndSeconds: 9.7 }],
    shotBoundaries: [{ id: 'sb-meaningful', timelineTimeSeconds: 10.2, score: 28 }]
  });
  assert.equal(reflection.likelyDeliberate, true);
  assert.equal(reflection.methodClass, 'deterministic_pattern');
  assert.ok(reflection.signals.some(s => s.kind === 'reflection_prompt' && s.evidenceRefId === 'c-ref'));
  assert.ok(reflection.signals.some(s => s.kind === 'meaningful_scene_change' && s.evidenceRefId === 'sb-meaningful'));
  assert.deepEqual(reflection.evidenceRefs, ['c-ref', 'sb-meaningful']);
  assert.equal(reflection.confidence.level, 'medium', 'corroborating speech + visual cues earn medium confidence');
  assert.equal(reflection.confidence.score, null);

  const incomplete = assessDeliberatePause({
    startTime: 15.0,
    endTime: 16.5,
    captions: [{ id: 'c-inc', text: 'We export lossless audio because', timelineStartSeconds: 12.0, timelineEndSeconds: 14.8 }]
  });
  assert.equal(incomplete.likelyDeliberate, true);
  assert.equal(incomplete.signals[0].kind, 'incomplete_clause');
  assert.equal(incomplete.evidenceRefs[0], 'c-inc');
  assert.equal(incomplete.confidence.level, 'low');

  const trailingEllipsis = assessDeliberatePause({
    startTime: 18.0,
    endTime: 19.5,
    captions: [{ id: 'c-ell', text: 'Now wait for the render...', timelineStartSeconds: 15.0, timelineEndSeconds: 17.8 }]
  });
  assert.equal(trailingEllipsis.likelyDeliberate, true);
  assert.equal(trailingEllipsis.signals[0].kind, 'incomplete_clause');

  // 4. Missing modalities report honest uncertainty without fabricating observations
  const missingModalities = assessDeliberatePause({ startTime: 5.0, endTime: 7.0 });
  assert.equal(missingModalities.likelyDeliberate, false);
  assert.ok(missingModalities.uncertainty.some(u => /No transcript captions/i.test(u)));
  assert.ok(missingModalities.uncertainty.some(u => /No visual shot boundaries/i.test(u)));

  // 5. Missing timeline coordinate returns safe uncalibrated result
  const unmapped = assessDeliberatePause({ startTime: null, endTime: null });
  assert.equal(unmapped.likelyDeliberate, false);
  assert.equal(unmapped.confidence.level, 'uncalibrated');
});

test('Stage 5.1: detectNoisySceneBursts respects EDL trims and recommendation engine keeps approved EDL immutable', async () => {
  const project = makeProject({ id: 's51-rec', duration: 30, sourceIn: 5, sourceOut: 30 });
  const edlBefore = JSON.stringify(project.edl);

  // Two shot boundaries inside the EDL trim (src 10, 10.6 -> tl 5, 5.6) plus one trimmed-out (src 1.0)
  // must NOT form a 3-event burst inside the active EDL timeline.
  const trimSafeShots = [
    { id: 'sb-out', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 1.0, score: 25 },
    { id: 'sb-in1', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 10.0, score: 25 },
    { id: 'sb-in2', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 10.6, score: 25 }
  ];
  const burstSet = detectNoisySceneBursts(trimSafeShots, { project });
  assert.equal(burstSet.size, 0, 'trimmed-out shot boundary must not pollute active-timeline burst detection');

  // Full recommendation engine run: noisy burst dead air vs reflection-prompt deliberate pause
  const understanding = makeUnderstanding('s51-rec', {
    audioEvents: [
      { id: 'sp-1', sourceId: 'm1', streamId: 'a1', eventType: 'speech', sourceStartSeconds: 5, sourceEndSeconds: 10, durationSeconds: 5, method: 'ffmpeg-silencedetect-complement' },
      { id: 'p-noisy', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 10, sourceEndSeconds: 12.5, durationSeconds: 2.5, method: 'ffmpeg-silencedetect' },
      { id: 'sp-2', sourceId: 'm1', streamId: 'a1', eventType: 'speech', sourceStartSeconds: 12.5, sourceEndSeconds: 18, durationSeconds: 5.5, method: 'ffmpeg-silencedetect-complement' },
      { id: 'p-reflect', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 18, sourceEndSeconds: 20.5, durationSeconds: 2.5, method: 'ffmpeg-silencedetect' }
    ],
    captions: [
      { id: 'c1', sourceId: 'm1', streamId: 'a1', text: 'Opening the panel.', sourceStartSeconds: 5, sourceEndSeconds: 9.8 },
      { id: 'c2', sourceId: 'm1', streamId: 'a1', text: 'Take a look at this chart.', sourceStartSeconds: 12.5, sourceEndSeconds: 17.8 }
    ],
    shotBoundaries: [
      { id: 'sb-b1', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 10.3, score: 24 },
      { id: 'sb-b2', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 11.0, score: 24 },
      { id: 'sb-b3', sourceId: 'm1', streamId: 'v1', sourceTimeSeconds: 11.8, score: 24 }
    ]
  });

  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  const noisyRec = doc.recommendations.find(r => r.evidence.some(e => e.refId === 'p-noisy'));
  const reflectRec = doc.recommendations.find(r => r.evidence.some(e => e.refId === 'p-reflect'));
  assert.ok(noisyRec && reflectRec);
  assert.equal(noisyRec.deliberatePause.likelyDeliberate, false);
  assert.equal(noisyRec.deliberatePause.ignoredNoisySceneCount, 3);
  assert.equal(reflectRec.deliberatePause.likelyDeliberate, true);
  assert.equal(reflectRec.findingKind, 'requires_review');
  assert.ok(reflectRec.deliberatePause.evidenceRefs.includes('c2'));
  assert.ok(noisyRec.ranking.priorityIndex > reflectRec.ranking.priorityIndex);
  assert.equal(JSON.stringify(project.edl), edlBefore, 'approved EDL must remain strictly immutable');
  assert.equal(doc.recommendations.every(r => r.autoApply === false), true);
});

test('Stage 5.2: adjacent-span dependencies link continuations, explicit references, setups, recap bridges, and corroborated visual demos honestly', () => {
  // 1. Sentence continuation: lowercase next span = supported; capitalized = possible with uncertainty
  const contSupported = detectAdjacentSpanDependencies({
    captions: [
      { id: 'c1', text: 'We export lossless audio because', timelineStartSeconds: 1.0, timelineEndSeconds: 3.0 },
      { id: 'c2', text: 'it preserves full dynamic range.', timelineStartSeconds: 3.4, timelineEndSeconds: 5.5 }
    ]
  });
  const sc = contSupported.dependencies.find(d => d.kind === 'sentence_continuation');
  assert.ok(sc);
  assert.equal(sc.dependencyStatus, 'supported');
  assert.equal(sc.methodClass, 'deterministic_pattern');
  assert.deepEqual(sc.sourceSpanIds, ['c1']);
  assert.deepEqual(sc.dependentSpanIds, ['c2']);
  assert.deepEqual(sc.evidenceRefs, ['c1', 'c2']);
  assert.equal(sc.confidence.level, 'medium');
  assert.equal(sc.confidence.score, null);
  assert.equal(sc.timelineStartSeconds, 1.0);
  assert.equal(sc.timelineEndSeconds, 5.5);

  const contCap = detectAdjacentSpanDependencies({
    captions: [
      { id: 'c1', text: 'Then check the output...', timelineStartSeconds: 1.0, timelineEndSeconds: 3.0 },
      { id: 'c2', text: 'Next we open Settings.', timelineStartSeconds: 3.3, timelineEndSeconds: 5.0 }
    ]
  });
  const scCap = contCap.dependencies.find(d => d.kind === 'sentence_continuation');
  assert.ok(scCap);
  assert.equal(scCap.dependencyStatus, 'possible');
  assert.equal(scCap.confidence.level, 'low');
  assert.ok(scCap.uncertainty.some(u => /capital letter/i.test(u)));

  // 2. Explicit backward reference = supported; weak pronoun alone = possible (NOT promoted to trim-blocking)
  const refRes = detectAdjacentSpanDependencies({
    captions: [
      { id: 'r1', text: 'Configure the sample rate first.', timelineStartSeconds: 10.0, timelineEndSeconds: 12.0 },
      { id: 'r2', text: 'This builds directly on the previous step.', timelineStartSeconds: 12.5, timelineEndSeconds: 15.0 }
    ]
  });
  const expRef = refRes.dependencies.find(d => d.kind === 'backward_reference');
  assert.ok(expRef);
  assert.equal(expRef.dependencyStatus, 'supported');
  assert.equal(expRef.confidence.level, 'medium');
  assert.deepEqual(expRef.evidenceRefs, ['r1', 'r2']);

  const weakRes = detectAdjacentSpanDependencies({
    captions: [
      { id: 'w1', text: 'The export panel opens quickly.', timelineStartSeconds: 10.0, timelineEndSeconds: 12.0 },
      { id: 'w2', text: 'It works reliably.', timelineStartSeconds: 12.4, timelineEndSeconds: 14.0 }
    ]
  });
  const weakRef = weakRes.dependencies.find(d => d.kind === 'backward_reference');
  assert.ok(weakRef);
  assert.equal(weakRef.dependencyStatus, 'possible');
  assert.equal(weakRef.confidence.level, 'low');
  assert.equal(weakRef.confidence.score, null);
  assert.ok(weakRef.uncertainty.length > 0);
  // Weak adjacent pronoun MUST NOT escalate into detectContextDependencies (avoids over-protection)
  const depsWeak = detectContextDependencies({
    startTime: 12.0,
    endTime: 12.4,
    captions: [
      { id: 'w1', text: 'The export panel opens quickly.', timelineStartSeconds: 10.0, timelineEndSeconds: 12.0 },
      { id: 'w2', text: 'It works reliably.', timelineStartSeconds: 12.4, timelineEndSeconds: 14.0 }
    ]
  });
  assert.equal(depsWeak.some(d => d.kind === 'backward_reference'), false);

  // 3. Setup / question followed by linked explanation
  const qaRes = detectAdjacentSpanDependencies({
    captions: [
      { id: 'q1', text: 'Why do we normalize loudness?', timelineStartSeconds: 20.0, timelineEndSeconds: 22.0 },
      { id: 'q2', text: 'To keep volume consistent across platforms.', timelineStartSeconds: 22.5, timelineEndSeconds: 25.0 }
    ]
  });
  const qa = qaRes.dependencies.find(d => d.kind === 'setup_follow_up');
  assert.ok(qa);
  assert.equal(qa.dependencyStatus, 'supported');
  assert.deepEqual(qa.sourceSpanIds, ['q1']);
  assert.deepEqual(qa.dependentSpanIds, ['q2']);

  // 4. Recap bridge connecting two adjacent spans
  const recapRes = detectAdjacentSpanDependencies({
    captions: [
      { id: 'rc1', text: 'We validated pixel format and audio levels.', timelineStartSeconds: 30.0, timelineEndSeconds: 33.0 },
      { id: 'rc2', text: 'To recap, both checks passed before delivery.', timelineStartSeconds: 33.5, timelineEndSeconds: 36.0 }
    ]
  });
  const rb = recapRes.dependencies.find(d => d.kind === 'recap_bridge');
  assert.ok(rb);
  assert.equal(rb.dependencyStatus, 'supported');
  assert.deepEqual(rb.evidenceRefs, ['rc1', 'rc2']);

  // 5. Visual demo reference requires a NON-NOISY shot boundary
  const visCaps = [
    { id: 'v1', text: 'Watch the preview window.', timelineStartSeconds: 40.0, timelineEndSeconds: 42.0 },
    { id: 'v2', text: 'As you can see, the waveform aligns cleanly.', timelineStartSeconds: 42.4, timelineEndSeconds: 45.0 }
  ];
  const visNoShot = detectAdjacentSpanDependencies({ captions: visCaps, shotBoundaries: [] });
  assert.equal(visNoShot.dependencies.some(d => d.kind === 'visual_demo_reference'), false);

  const visNoisyOnly = detectAdjacentSpanDependencies({
    captions: visCaps,
    shotBoundaries: [
      { id: 'n1', timelineTimeSeconds: 42.0, score: 24 },
      { id: 'n2', timelineTimeSeconds: 42.7, score: 24 },
      { id: 'n3', timelineTimeSeconds: 43.3, score: 24 }
    ]
  });
  assert.equal(visNoisyOnly.dependencies.some(d => d.kind === 'visual_demo_reference'), false);

  const visWithShot = detectAdjacentSpanDependencies({
    captions: visCaps,
    shotBoundaries: [{ id: 'sb-ok', timelineTimeSeconds: 42.5, score: 26 }]
  });
  const vdr = visWithShot.dependencies.find(d => d.kind === 'visual_demo_reference');
  assert.ok(vdr);
  assert.equal(vdr.dependencyStatus, 'supported');
  assert.deepEqual(vdr.evidenceRefs, ['v1', 'v2', 'sb-ok']);
});

test('Stage 5.2: missing text/IDs, unmapped spans, canonical EDL mapping, determinism, and dedup behave safely', () => {
  const project = makeProject({ id: 's52-map', duration: 30, sourceIn: 5, sourceOut: 30 });

  const noisyInput = [
    // Trimmed-out span (src 1-3 is outside sourceIn=5)
    { id: 'c-out', sourceId: 'm1', streamId: 'a1', text: 'Why is this trimmed?', sourceStartSeconds: 1.0, sourceEndSeconds: 3.0 },
    // Missing text
    { id: 'c-empty', sourceId: 'm1', streamId: 'a1', text: '   ', sourceStartSeconds: 6.0, sourceEndSeconds: 7.0 },
    // Unmapped (no sourceId/streamId/timeline)
    { id: 'c-unmapped', text: 'Missing coordinates entirely.' },
    // Missing explicit IDs on two distinct valid spans
    { sourceId: 'm1', streamId: 'a1', text: 'Why do we check the output because', sourceStartSeconds: 10.0, sourceEndSeconds: 12.0 },
    { sourceId: 'm1', streamId: 'a1', text: 'errors must block delivery.', sourceStartSeconds: 12.4, sourceEndSeconds: 14.5 },
    // Duplicate of first span (same timing/text) to verify deduplication
    { sourceId: 'm1', streamId: 'a1', text: 'Why do we check the output because', sourceStartSeconds: 10.0, sourceEndSeconds: 12.0 }
  ];

  const fwd = detectAdjacentSpanDependencies({ captions: noisyInput, project });
  const rev = detectAdjacentSpanDependencies({ captions: [...noisyInput].reverse(), project });

  // Deterministic regardless of raw array order
  assert.deepEqual(fwd.dependencies, rev.dependencies);
  assert.ok(fwd.uncertainty.some(u => /missing text/i.test(u)));
  assert.ok(fwd.uncertainty.some(u => /without valid timeline mapping/i.test(u)));
  assert.ok(fwd.uncertainty.some(u => /lacked explicit span IDs/i.test(u)));

  // Canonical EDL mapping shifts src 10..14.5 -> tl 5..9.5 (sourceIn=5)
  const cont = fwd.dependencies.find(d => d.kind === 'sentence_continuation');
  assert.ok(cont);
  assert.equal(cont.sourceTimelineStartSeconds, 5.0);
  assert.equal(cont.dependentTimelineEndSeconds, 9.5);
  assert.equal(cont.dependencyStatus, 'supported');
  assert.ok(cont.uncertainty.some(u => /lacked explicit IDs/i.test(u)));

  // Two distinct ID-less captions with deictic cues must NOT collapse into one hit
  const idlessDeps = detectContextDependencies({
    startTime: 6.0,
    endTime: 10.0,
    captions: [
      { text: 'Click this button first.', timelineStartSeconds: 5.0, timelineEndSeconds: 7.0 },
      { text: 'Then check that option.', timelineStartSeconds: 7.5, timelineEndSeconds: 9.5 }
    ]
  });
  const deicticHits = idlessDeps.filter(d => d.kind === 'deictic_reference');
  assert.equal(deicticHits.length, 2);
  assert.equal(deicticHits[0].dependencyStatus, 'possible');
  assert.equal(deicticHits[1].dependencyStatus, 'possible');
});

test('Stage 5.2: adjacent context dependency protects trim interval in recommendation engine without mutating approved EDL', async () => {
  const project = makeProject({ id: 's52-protect', duration: 30, sourceIn: 0, sourceOut: 30 });
  const edlBefore = JSON.stringify(project.edl);

  const understanding = makeUnderstanding('s52-protect', {
    audioEvents: [
      { id: 'sp-1', sourceId: 'm1', streamId: 'a1', eventType: 'speech', sourceStartSeconds: 0, sourceEndSeconds: 4, durationSeconds: 4, method: 'ffmpeg-silencedetect-complement' },
      { id: 'p-linked', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 4, sourceEndSeconds: 5.8, durationSeconds: 1.8, method: 'ffmpeg-silencedetect' },
      { id: 'sp-2', sourceId: 'm1', streamId: 'a1', eventType: 'speech', sourceStartSeconds: 5.8, sourceEndSeconds: 9, durationSeconds: 3.2, method: 'ffmpeg-silencedetect-complement' },
      { id: 'p-plain', sourceId: 'm1', streamId: 'a1', eventType: 'pause', sourceStartSeconds: 18, sourceEndSeconds: 19.8, durationSeconds: 1.8, method: 'ffmpeg-silencedetect' }
    ],
    captions: [
      { id: 'c-prev', sourceId: 'm1', streamId: 'a1', text: 'Configure the audio bus.', sourceStartSeconds: 0, sourceEndSeconds: 3.8, timelineStartSeconds: 0, timelineEndSeconds: 3.8 },
      { id: 'c-next', sourceId: 'm1', streamId: 'a1', text: 'To recap, both buses stay synced.', sourceStartSeconds: 5.8, sourceEndSeconds: 8.8, timelineStartSeconds: 5.8, timelineEndSeconds: 8.8 },
      { id: 'c-far', sourceId: 'm1', streamId: 'a1', text: 'Everything is complete.', sourceStartSeconds: 14, sourceEndSeconds: 17.5, timelineStartSeconds: 14, timelineEndSeconds: 17.5 }
    ]
  });

  const doc = await runRecommendationEngine({ project, understanding, persist: false });
  const linkedRec = doc.recommendations.find(r => r.evidence.some(e => e.refId === 'p-linked'));
  const plainRec = doc.recommendations.find(r => r.evidence.some(e => e.refId === 'p-plain'));
  assert.ok(linkedRec && plainRec);

  const bridge = linkedRec.contextDependencies.find(d => d.kind === 'recap_bridge');
  assert.ok(bridge, 'recap_bridge dependency should protect the adjacent pause');
  assert.equal(bridge.dependencyStatus, 'supported');
  assert.deepEqual(bridge.evidenceRefs, ['c-prev', 'c-next']);
  assert.equal(linkedRec.findingKind, 'requires_review');
  assert.equal(linkedRec.autoApply, false);
  assert.equal(plainRec.contextDependencies.length, 0);
  assert.ok(plainRec.ranking.priorityIndex > linkedRec.ranking.priorityIndex);
  assert.equal(JSON.stringify(project.edl), edlBefore, 'approved EDL must remain strictly immutable');
});
