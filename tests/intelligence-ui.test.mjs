import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAppliedHistoryRows,
  buildEditingIntelligenceSummary,
  buildIntelSourceRows,
  computeIntelligenceOverview,
  filterRecommendations,
  filterTranscriptSegments,
  findMatchingEdlSegments,
  findProposalsForRecommendation,
  fmtTimecode,
  formatIntelComponentStatus,
  formatIntelJobStatus,
  formatProposalStatusBadge,
  formatSyncProvenanceLabel,
  getProposalSafetyState
} from '../app/src/intelligencePresentation.ts';

test('computeIntelligenceOverview reports real counts and handles missing intelligence safely', () => {
  const empty = computeIntelligenceOverview({ id: 'p1', name: 'Empty', media: [] }, null, [], []);
  assert.equal(empty.projectName, 'Empty');
  assert.equal(empty.overallStatus, 'unavailable');
  assert.equal(empty.transcriptAvailable, false);
  assert.equal(empty.audioAvailable, false);
  assert.equal(empty.visualAvailable, false);
  assert.equal(empty.totalRecommendations, 0);

  const overview = computeIntelligenceOverview(
    { id: 'p1', name: 'Demo', media: [] },
    {
      schemaVersion: '1.0.0',
      projectId: 'p1',
      status: 'complete',
      audioSource: { mediaId: 'm1', mediaName: 'mic.wav', streamId: 'a1', streamIndex: 0, sourceLabel: 'Focusrite', durationSeconds: 60, sampleRate: 48000, channels: 1, channelLayout: 'mono', selectionReason: 'primary-audio' },
      transcription: { status: 'ok', error: null, wordTimestampsSupported: false, timestampPrecision: 'ms', segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'a1', text: 'Hello', sourceStartSeconds: 0, sourceEndSeconds: 2, durationSeconds: 2, timelineStartSeconds: 0, timelineEndSeconds: 2 }] },
      silence: { status: 'ok', error: null, noiseThresholdDb: -35, minDurationSeconds: 0.35, pauses: [{ id: 'p-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 2, sourceEndSeconds: 4, durationSeconds: 2, timelineStartSeconds: 2, timelineEndSeconds: 4 }], speechIntervals: [] },
      visualAnalysis: { status: 'complete', sources: [{ mediaId: 'm1', mediaName: 'scr.mp4', streamId: 'v1', streamIndex: 0, sourceLabel: null, selectionReason: 'primary-screen' }], events: [{ id: 'v-1', sourceId: 'm1', streamId: 'v1', streamIndex: 0, type: 'scene_change', sourceStartSeconds: 5, sourceEndSeconds: 5, durationSeconds: 0, timelineStartSeconds: 5, timelineEndSeconds: 5, detectionMethod: 'ffmpeg-scdet', score: 20 }], keyframes: [] }
    },
    [
      { id: 'r1', status: 'pending' },
      { id: 'r2', status: 'pending' }
    ],
    [
      { status: 'approved', approvedRecommendationIds: ['r1'] },
      { status: 'applied', approvedRecommendationIds: ['r2'] }
    ]
  );

  assert.equal(overview.transcriptAvailable, true);
  assert.equal(overview.audioAvailable, true);
  assert.equal(overview.visualAvailable, true);
  assert.equal(overview.transcriptCount, 1);
  assert.equal(overview.pauseCount, 1);
  assert.equal(overview.sceneCount, 1);
  assert.equal(overview.totalRecommendations, 2);
  assert.equal(overview.awaitingReviewCount, 2);
  assert.equal(overview.approvedRecommendationCount, 1);
  assert.equal(overview.appliedRecommendationCount, 1);
});

test('filterTranscriptSegments searches case-insensitively while preserving timestamps', () => {
  const segs = [
    { id: '1', sourceId: 'm', streamId: 'a', text: 'Install for user', sourceStartSeconds: 10.14, sourceEndSeconds: 13.82, durationSeconds: 3.68, timelineStartSeconds: 10.14, timelineEndSeconds: 13.82 },
    { id: '2', sourceId: 'm', streamId: 'a', text: 'Click next to continue', sourceStartSeconds: 14, sourceEndSeconds: 16, durationSeconds: 2, timelineStartSeconds: 14, timelineEndSeconds: 16 }
  ];
  const filtered = filterTranscriptSegments(segs, 'NEXT');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].timelineStartSeconds, 14);
  assert.equal(fmtTimecode(filtered[0].timelineStartSeconds), '00:14.00');
});

