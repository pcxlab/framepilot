import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSyncSummaryCounts,
  formatSyncStreamDisplay
} from '../app/src/syncPresentation.ts';

function makeVerifiedResults() {
  return {
    'screen:1': {
      streamId: 'screen:1',
      mediaId: 'screen',
      mediaName: 'bandicam_screen.mp4',
      streamIndex: 1,
      type: 'audio',
      referenceStreamId: 'screen:1',
      offsetSeconds: 0,
      status: 'reference',
      verificationState: 'reference',
      verifiedConfidence: 1,
      confidence: 1,
      method: 'reference',
      manual: false,
      warnings: [],
      evidence: { selectionMode: 'primary-audio' }
    },
    'screen:0': {
      streamId: 'screen:0',
      mediaId: 'screen',
      mediaName: 'bandicam_screen.mp4',
      streamIndex: 0,
      type: 'video',
      referenceStreamId: 'screen:1',
      offsetSeconds: 0,
      status: 'synchronized',
      verificationState: 'inherited_same_source',
      verifiedConfidence: 1,
      inheritedFrom: { anchorStreamId: 'screen:1', anchorMethod: 'reference', startTimeDeltaSeconds: 0, anchorVerified: true },
      confidence: 1,
      method: 'same-source',
      manual: false,
      warnings: []
    },
    'nokia:1': {
      streamId: 'nokia:1',
      mediaId: 'nokia',
      mediaName: 'Nokia_Face_Audio.mp4',
      streamIndex: 1,
      type: 'audio',
      referenceStreamId: 'screen:1',
      offsetSeconds: 47.402,
      status: 'synchronized',
      verificationState: 'verified_auto',
      verifiedConfidence: 0.99,
      confidence: 0.99,
      method: 'audio-waveform',
      manual: false,
      warnings: [],
      evidence: {
        coarseOffsetSeconds: 47.4,
        coarseCorrelation: 0.773,
        coarseZScore: 121.53,
        fineOffsetSeconds: 47.402,
        fineCorrelation: -0.791,
        fineZScore: 35.03,
        polarityInverted: true
      },
      drift: {
        status: 'negligible',
        measuredSpanSeconds: 750,
        windowCount: 6,
        reliableWindowCount: 6,
        driftMs: -2.13,
        driftPpm: -2.83,
        maxResidualMs: 0.2,
        confidence: 0.99,
        startOffsetSeconds: 47.402,
        endOffsetSeconds: 47.4,
        windows: [],
        summary: 'Consistent alignment across 6 windows: drift -2.13 ms (-2.83 ppm).'
      }
    },
    'nokia:0': {
      streamId: 'nokia:0',
      mediaId: 'nokia',
      mediaName: 'Nokia_Face_Audio.mp4',
      streamIndex: 0,
      type: 'video',
      referenceStreamId: 'screen:1',
      offsetSeconds: 47.402,
      status: 'synchronized',
      verificationState: 'inherited_same_source',
      verifiedConfidence: 0.99,
      inheritedFrom: { anchorStreamId: 'nokia:1', anchorMethod: 'audio-waveform', startTimeDeltaSeconds: 0, anchorVerified: true },
      confidence: 0.99,
      method: 'same-source',
      manual: false,
      warnings: []
    },
    'webcam:0': {
      streamId: 'webcam:0',
      mediaId: 'webcam',
      mediaName: 'bandicam_webcam.mp4',
      streamIndex: 0,
      type: 'video',
      referenceStreamId: 'screen:1',
      offsetSeconds: 1,
      status: 'synchronized',
      verificationState: 'manual_unverified',
      verifiedConfidence: null,
      confidence: 1,
      method: 'manual',
      manual: true,
      warnings: [],
      evidence: { source: 'user-manual-adjustment' }
    }
  };
}

test('manual/unverified streams never display 100% confidence or verified badge', () => {
  const results = makeVerifiedResults();
  const display = formatSyncStreamDisplay(results['webcam:0'], 'video', results);
  assert.equal(display.verificationState, 'manual_unverified');
  assert.equal(display.badgeLabel, 'MANUAL — UNVERIFIED');
  assert.equal(display.confidenceText, '—');
  assert.equal(display.tone, 'manual');
  assert.equal(display.showCheckIcon, false);
  assert.ok(display.provenanceNotes.some(n => /not independently verified/i.test(n)));
});

test('waveform-verified audio is clearly distinguishable from manual entry and shows evidence', () => {
  const results = makeVerifiedResults();
  const display = formatSyncStreamDisplay(results['nokia:1'], 'audio', results);
  assert.equal(display.badgeLabel, 'WAVEFORM VERIFIED');
  assert.equal(display.tone, 'verified');
  assert.equal(display.confidenceText, '99%');
  assert.ok(display.evidenceNotes.some(n => /Fine \+47\.402s/.test(n) && /inverted polarity/.test(n)));
  assert.match(display.driftSummary, /-2\.13 ms/);
});

test('inherited video shows anchor provenance and never claims independent visual verification', () => {
  const results = makeVerifiedResults();
  const labels = { 'nokia:1': 'Nokia_Face_Audio.mp4 #1 (Presenter Audio Backup)' };
  const display = formatSyncStreamDisplay(results['nokia:0'], 'video', results, labels);
  assert.equal(display.badgeLabel, 'INHERITED — VERIFIED AUDIO');
  assert.equal(display.tone, 'inherited');
  assert.ok(display.provenanceNotes.some(n => n.includes('Nokia_Face_Audio.mp4 #1') && n.includes('start-time delta')));
  assert.ok(display.provenanceNotes.some(n => /not independently visually verified/i.test(n)));
});

test('summary counts strictly follow verification states and keep manual/unverified out of aligned', () => {
  const results = makeVerifiedResults();
  const counts = computeSyncSummaryCounts(Object.keys(results), results);
  // aligned: screen:1 (reference) + screen:0 (inherited verified) + nokia:1 (waveform verified) + nokia:0 (inherited verified) = 4
  assert.equal(counts.aligned, 4);
  // needsReview: webcam:0 (manual_unverified) = 1
  assert.equal(counts.needsReview, 1);
  assert.equal(counts.manual, 1);
  assert.equal(counts.inherited, 2);
  assert.equal(counts.unaligned, 0);

  // When a saved manual offset exists on Nokia streams (like current Prod Ready Trial disk JSON),
  // NONE of the 3 manual streams are counted as aligned and ALL 3 are counted in needsReview + manual
  const diskLike = {
    'screen:1': results['screen:1'],
    'screen:0': results['screen:0'],
    'nokia:1': { ...results['webcam:0'], streamId: 'nokia:1', offsetSeconds: 47.402 },
    'nokia:0': { ...results['webcam:0'], streamId: 'nokia:0', offsetSeconds: 47.402 },
    'webcam:0': results['webcam:0']
  };
  const diskCounts = computeSyncSummaryCounts(Object.keys(diskLike), diskLike);
  assert.equal(diskCounts.aligned, 2);
  assert.equal(diskCounts.needsReview, 3);
  assert.equal(diskCounts.manual, 3);
  assert.equal(diskCounts.inherited, 1);
});
