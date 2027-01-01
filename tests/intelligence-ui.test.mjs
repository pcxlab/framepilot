import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAppliedHistoryRows,
  computeIntelligenceOverview,
  filterRecommendations,
  filterTranscriptSegments,
  fmtTimecode,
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

test('getProposalSafetyState blocks unapproved, rejected, applied, and stale proposals', () => {
  const base = { baseEdl: { version: 24, edlHash: 'abc123', approvalStatus: 'approved' } };

  const pending = getProposalSafetyState({ ...base, status: 'pending_approval' }, 'abc123');
  assert.equal(pending.canApprove, true);
  assert.equal(pending.canApply, false);
  assert.equal(pending.isStale, false);

  const stale = getProposalSafetyState({ ...base, status: 'approved' }, 'different-hash');
  assert.equal(stale.isStale, true);
  assert.equal(stale.canApply, false);
  assert.equal(stale.canApprove, false);

  const approved = getProposalSafetyState({ ...base, status: 'approved' }, 'abc123');
  assert.equal(approved.canApply, true);

  const rejected = getProposalSafetyState({ ...base, status: 'rejected' }, 'abc123');
  assert.equal(rejected.canApply, false);
  assert.equal(rejected.canApprove, false);

  const applied = getProposalSafetyState({ ...base, status: 'applied' }, 'new-hash');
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