test('filterRecommendations filters by category, severity, status, and findingKind', () => {
  const recs = [
    { id: 'r1', category: 'pacing', severity: 'high', status: 'pending', findingKind: 'verified' },
    { id: 'r2', category: 'visual', severity: 'low', status: 'pending', findingKind: 'requires_review' },
    { id: 'r3', category: 'pacing', severity: 'medium', status: 'dismissed', findingKind: 'inferred' }
  ];
  assert.deepEqual(filterRecommendations(recs, { category: 'pacing', severity: 'all', status: 'all', findingKind: 'all' }).map(r => r.id), ['r1', 'r3']);
  assert.deepEqual(filterRecommendations(recs, { category: 'all', severity: 'high', status: 'pending', findingKind: 'verified' }).map(r => r.id), ['r1']);
  assert.deepEqual(filterRecommendations(recs, { category: 'visual', severity: 'all', status: 'all', findingKind: 'requires_review' }).map(r => r.id), ['r2']);
});

test('getProposalSafetyState blocks unapproved, rejected, applied, hash-stale, version-stale, and legacy missing-version proposals', () => {
  const base = { baseEdl: { version: 24, edlHash: 'abc123', approvalStatus: 'approved' } };

  const pending = getProposalSafetyState({ ...base, status: 'pending_approval' }, 'abc123', 24);
  assert.equal(pending.canApprove, true);
  assert.equal(pending.canApply, false);
  assert.equal(pending.isStale, false);

  const hashStale = getProposalSafetyState({ ...base, status: 'approved' }, 'different-hash', 24);
  assert.equal(hashStale.isStale, true);
  assert.equal(hashStale.canApply, false);
  assert.equal(hashStale.canApprove, false);
  assert.equal(hashStale.canReject, true);

  // Same content hash, different EDL version (e.g., review-only apply bumped v24 -> v25) -> STALE
  const versionStale = getProposalSafetyState({ ...base, status: 'approved' }, 'abc123', 25);
  assert.equal(versionStale.isStale, true);
  assert.equal(versionStale.canApply, false);
  assert.equal(versionStale.canApprove, false);
  assert.equal(versionStale.canReject, true);
  assert.match(versionStale.reason, /v24/);
  assert.match(versionStale.reason, /v25/);

  // Legacy proposal missing baseEdl.version -> conservatively STALE
  const legacyMissingVersion = getProposalSafetyState(
    { baseEdl: { version: undefined, edlHash: 'abc123', approvalStatus: 'approved' }, status: 'pending_approval' },
    'abc123',
    24
  );
  assert.equal(legacyMissingVersion.isStale, true);
  assert.equal(legacyMissingVersion.canApprove, false);
  assert.equal(legacyMissingVersion.canApply, false);
  assert.equal(legacyMissingVersion.canReject, true);
  assert.match(legacyMissingVersion.reason, /Legacy proposal/i);

  const approved = getProposalSafetyState({ ...base, status: 'approved' }, 'abc123', 24);
  assert.equal(approved.canApply, true);
  assert.equal(approved.isStale, false);

  const rejected = getProposalSafetyState({ ...base, status: 'rejected' }, 'abc123', 24);
  assert.equal(rejected.canApply, false);
  assert.equal(rejected.canApprove, false);

  const applied = getProposalSafetyState({ ...base, status: 'applied' }, 'new-hash', 25);
  assert.equal(applied.canApply, false);
  assert.equal(applied.isStale, false);
});

test('buildAppliedHistoryRows extracts lineage from EDL history accurately', () => {
  const rows = buildAppliedHistoryRows({
    history: [
      { planId: 'p2', version: 25, edlHash: 'h25', createdAt: '2027-01-01T10:00:00Z', changeType: 'proposal-applied', proposalId: 'prop-9', approvalStatus: 'pending' },
      { planId: 'p1', version: 24, edlHash: 'h24', createdAt: '2027-01-01T09:00:00Z', approvalStatus: 'approved' }
    ]
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].version, 25);
  assert.equal(rows[0].previousVersion, 24);
  assert.equal(rows[0].proposalId, 'prop-9');
});

