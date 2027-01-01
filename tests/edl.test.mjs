import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDL_SCHEMA_VERSION,
  applyEdlApproval,
  invalidateEdlIfChanged,
  planProjectEdl,
  validateEdl
} from '../server/edl.mjs';

function makeBuildTestProject() {
  return {
    id: 'build-test-edl',
    name: 'Build Test 3 files',
    agentState: {
      instruction: '',
      answers: {
        'q-delivery-goal': 'YouTube long-form / tutorial (16:9)',
        'q-visual-priority': 'Screen primary with Presenter PiP'
      },
      approvals: { 'approve-inventory': 'approved' }
    },
    media: [
      {
        id: 'screen',
        name: 'bandicam_screen.mp4',
        durationSeconds: 1061.014,
        streams: [
          { id: 'screen:0', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', sourceLabel: 'Bandicam Screen Video', width: 1360, height: 768, durationSeconds: 1061.0 },
          { id: 'screen:1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'primary', sourceLabel: 'Focusrite', sampleRate: 48000, channels: 1, durationSeconds: 1061.014 }
        ]
      },
      {
        id: 'nokia',
        name: 'Nokia_Face_Audio.mp4',
        durationSeconds: 899.996,
        streams: [
          { id: 'nokia:0', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'primary', sourceLabel: 'Nokia Camera', width: 1920, height: 1080, durationSeconds: 899.996 },
          { id: 'nokia:1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', sourceLabel: 'Nokia Audio', sampleRate: 48000, channels: 2, durationSeconds: 899.933 }
        ]
      },
      {
        id: 'webcam',
        name: 'bandicam_webcam.mp4',
        durationSeconds: 1060.4,
        streams: [
          { id: 'webcam:0', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'secondary', sourceLabel: 'Bandicam Webcam', width: 1280, height: 960, durationSeconds: 1060.4 }
        ]
      }
    ],
    sync: {
      version: 1,
      status: 'needs_review',
      referenceStreamId: 'screen:1',
      referenceSourceName: 'bandicam_screen.mp4',
      referenceStreamIndex: 1,
      referenceMode: 'primary-audio',
      lastRunAt: '2026-12-31T16:36:40.000Z',
      stale: false,
      results: {
        'screen:1': { streamId: 'screen:1', offsetSeconds: 0, status: 'reference', confidence: 1, method: 'reference', manual: false },
        'screen:0': { streamId: 'screen:0', offsetSeconds: 0, status: 'synchronized', confidence: 1, method: 'same-source', manual: false },
        'nokia:1': { streamId: 'nokia:1', offsetSeconds: 47.402, status: 'synchronized', confidence: 0.99, method: 'audio-waveform', manual: false },
        'nokia:0': { streamId: 'nokia:0', offsetSeconds: 47.402, status: 'synchronized', confidence: 0.99, method: 'same-source', manual: false },
        'webcam:0': { streamId: 'webcam:0', offsetSeconds: 1.0, status: 'needs_review', confidence: 0.52, method: 'metadata-timestamp', manual: false }
      }
    }
  };
}

test('generates a valid versioned EDL for Build Test with continuous Focusrite audio and uncertain webcam warning', async () => {
  const project = makeBuildTestProject();
  const edl = await planProjectEdl(project);

  assert.equal(edl.schemaVersion, EDL_SCHEMA_VERSION);
  assert.equal(edl.version, 1);
  assert.equal(edl.planner.kind, 'deterministic');
  assert.equal(edl.validation.valid, true, `validation errors: ${edl.validation.errors.join(', ')}`);
  assert.equal(edl.output.width, 1920);
  assert.equal(edl.output.height, 1080);
  assert.equal(edl.output.aspectRatio, '16:9');
  assert.equal(edl.strategy.presenterMode, 'pip');
  assert.equal(edl.approval.status, 'pending'); // never auto-approved

  // Source & Secondary retention checks
  assert.equal(edl.sources.screen.streamId, 'screen:0');
  assert.equal(edl.sources.presenterPrimary.streamId, 'nokia:0');
  assert.equal(edl.sources.audioPrimary.streamId, 'screen:1');
  assert.equal(edl.audioPlan.continuous, true);
  assert.equal(edl.audioPlan.backupSources.length, 1);
  assert.equal(edl.audioPlan.backupSources[0].streamId, 'nokia:1');
  assert.equal(edl.audioPlan.backupSources[0].handling, 'muted-standby');

  // Synchronization offsets preserved verbatim
  assert.equal(edl.sources.presenterPrimary.offsetSeconds, 47.402);
  assert.equal(edl.sources.presenterSecondary[0].offsetSeconds, 1.0);
  assert.equal(edl.sources.presenterSecondary[0].syncStatus, 'needs_review');

  // Webcam Needs Review surfaced honestly in warnings & unresolved decisions
  assert.ok(edl.warnings.some(w => w.streamId === 'webcam:0' && /Needs Review/i.test(w.message)));
  assert.ok(edl.unresolvedDecisions.some(u => u.streamId === 'webcam:0'));

  // Timeline ordering & segments cover 0 -> 1061.014s cleanly
  assert.equal(edl.segments[0].timelineIn, 0);
  assert.ok(edl.segments.length >= 4);
  for (let i = 1; i < edl.segments.length; i++) {
    assert.ok(edl.segments[i].timelineIn >= edl.segments[i - 1].timelineOut - 0.001);
  }
  const mainSeg = edl.segments.find(s => s.presenter?.streamId === 'nokia:0');
  assert.ok(mainSeg, 'expected main segment with Nokia Presenter PiP');
  assert.equal(mainSeg.presenter.visible, true);
  assert.equal(mainSeg.presenter.sourceIn, 0);
  assert.equal(mainSeg.timelineIn, 47.402);
  assert.equal(mainSeg.audio.streamId, 'screen:1');

  // Gap fallback segments use webcam and explicitly warn about uncertain sync
  const gapSeg = edl.segments.find(s => s.presenter?.streamId === 'webcam:0');
  assert.ok(gapSeg, 'expected gap fallback segment using webcam');
  assert.ok(gapSeg.warnings.some(w => /uncertain sync/i.test(w)));
});

test('explicit instruction overrides output format, layout, and PiP corner', async () => {
  const project = makeBuildTestProject();
  const edl = await planProjectEdl(project, {
    instruction: 'Make a 9:16 vertical short, hide pip during gaps, place presenter top-left, 60fps'
  });

  assert.equal(edl.output.aspectRatio, '9:16');
  assert.equal(edl.output.width, 1080);
  assert.equal(edl.output.height, 1920);
  assert.equal(edl.output.frameRate, 60);
  assert.equal(edl.strategy.pipPosition, 'top-left');
  assert.equal(edl.strategy.gapFallback, 'hold-screen-only');
  assert.equal(edl.strategy.provenance.outputSettings, 'instruction');
});

test('handles missing or disabled sources without inventing ranges', async () => {
  const project = makeBuildTestProject();
  project.media[1].streams[0].enabled = false; // disable Nokia camera
  project.sync.results['webcam:0'] = {
    streamId: 'webcam:0',
    offsetSeconds: null,
    status: 'not_synchronized',
    confidence: 0,
    method: 'none',
    manual: false
  };

  const edl = await planProjectEdl(project);
  assert.equal(edl.validation.valid, true);
  assert.ok(edl.warnings.some(w => w.severity === 'error' && w.streamId === 'webcam:0'));
  assert.ok(edl.unresolvedDecisions.some(u => u.streamId === 'webcam:0'));
  // Unsynchronized webcam must NOT appear as a placed presenter segment
  assert.equal(edl.segments.some(s => s.presenter?.streamId === 'webcam:0'), false);
});

test('validateEdl catches invalid timeline ranges and overlapping segments', () => {
  const result = validateEdl({
    schemaVersion: EDL_SCHEMA_VERSION,
    planId: 'p1',
    projectId: 'proj',
    output: { width: 1920, height: 1080 },
    totalDurationSeconds: 10,
    segments: [
      { id: 's1', timelineIn: 0, timelineOut: 6, video: { sourceIn: 5, sourceOut: 2 }, audio: { muted: true } },
      { id: 's2', timelineIn: 4, timelineOut: 3, audio: { muted: false, sourceIn: 0, sourceOut: 1 } }
    ]
  });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(e => /invalid video source range/.test(e)));
  assert.ok(result.errors.some(e => /timelineOut/.test(e)));
  assert.ok(result.errors.some(e => /overlaps previous segment/.test(e)));
});

test('regeneration versions increment, approvals bind to exact hash, and changes invalidate approval', async () => {
  const project = makeBuildTestProject();
  const edlV1 = await planProjectEdl(project);
  project.edl = edlV1;

  // Reject mismatched hash
  assert.throws(
    () => applyEdlApproval(project.edl, { decision: 'approved', version: 1, edlHash: 'wronghash' }),
    /changed/i
  );

  // Approve exact v1
  applyEdlApproval(project.edl, { decision: 'approved', version: edlV1.version, edlHash: edlV1.edlHash, note: 'Looks good' });
  assert.equal(project.edl.approval.status, 'approved');
  assert.equal(project.edl.approval.version, 1);

  // Editing an override generates v2 and invalidates v1 approval
  const edlV2 = await planProjectEdl(project, { overrides: { pipPosition: 'top-right' } });
  project.edl = edlV2;
  assert.equal(edlV2.version, 2);
  assert.notEqual(edlV2.edlHash, edlV1.edlHash);
  assert.equal(edlV2.approval.status, 'invalidated');
  assert.equal(edlV2.approval.previousApproval.version, 1);
  assert.equal(edlV2.history.length, 2);

  // Approve v2, then change project sync offset -> automatic invalidation
  applyEdlApproval(project.edl, { decision: 'approved', version: edlV2.version, edlHash: edlV2.edlHash });
  assert.equal(project.edl.approval.status, 'approved');

  project.sync.results['webcam:0'].offsetSeconds = 2.5;
  const changed = invalidateEdlIfChanged(project, 'Manual sync offset changed.');
  assert.equal(changed, true);
  assert.equal(project.edl.stale, true);
  assert.equal(project.edl.approval.status, 'invalidated');

  // Cannot approve while stale
  assert.throws(
    () => applyEdlApproval(project.edl, { decision: 'approved', version: edlV2.version, edlHash: edlV2.edlHash }),
    /stale/i
  );
});

test('EDL persistence is isolated per project', async () => {
  const projA = makeBuildTestProject();
  const projB = { id: 'other-proj', name: 'Other', media: [], sync: { results: {} } };

  projA.edl = await planProjectEdl(projA);
  const reloadedA = JSON.parse(JSON.stringify(projA));
  assert.equal(reloadedA.edl.projectId, 'build-test-edl');
  assert.equal(projB.edl, undefined);

  projB.edl = await planProjectEdl(projB);
  assert.equal(projB.edl.projectId, 'other-proj');
  assert.equal(projB.edl.segments.length, 0);
  assert.notEqual(reloadedA.edl.planId, projB.edl.planId);
});

test('provider-independent interface accepts custom future LLM adapter', async () => {
  const project = makeBuildTestProject();
  const mockProvider = {
    id: 'mock-llm',
    kind: 'model',
    label: 'Mock Model Adapter',
    generate: async (p, opts) => {
      const base = await (await import('../server/edl.mjs')).buildDeterministicEdl(p, opts);
      base.instruction = 'custom-provider-test';
      return base;
    }
  };
  const edl = await planProjectEdl(project, {}, mockProvider);
  assert.equal(edl.planner.providerId, 'mock-llm');
  assert.equal(edl.planner.kind, 'model');
  assert.equal(edl.instruction, 'custom-provider-test');
});

test('manual offsets stay distinguished from verified sync and derive overall needs_review status', async () => {
  const project = makeBuildTestProject();
  // Match exact Prod Ready Trial saved sync state: manual offsets marked synchronized with conf=1
  project.sync.results['nokia:1'] = { streamId: 'nokia:1', offsetSeconds: 47.402, status: 'synchronized', confidence: 1, method: 'manual', manual: true };
  project.sync.results['nokia:0'] = { streamId: 'nokia:0', offsetSeconds: 47.402, status: 'synchronized', confidence: 1, method: 'manual', manual: true };
  project.sync.results['webcam:0'] = { streamId: 'webcam:0', offsetSeconds: 1.0, status: 'synchronized', confidence: 1, method: 'manual', manual: true };
  project.sync.status = 'complete'; // even if saved top-level status claimed complete

  const edl = await planProjectEdl(project);
  assert.equal(edl.synchronization.syncStatus, 'needs_review');
  assert.equal(edl.synchronization.hasManualOffsets, true);
  assert.equal(edl.synchronization.hasUnverifiedStreams, true);
  assert.match(edl.synchronization.syncStatusReason, /3 stream\(s\) use manually entered offsets/);

  const nokiaStream = edl.synchronization.streams.find(s => s.streamId === 'nokia:0');
  assert.equal(nokiaStream.verificationState, 'manual_unverified');
  assert.equal(nokiaStream.verifiedConfidence, null);

  assert.equal(edl.warnings.filter(w => w.id.startsWith('warn-manual-')).length, 3);
  assert.equal(edl.unresolvedDecisions.filter(u => u.id.startsWith('unres-manual-')).length, 3);

  // Neutral segment labeling (no "Intro")
  assert.equal(edl.segmentationBasis, 'source-availability');
  assert.equal(edl.segments[0].label, 'Opening — Presenter unavailable (Screen only)');
  assert.doesNotMatch(edl.segments[0].label, /\bIntro\b/i);
});

test('sourceOut never exceeds actual stream duration and validateEdl enforces independent audio/video bounds', async () => {
  const project = makeBuildTestProject();
  project.media[0].streams[0].durationSeconds = 1060.999967;
  project.media[0].streams[1].durationSeconds = 1061.014;

  const edl = await planProjectEdl(project);
  assert.equal(edl.validation.valid, true, edl.validation.errors.join('; '));

  const lastSeg = edl.segments[edl.segments.length - 1];
  assert.ok(lastSeg.video.sourceOut <= 1060.999967, `video sourceOut ${lastSeg.video.sourceOut} exceeded 1060.999967`);
  assert.equal(lastSeg.video.sourceOut, 1060.999);
  assert.ok(lastSeg.audio.sourceOut <= 1061.014, `audio sourceOut ${lastSeg.audio.sourceOut} exceeded 1061.014`);
  assert.equal(lastSeg.audio.sourceOut, 1061.014);

  // Tamper with sourceOut past duration and verify validateEdl catches it
  const badEdl = structuredClone(edl);
  badEdl.segments[badEdl.segments.length - 1].video.sourceOut = 1061.0;
  const checkVideo = validateEdl(badEdl);
  assert.equal(checkVideo.valid, false);
  assert.ok(checkVideo.errors.some(e => /video sourceOut.*exceeds actual duration/.test(e)));

  const badAudioEdl = structuredClone(edl);
  badAudioEdl.segments[badAudioEdl.segments.length - 1].audio.sourceOut = 1061.5;
  const checkAudio = validateEdl(badAudioEdl);
  assert.equal(checkAudio.valid, false);
  assert.ok(checkAudio.errors.some(e => /audio sourceOut.*exceeds actual duration/.test(e)));
});

test('EDL distinguishes reference, verified_auto, inherited_same_source, and unverified anchor provenance', async () => {
  const project = makeBuildTestProject();
  // Remove webcam so only screen (ref + same-source video) and Nokia (verified audio + inherited video) exist
  project.media = project.media.filter(m => m.id !== 'webcam');
  delete project.sync.results['webcam:0'];
  project.sync.results['screen:0'] = {
    streamId: 'screen:0',
    offsetSeconds: 0,
    status: 'synchronized',
    confidence: 1,
    method: 'same-source',
    manual: false,
    evidence: { anchorStreamId: 'screen:1', anchorMethod: 'reference', startTimeDeltaSeconds: 0, anchorVerified: true }
  };
  project.sync.results['nokia:1'] = {
    streamId: 'nokia:1',
    offsetSeconds: 47.402,
    status: 'synchronized',
    confidence: 0.99,
    method: 'audio-waveform',
    manual: false,
    evidence: {
      coarseOffsetSeconds: 47.4,
      fineOffsetSeconds: 47.402,
      drift: { status: 'negligible', driftMs: -2.1, driftPpm: -2.8, maxResidualMs: 0.2, reliableWindowCount: 6, windowCount: 6, confidence: 0.98 }
    }
  };
  project.sync.results['nokia:0'] = {
    streamId: 'nokia:0',
    offsetSeconds: 47.402,
    status: 'synchronized',
    confidence: 0.99,
    method: 'same-source',
    manual: false,
    evidence: { anchorStreamId: 'nokia:1', anchorMethod: 'audio-waveform', startTimeDeltaSeconds: 0.04, anchorVerified: true }
  };

  const edl = await planProjectEdl(project);
  const byId = Object.fromEntries(edl.synchronization.streams.map(s => [s.streamId, s]));

  assert.equal(byId['screen:1'].verificationState, 'reference');
  assert.equal(byId['nokia:1'].verificationState, 'verified_auto');
  assert.equal(byId['nokia:1'].drift.status, 'negligible');
  assert.equal(byId['nokia:0'].verificationState, 'inherited_same_source');
  assert.deepEqual(byId['nokia:0'].inheritedFrom, {
    anchorStreamId: 'nokia:1',
    anchorMethod: 'audio-waveform',
    startTimeDeltaSeconds: 0.04,
    anchorVerified: true
  });
  assert.equal(byId['screen:0'].verificationState, 'inherited_same_source');
  assert.equal(edl.synchronization.hasInheritedStreams, true);
  assert.equal(edl.synchronization.hasUnverifiedStreams, false);
  assert.equal(edl.synchronization.syncStatus, 'verified');
  assert.match(edl.synchronization.syncStatusReason, /inherited from verified same-source anchors; not independently verified visually/i);

  // Segment-level presenter metadata also carries provenance
  const mainSeg = edl.segments.find(s => s.presenter?.streamId === 'nokia:0');
  assert.equal(mainSeg.presenter.verificationState, 'inherited_same_source');
  assert.equal(mainSeg.presenter.inheritedFrom.anchorStreamId, 'nokia:1');

  // When an inherited stream points to an unverified manual anchor, EDL marks needs_review and warns
  project.sync.results['nokia:1'].manual = true;
  project.sync.results['nokia:1'].method = 'manual';
  project.sync.results['nokia:0'].evidence.anchorVerified = false;
  project.sync.results['nokia:0'].evidence.anchorMethod = 'manual';
  const edlUnverified = await planProjectEdl(project);
  const unvById = Object.fromEntries(edlUnverified.synchronization.streams.map(s => [s.streamId, s]));
  assert.equal(unvById['nokia:0'].verificationState, 'inherited_same_source');
  assert.equal(unvById['nokia:0'].inheritedFrom.anchorVerified, false);
  assert.equal(unvById['nokia:0'].verifiedConfidence, null);
  assert.equal(edlUnverified.synchronization.syncStatus, 'needs_review');
  assert.ok(edlUnverified.warnings.some(w => w.id === 'warn-inherited-unverified-nokia:0'));
});

test('hold-screen-only removes secondary webcam PiP, preserves sync warnings/boundaries, and deduplicates history', async () => {
  const project = makeBuildTestProject();
  const v1 = await planProjectEdl(project);
  project.edl = v1;

  const v2 = await planProjectEdl(project, {
    changeType: 'composition-override',
    overrides: { gapFallback: 'hold-screen-only' }
  });
  assert.equal(v2.version, 2);
  assert.notEqual(v2.edlHash, v1.edlHash);
  assert.equal(v2.validation.valid, true, v2.validation.errors.join('; '));
  assert.equal(v2.totalDurationSeconds, v1.totalDurationSeconds);
  assert.deepEqual(
    v2.segments.map(s => [s.timelineIn, s.timelineOut]),
    v1.segments.map(s => [s.timelineIn, s.timelineOut])
  );
  // No webcam PiP anywhere
  assert.equal(v2.segments.some(s => s.presenter?.streamId === 'webcam:0'), false);
  // Screen Primary full-frame in every segment
  assert.ok(v2.segments.every(s => s.video?.streamId === 'screen:0'));
  // Gap segments have no presenter overlay and clear neutral wording
  assert.equal(v2.segments[1].layout, 'screen-full');
  assert.equal(v2.segments[1].presenter, null);
  assert.equal(v2.segments[1].label, 'Presenter unavailable — Screen Primary remains full-frame');
  // Nokia primary presenter PiP remains intact
  assert.equal(v2.segments[2].layout, 'screen-with-pip');
  assert.equal(v2.segments[2].presenter?.streamId, 'nokia:0');
  // Strategy summary accurately states secondary is retained but not used
  assert.match(v2.strategy.summary, /retained in project; not used in this composition/i);
  // Webcam sync warning & unresolved decision remain intact
  assert.ok(v2.warnings.some(w => w.streamId === 'webcam:0' && /Needs Review/i.test(w.message)));
  assert.equal(v2.synchronization.syncStatus, 'needs_review');
  // Regenerating with identical content does NOT add duplicate history hash entry
  project.edl = v2;
  const v3 = await planProjectEdl(project, { overrides: { gapFallback: 'hold-screen-only' } });
  assert.equal(v3.edlHash, v2.edlHash);
  assert.equal(v3.history.length, v2.history.length);
  assert.equal(v3.history[0].edlHash, v2.edlHash);
  assert.equal(v3.history[1].edlHash, v1.edlHash);
});

test('pipShape override and circular instruction hint configure circular Presenter PiP without altering default behavior', async () => {
  const project = makeBuildTestProject();
  const defEdl = await planProjectEdl(project);
  const defPip = defEdl.segments.find(s => s.presenter?.visible);
  assert.equal(defPip.presenter.placement.shape, undefined);
  assert.equal(defPip.presenter.placement.borderRadiusPx, 12);

  const circleEdl = await planProjectEdl(project, { overrides: { pipShape: 'circle' } });
  const circlePip = circleEdl.segments.find(s => s.presenter?.visible);
  assert.equal(circlePip.presenter.placement.shape, 'circle');
  assert.equal(circlePip.presenter.placement.borderRadiusPx, 999);

  const hintedEdl = await planProjectEdl(project, { instruction: 'Use circular presenter PiP bottom-right' });
  const hintedPip = hintedEdl.segments.find(s => s.presenter?.visible);
  assert.equal(hintedPip.presenter.placement.shape, 'circle');
});