test('formatIntelJobStatus reports truthful progress, indeterminate labels, partial warnings, and never 100% on failure/cancel', () => {
  const idle = formatIntelJobStatus(null);
  assert.equal(idle.state, 'idle');
  assert.equal(idle.progressMode, 'none');
  assert.equal(idle.percent, null);
  assert.equal(idle.canCancel, false);
  assert.equal(idle.canRetry, false);

  const preparing = formatIntelJobStatus({
    id: 'j1', kind: 'audio', projectId: 'p1', status: 'running', phase: 'preparing',
    progressMode: 'indeterminate', percent: null, currentTimeSeconds: 0, totalDurationSeconds: null,
    sourceName: null, error: null, intelligenceStatus: null, startedAt: 't', finishedAt: null
  });
  assert.equal(preparing.state, 'preparing');
  assert.equal(preparing.progressMode, 'indeterminate');
  assert.equal(preparing.percent, null);
  assert.equal(preparing.progressText, 'In progress…');
  assert.equal(preparing.canCancel, true);

  const cancelling = formatIntelJobStatus({
    id: 'j2', kind: 'visual', projectId: 'p1', status: 'running', phase: 'cancelling',
    progressMode: 'indeterminate', percent: null, currentTimeSeconds: 0, totalDurationSeconds: null,
    sourceName: 'screen.mp4', error: null, intelligenceStatus: null, startedAt: 't', finishedAt: null
  });
  assert.equal(cancelling.state, 'cancelling');
  assert.equal(cancelling.progressMode, 'indeterminate');
  assert.equal(cancelling.percent, null);
  assert.equal(cancelling.canCancel, false);
  assert.equal(cancelling.sourceName, 'screen.mp4');

  const determinate = formatIntelJobStatus({
    id: 'j3', kind: 'audio', projectId: 'p1', status: 'running', phase: 'silence',
    progressMode: 'determinate', percent: 42.4, currentTimeSeconds: 25, totalDurationSeconds: 60,
    sourceName: 'mic.wav', error: null, intelligenceStatus: null, startedAt: 't', finishedAt: null
  });
  assert.equal(determinate.state, 'running');
  assert.equal(determinate.progressMode, 'determinate');
  assert.equal(determinate.percent, 42);
  assert.equal(determinate.progressText, '42%');
  assert.equal(determinate.sourceName, 'mic.wav');

  const indeterminate = formatIntelJobStatus({
    id: 'j4', kind: 'visual', projectId: 'p1', status: 'running', phase: 'analyzing',
    progressMode: 'indeterminate', percent: null, currentTimeSeconds: 10, totalDurationSeconds: null,
    sourceName: 'cam.mp4', error: null, intelligenceStatus: null, startedAt: 't', finishedAt: null
  });
  assert.equal(indeterminate.progressMode, 'indeterminate');
  assert.equal(indeterminate.percent, null);
  assert.equal(indeterminate.progressText, 'In progress…');

  // Out-of-range or mismatched progressMode must NOT produce a percentage
  const invalidPct = formatIntelJobStatus({
    id: 'j5', kind: 'audio', projectId: 'p1', status: 'running', phase: 'silence',
    progressMode: 'determinate', percent: 150, currentTimeSeconds: 0, totalDurationSeconds: 10,
    error: null, intelligenceStatus: null, startedAt: 't', finishedAt: null
  });
  assert.equal(invalidPct.progressMode, 'indeterminate');
  assert.equal(invalidPct.percent, null);

  // Partial completion communicates warnings/review and allows retry
  const partial = formatIntelJobStatus({
    id: 'j6', kind: 'audio', projectId: 'p1', status: 'completed', phase: 'complete',
    progressMode: 'determinate', percent: 100, currentTimeSeconds: 10, totalDurationSeconds: 10,
    error: null, warningSummary: 'whisper-transcription failed: model missing',
    intelligenceStatus: 'partial', startedAt: 't', finishedAt: 't2'
  });
  assert.equal(partial.state, 'partial');
  assert.equal(partial.tone, 'warn');
  assert.equal(partial.needsReview, true);
  assert.equal(partial.canRetry, true);
  assert.match(partial.label, /warning|review/i);
  assert.match(partial.warningSummary, /model missing/i);

  // Failed job even if backend ever sent 100 must NEVER show 100%
  const failedWith100 = formatIntelJobStatus({
    id: 'j7', kind: 'audio', projectId: 'p1', status: 'failed', phase: 'failed',
    progressMode: 'determinate', percent: 100, currentTimeSeconds: 0, totalDurationSeconds: 10,
    error: 'ffmpeg crashed', intelligenceStatus: 'failed', startedAt: 't', finishedAt: 't2'
  });
  assert.equal(failedWith100.state, 'failed');
  assert.equal(failedWith100.percent, null);
  assert.ok(!failedWith100.progressText.includes('100'));
  assert.equal(failedWith100.canRetry, true);

  // Failed job may preserve a genuinely observed incomplete percentage
  const failedMidway = formatIntelJobStatus({
    id: 'j8', kind: 'visual', projectId: 'p1', status: 'failed', phase: 'failed',
    progressMode: 'determinate', percent: 37, currentTimeSeconds: 11, totalDurationSeconds: 30,
    error: 'read error', intelligenceStatus: 'failed', startedAt: 't', finishedAt: 't2'
  });
  assert.equal(failedMidway.percent, 37);
  assert.equal(failedMidway.progressText, 'Stopped at 37%');

  // Cancelled job never shows 100%
  const cancelled = formatIntelJobStatus({
    id: 'j9', kind: 'visual', projectId: 'p1', status: 'cancelled', phase: 'cancelled',
    progressMode: 'determinate', percent: 100, currentTimeSeconds: 0, totalDurationSeconds: 10,
    error: 'Cancelled', intelligenceStatus: null, startedAt: 't', finishedAt: 't2'
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.percent, null);
  assert.ok(!cancelled.progressText.includes('100'));
  assert.equal(cancelled.canRetry, true);
});

test('formatIntelComponentStatus handles all outcomes and separates feature state from historical results', () => {
  const mkFeat = (id, enabled = true, available = true, reason = '') => ({
    id, enabled, available, ready: enabled && available, reason
  });

  // Not run
  const notRun = formatIntelComponentStatus(null, mkFeat('silence-detection'));
  assert.equal(notRun.effectiveStatus, 'not_run');
  assert.equal(notRun.resultStatus, 'not_run');
  assert.equal(notRun.hasHistoricalResults, false);

  // Complete
  const okDoc = {
    schemaVersion: '1.0.0', projectId: 'p1', status: 'complete', stale: false,
    silence: { status: 'ok', error: null, noiseThresholdDb: -35, minDurationSeconds: 0.35, pauses: [], speechIntervals: [] },
    transcription: { status: 'ok', error: null, wordTimestampsSupported: false, timestampPrecision: 'ms', segments: [] },
    visualAnalysis: { status: 'complete', stale: false, error: null, sources: [], events: [], keyframes: [] }
  };
  assert.equal(formatIntelComponentStatus(okDoc, mkFeat('silence-detection')).effectiveStatus, 'complete');
  assert.equal(formatIntelComponentStatus(okDoc, mkFeat('whisper-transcription')).effectiveStatus, 'complete');
  assert.equal(formatIntelComponentStatus(okDoc, mkFeat('visual-analysis')).effectiveStatus, 'complete');

  // Stale never appears cleanly complete
  const staleDoc = {
    ...okDoc, stale: true, staleReason: 'Source file replaced.',
    visualAnalysis: { ...okDoc.visualAnalysis, stale: true, staleReason: 'Video changed.' }
  };
  const staleSil = formatIntelComponentStatus(staleDoc, mkFeat('silence-detection'));
  assert.equal(staleSil.effectiveStatus, 'stale');
  assert.equal(staleSil.tone, 'warn');
  assert.equal(staleSil.stale, true);
  assert.equal(staleSil.staleReason, 'Source file replaced.');

  const staleVis = formatIntelComponentStatus(staleDoc, mkFeat('visual-analysis'));
  assert.equal(staleVis.effectiveStatus, 'stale');
  assert.equal(staleVis.tone, 'warn');

  // Disabled while historical results remain preserved (and stale warning stays visible)
  const disabledWithHistory = formatIntelComponentStatus(staleDoc, mkFeat('silence-detection', false, true));
  assert.equal(disabledWithHistory.effectiveStatus, 'disabled');
  assert.equal(disabledWithHistory.resultStatus, 'stale');
  assert.equal(disabledWithHistory.hasHistoricalResults, true);
  assert.match(disabledWithHistory.label, /preserved/i);
  assert.match(disabledWithHistory.note, /stale/i);

  // Unavailable while historical transcript remains preserved
  const unavailWithHistory = formatIntelComponentStatus(
    okDoc,
    mkFeat('whisper-transcription', true, false, 'Missing required dependency: Local Whisper model file.')
  );
  assert.equal(unavailWithHistory.effectiveStatus, 'unavailable');
  assert.equal(unavailWithHistory.resultStatus, 'complete');
  assert.equal(unavailWithHistory.hasHistoricalResults, true);
  assert.match(unavailWithHistory.note, /Whisper model/i);

  // Failed, partial, skipped, pending, no_audio, no_video
  assert.equal(
    formatIntelComponentStatus({ ...okDoc, silence: { ...okDoc.silence, status: 'failed', error: 'bad input' } }, mkFeat('silence-detection')).effectiveStatus,
    'failed'
  );
  assert.equal(
    formatIntelComponentStatus({ ...okDoc, visualAnalysis: { ...okDoc.visualAnalysis, status: 'partial', error: '1 source failed' } }, mkFeat('visual-analysis')).effectiveStatus,
    'partial'
  );
  assert.equal(
    formatIntelComponentStatus({ ...okDoc, transcription: { ...okDoc.transcription, status: 'skipped' } }, mkFeat('whisper-transcription')).effectiveStatus,
    'skipped'
  );
  assert.equal(
    formatIntelComponentStatus({ ...okDoc, transcription: { ...okDoc.transcription, status: 'pending' } }, mkFeat('whisper-transcription')).effectiveStatus,
    'pending'
  );
  assert.equal(
    formatIntelComponentStatus({ schemaVersion: '1.0.0', projectId: 'p1', status: 'no_audio' }, mkFeat('silence-detection')).effectiveStatus,
    'no_audio'
  );
  assert.equal(
    formatIntelComponentStatus({ ...okDoc, visualAnalysis: { ...okDoc.visualAnalysis, status: 'no_video' } }, mkFeat('visual-analysis')).effectiveStatus,
    'no_video'
  );
});

test('formatSyncProvenanceLabel maps all verification states honestly with safe unknown fallback', () => {
  const ref = formatSyncProvenanceLabel('reference');
  assert.equal(ref.label, 'Reference');
  assert.equal(ref.verified, true);

  const auto = formatSyncProvenanceLabel('verified_auto');
  assert.equal(auto.label, 'Waveform verified');
  assert.equal(auto.verified, true);
  assert.match(auto.detail, /waveform/i);

  const inh = formatSyncProvenanceLabel('inherited_same_source');
  assert.equal(inh.label, 'Inherited — verified audio');
  assert.equal(inh.verified, false);
  assert.match(inh.detail, /not independently visually verified/i);

  const man = formatSyncProvenanceLabel('manual_unverified');
  assert.equal(man.label, 'Manual — unverified');
  assert.equal(man.verified, false);
  assert.match(man.detail, /unverified|not independently verified/i);

  const rev = formatSyncProvenanceLabel('needs_review');
  assert.equal(rev.label, 'Needs review');
  assert.equal(rev.verified, false);

  const unal = formatSyncProvenanceLabel('unaligned');
  assert.equal(unal.label, 'Unaligned');
  assert.equal(unal.verified, false);

  for (const unknownVal of [null, undefined, '', 'made_up_state']) {
    const unk = formatSyncProvenanceLabel(unknownVal);
    assert.equal(unk.state, 'unknown');
    assert.equal(unk.verified, false);
    assert.equal(unk.label, 'Unknown provenance');
  }
});

test('buildIntelSourceRows preserves grounded provenance, staleness, and errors without fabricating rows', () => {
  assert.deepEqual(buildIntelSourceRows(null), []);
  assert.deepEqual(buildIntelSourceRows({ schemaVersion: '1.0.0', projectId: 'p1', status: 'no_audio' }), []);

  // Legacy/incomplete visual source without mediaId/streamId is ignored cleanly
  const legacyIncomplete = {
    schemaVersion: '1.0.0',
    projectId: 'p1',
    status: 'partial',
    visualAnalysis: {
      status: 'partial',
      sources: [{ mediaName: 'no-ids.mp4' }],
      events: [],
      keyframes: []
    }
  };
  assert.deepEqual(buildIntelSourceRows(legacyIncomplete), []);

  const doc = {
    schemaVersion: '1.0.0',
    projectId: 'p1',
    status: 'partial',
    stale: true,
    staleReason: 'Audio stream priority changed.',
    audioSource: {
      mediaId: 'm-mic',
      mediaName: 'nokia.mp4',
      streamId: 'a-nokia',
      streamIndex: 1,
      sourceLabel: 'Nokia Mic',
      durationSeconds: 120,
      sampleRate: 48000,
      channels: 1,
      channelLayout: 'mono',
      selectionReason: 'primary-audio'
    },
    syncMapping: {
      aligned: true,
      offsetSeconds: 47.402,
      status: 'synchronized',
      verificationState: 'verified_auto',
      manual: false,
      confidence: 0.96
    },
    silence: { status: 'ok', error: null, noiseThresholdDb: -35, minDurationSeconds: 0.35, pauses: [], speechIntervals: [] },
    transcription: { status: 'failed', error: 'Whisper model missing', wordTimestampsSupported: false, timestampPrecision: 'ms', segments: [] },
    visualAnalysis: {
      status: 'partial',
      stale: false,
      error: 'webcam.mp4 #0 failed',
      sources: [
        {
          mediaId: 'm-nokia',
          mediaName: 'nokia.mp4',
          streamId: 'v-nokia',
          streamIndex: 0,
          sourceLabel: 'Nokia Face',
          selectionReason: 'primary-presenter',
          syncMapping: { verificationState: 'inherited_same_source', offsetSeconds: 47.402 }
        },
        {
          mediaId: 'm-cam',
          mediaName: 'webcam.mp4',
          streamId: 'v-cam',
          streamIndex: 0,
          sourceLabel: null,
          selectionReason: 'enabled-video-fallback',
          syncMapping: { verificationState: 'manual_unverified', offsetSeconds: 1.0 }
        },
        {
          mediaId: 'm-scr',
          mediaName: 'screen.mp4',
          streamId: 'v-scr',
          streamIndex: 0,
          sourceLabel: null,
          selectionReason: 'primary-screen',
          syncMapping: { verificationState: 'needs_review', offsetSeconds: 0.5 }
        },
        {
          mediaId: 'm-extra',
          mediaName: 'extra.mp4',
          streamId: 'v-extra',
          streamIndex: 0,
          sourceLabel: null,
          selectionReason: 'enabled-video-fallback',
          syncMapping: { verificationState: 'unaligned', offsetSeconds: null }
        }
      ],
      events: [],
      keyframes: []
    }
  };

  const rows = buildIntelSourceRows(doc);
  assert.equal(rows.length, 5);

  const audioRow = rows.find(r => r.id === 'audio:a-nokia');
  assert.equal(audioRow.displayLabel, 'Nokia Mic');
  assert.equal(audioRow.selectionReason, 'primary-audio');
  assert.equal(audioRow.provenance.state, 'verified_auto');
  assert.equal(audioRow.provenance.verified, true);
  assert.equal(audioRow.stale, true);
  assert.equal(audioRow.staleReason, 'Audio stream priority changed.');
  assert.match(audioRow.error, /Whisper model missing/);

  const nokiaVis = rows.find(r => r.id === 'visual:v-nokia');
  assert.equal(nokiaVis.provenance.state, 'inherited_same_source');
  assert.equal(nokiaVis.provenance.verified, false);
  assert.match(nokiaVis.provenance.detail, /not independently visually verified/i);
  assert.equal(nokiaVis.offsetSeconds, 47.402);
  assert.equal(nokiaVis.error, 'webcam.mp4 #0 failed');

  const camRow = rows.find(r => r.id === 'visual:v-cam');
  assert.equal(camRow.provenance.state, 'manual_unverified');
  assert.equal(camRow.provenance.verified, false);
  assert.equal(camRow.displayLabel, 'webcam.mp4 #0');

  assert.equal(rows.find(r => r.id === 'visual:v-scr').provenance.state, 'needs_review');
  assert.equal(rows.find(r => r.id === 'visual:v-extra').provenance.state, 'unaligned');
  assert.equal(rows.find(r => r.id === 'visual:v-extra').offsetSeconds, null);
});

test('IntelligenceView wires all Stage 2 helpers, project-switch guards, busyOtherProject, and accessible progress bars', async () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viewSrc = await fs.readFile(path.join(rootDir, 'app', 'src', 'components', 'IntelligenceView.tsx'), 'utf8');

  // Reuses all 4 Stage 2 pure helpers directly
  for (const helper of [
    'formatIntelJobStatus',
    'formatIntelComponentStatus',
    'formatSyncProvenanceLabel',
    'buildIntelSourceRows'
  ]) {
    assert.ok(viewSrc.includes(helper), `IntelligenceView must reuse ${helper}`);
  }

  // Project-switch stale response protection & busyOtherProject privacy-safe banner
  assert.ok(viewSrc.includes('activeProjectIdRef'));
  assert.ok(viewSrc.includes('fetchGenRef'));
  assert.ok(viewSrc.includes('statusRes.activeJob.projectId === reqProjectId'));
  assert.ok(viewSrc.includes('busyOtherProject'));
  assert.match(viewSrc, /Another project is currently running analysis/i);

  // Determinate vs indeterminate accessible progress bars (no aria-valuenow when indeterminate)
  assert.ok(viewSrc.includes('is-indeterminate'));
  assert.ok(viewSrc.includes('aria-valuenow={jobDisplay.percent}'));
  assert.ok(viewSrc.includes('jobDisplay.progressMode === \'determinate\''));

  // Partial/retained results honesty, shared visual error shown once at component level, no auto-apply/QA claims
  assert.match(viewSrc, /component warning \(not necessarily all sources\)/i);
  assert.match(viewSrc, /retained from an earlier run/i);
  assert.match(viewSrc, /never auto-apply edits or approve quality/i);
  assert.ok(!viewSrc.includes("row.kind === 'visual' && row.error"), 'shared visual error must not be repeated per source row');

  // Retry and cancel state guards
  assert.ok(viewSrc.includes('cancelInFlight'));
  assert.ok(viewSrc.includes('canRetryCurrentJob'));
  assert.ok(viewSrc.includes('jobDisplay.canCancel'));
  assert.ok(viewSrc.includes('jobDisplay.canRetry'));
});

test('Milestone 6: editing-intelligence helpers map EDL segments, link proposals, label stale states, and summarize honestly', () => {
  const edl = {
    version: 14,
    edlHash: 'hash14',
    segments: [
      { id: 'seg-1', timelineIn: 0, timelineOut: 5 },
      { id: 'seg-2', timelineIn: 5, timelineOut: 12 },
      { id: 'seg-3', timelineIn: 12, timelineOut: 20 }
    ]
  };
  assert.deepEqual(findMatchingEdlSegments(edl, 2, 4).map(s => s.id), ['seg-1']);
  assert.deepEqual(findMatchingEdlSegments(edl, 4, 8).map(s => s.id), ['seg-1', 'seg-2']);
  assert.deepEqual(findMatchingEdlSegments(edl, 12, 12).map(s => s.id), ['seg-2', 'seg-3']);
  assert.deepEqual(findMatchingEdlSegments(edl, 25, 30), []);
  assert.deepEqual(findMatchingEdlSegments(null, 0, 5), []);

  const proposals = [
    {
      proposalId: 'p-old',
      createdAt: '2027-01-01T10:00:00Z',
      baseEdl: { version: 13, edlHash: 'hash14', approvalStatus: 'approved' },
      status: 'approved',
      approvedRecommendationIds: ['rec-1'],
      operations: []
    },
    {
      proposalId: 'p-new',
      createdAt: '2027-01-01T11:00:00Z',
      baseEdl: { version: 14, edlHash: 'hash14', approvalStatus: 'pending' },
      status: 'pending_approval',
      approvedRecommendationIds: [],
      operations: [{ recommendationId: 'rec-1' }]
    },
    {
      proposalId: 'p-other',
      createdAt: '2027-01-01T12:00:00Z',
      baseEdl: { version: 14, edlHash: 'hash14', approvalStatus: 'pending' },
      status: 'rejected',
      approvedRecommendationIds: ['rec-2'],
      operations: []
    },
    {
      proposalId: 'p-applied',
      createdAt: '2027-01-01T09:00:00Z',
      baseEdl: { version: 12, edlHash: 'hash12', approvalStatus: 'approved' },
      status: 'applied',
      approvedRecommendationIds: ['rec-3'],
      operations: []
    }
  ];

  // Linked proposals sorted newest first
  assert.deepEqual(findProposalsForRecommendation(proposals, 'rec-1').map(p => p.proposalId), ['p-new', 'p-old']);
  assert.deepEqual(findProposalsForRecommendation(proposals, 'rec-none'), []);

  // Consistent proposal lifecycle badges (including version-stale with identical hash)
  assert.equal(formatProposalStatusBadge(proposals[0], getProposalSafetyState(proposals[0], 'hash14', 14)).label, 'STALE · WAS APPROVED');
  assert.equal(formatProposalStatusBadge(proposals[1], getProposalSafetyState(proposals[1], 'hash14', 14)).label, 'PENDING REVIEW');
  assert.equal(formatProposalStatusBadge(proposals[2], getProposalSafetyState(proposals[2], 'hash14', 14)).label, 'REJECTED');
  assert.equal(formatProposalStatusBadge(proposals[3], getProposalSafetyState(proposals[3], 'hash14', 14)).label, 'APPLIED');

  const recs = [
    { id: 'rec-1', status: 'pending' },
    { id: 'rec-2', status: 'reviewed' },
    { id: 'rec-3', status: 'dismissed' }
  ];

  // Summary keeps recommendation review distinct from proposal states
  const complete = buildEditingIntelligenceSummary({
    intelligence: { status: 'complete', stale: false, transcription: { languageCompatibility: { warning: 'English-only model warning' } } },
    recommendations: recs,
    proposals,
    currentEdlHash: 'hash14',
    currentEdlVersion: 14,
    recEnabled: true
  });
  assert.equal(complete.analysisStatus, 'complete');
  assert.equal(complete.languageWarning, 'English-only model warning');
  assert.equal(complete.recPending, 1);
  assert.equal(complete.recReviewed, 1);
  assert.equal(complete.recDismissed, 1);
  assert.equal(complete.proposalPending, 1);
  assert.equal(complete.proposalStale, 1);
  assert.equal(complete.proposalRejected, 1);
  assert.equal(complete.proposalApplied, 1);

  assert.equal(
    buildEditingIntelligenceSummary({ intelligence: null, recommendations: [], proposals: [], currentEdlHash: 'hash14', currentEdlVersion: 14, recEnabled: false }).analysisStatus,
    'not_run'
  );
  assert.equal(
    buildEditingIntelligenceSummary({ intelligence: { status: 'partial' }, recommendations: [], proposals: [], currentEdlHash: 'hash14', currentEdlVersion: 14, recEnabled: true }).analysisStatus,
    'partial'
  );
  assert.equal(
    buildEditingIntelligenceSummary({ intelligence: { status: 'failed' }, recommendations: [], proposals: [], currentEdlHash: 'hash14', currentEdlVersion: 14, recEnabled: true }).analysisStatus,
    'failed'
  );
  assert.equal(
    buildEditingIntelligenceSummary({ intelligence: { status: 'complete', stale: true }, recommendations: [], proposals: [], currentEdlHash: 'hash14', currentEdlVersion: 14, recEnabled: true }).analysisStatus,
    'stale'
  );
});

test('Milestone 6: EdlView, IntelligenceView, and App wire cohesive editing-to-intelligence navigation without duplicating state', async () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [appSrc, edlSrc, intelSrc] = await Promise.all([
    fs.readFile(path.join(rootDir, 'app', 'src', 'App.tsx'), 'utf8'),
    fs.readFile(path.join(rootDir, 'app', 'src', 'components', 'EdlView.tsx'), 'utf8'),
    fs.readFile(path.join(rootDir, 'app', 'src', 'components', 'IntelligenceView.tsx'), 'utf8')
  ]);

  // App preserves focus/tab within active project and clears on project switch/create
  assert.ok(appSrc.includes('lastIntelTab'));
  assert.ok(appSrc.includes('intelFocus'));
  assert.ok(appSrc.includes('edlFocus'));
  assert.ok(appSrc.includes('onInspectEdlRange'));
  assert.ok(appSrc.includes('onGoToIntelligence'));

  // EdlView surfaces intelligence entry point, compact status strip, timeline focus banner, and sync provenance
  assert.ok(edlSrc.includes('buildEditingIntelligenceSummary'));
  assert.ok(edlSrc.includes('findMatchingEdlSegments'));
  assert.ok(edlSrc.includes('formatSyncProvenanceLabel'));
  assert.ok(edlSrc.includes('edl-intel-strip'));
  assert.ok(edlSrc.includes('edl-focus-banner'));
  assert.ok(edlSrc.includes('English-only model warning'));

  // IntelligenceView links recommendations -> proposals -> EDL and keeps the 3 lifecycle steps distinct
  assert.ok(intelSrc.includes('findProposalsForRecommendation'));
  assert.ok(intelSrc.includes('formatProposalStatusBadge'));
  assert.ok(intelSrc.includes('findMatchingEdlSegments'));
  assert.ok(intelSrc.includes('Inspect on EDL'));
  assert.ok(intelSrc.includes('getProposalSafetyState(prop, currentEdlHash, currentEdlVersion)'));
  assert.match(intelSrc, /Separate steps: 1\) Recommendation review/i);
  assert.match(intelSrc, /never modifies the active EDL/i);
});
