import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNC_METHOD,
  SYNC_STATUS,
  applyManualSyncOffset,
  computeDriftWindows,
  correlateEnvelopes,
  correlatePcmWindows,
  decorateSyncState,
  deriveOverallSyncStatus,
  evaluateSyncStaleness,
  measureAudioDrift,
  runProjectSynchronization,
  selectSyncReference
} from '../server/sync.mjs';

function makeDeterministicPulseSignal(length, rate, seed = 42, offsetSec = 0, noise = 0.0) {
  // Pseudo-random speech-like bursts at known timestamps
  const bursts = [2.1, 3.8, 5.4, 7.9, 10.2, 12.6, 15.1, 18.0, 21.3, 24.7];
  const arr = new Float32Array(length);
  let rng = seed;
  const rand = () => {
    rng = (rng * 1664525 + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  for (let i = 0; i < length; i++) {
    const t = i / rate + offsetSec;
    let val = noise > 0 ? (rand() - 0.5) * noise : 0;
    for (const b of bursts) {
      const dt = t - b;
      if (dt >= 0 && dt < 0.45) {
        val += Math.sin(dt * Math.PI / 0.45) * (0.65 + 0.3 * Math.sin(dt * 37));
      }
    }
    arr[i] = Math.max(0, val);
  }
  return arr;
}

function makeDeterministicPcm(length, rate, offsetSec = 0, noise = 0.01) {
  const arr = new Float32Array(length);
  let rng = 1234567;
  const rand = () => {
    rng = (rng * 1664525 + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  for (let i = 0; i < length; i++) {
    const t = i / rate + offsetSec;
    // Chirped broadband burst pattern for sharp unambiguous peak
    const env = Math.exp(-Math.pow((t - 4.0) / 1.2, 2)) + 0.8 * Math.exp(-Math.pow((t - 7.5) / 0.8, 2));
    const sig = env * (Math.sin(2 * Math.PI * (260 * t + 90 * t * t)) + 0.5 * Math.sin(2 * Math.PI * 523 * t));
    arr[i] = sig * 0.4 + (rand() - 0.5) * noise;
  }
  return arr;
}

test('reference selection follows strict priority: explicit > Primary Audio > Primary Video', () => {
  const project = {
    id: 'p1',
    name: 'Ref Test',
    media: [
      {
        id: 'm1',
        name: 'screen.mp4',
        streams: [
          { id: 'v-screen', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', syncReference: false },
          { id: 'a-pri', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false }
        ]
      },
      {
        id: 'm2',
        name: 'cam.mp4',
        streams: [
          { id: 'v-pres', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'primary', syncReference: false },
          { id: 'a-sec', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', syncReference: false }
        ]
      }
    ]
  };

  // Fallback 1: Primary Audio
  const ref1 = selectSyncReference(project);
  assert.equal(ref1.stream.id, 'a-pri');
  assert.equal(ref1.mode, 'primary-audio');

  // Explicit override wins without changing classification priorities
  project.media[1].streams[1].syncReference = true;
  const ref2 = selectSyncReference(project);
  assert.equal(ref2.stream.id, 'a-sec');
  assert.equal(ref2.mode, 'explicit');
  assert.equal(project.media[0].streams[1].priority, 'primary');
  assert.equal(project.media[1].streams[1].priority, 'secondary');

  // Fallback 2: Primary Video when no explicit ref or Primary Audio
  project.media[1].streams[1].syncReference = false;
  project.media[0].streams[1].enabled = false;
  const ref3 = selectSyncReference(project);
  assert.equal(ref3.stream.id, 'v-screen');
  assert.equal(ref3.mode, 'primary-video');
});

test('envelope and fine PCM cross-correlation accurately detect positive and negative offsets', () => {
  const envRate = 100;
  // Target started +4.25s AFTER reference
  const refEnv = { envelope: makeDeterministicPulseSignal(3000, envRate, 1, 0, 0.02), envelopeRate: envRate, durationSeconds: 30 };
  const lateTarget = { envelope: makeDeterministicPulseSignal(2500, envRate, 2, 4.25, 0.04), envelopeRate: envRate, durationSeconds: 25 };
  const resLate = correlateEnvelopes(refEnv, lateTarget);
  assert.ok(Math.abs(resLate.offsetSeconds - 4.25) < 0.05, `expected ~4.25s, got ${resLate.offsetSeconds}`);
  assert.ok(resLate.zScore > 7, `expected high z-score, got ${resLate.zScore}`);

  // Target started -2.50s BEFORE reference
  const earlyTarget = { envelope: makeDeterministicPulseSignal(3200, envRate, 3, -2.5, 0.04), envelopeRate: envRate, durationSeconds: 32 };
  const resEarly = correlateEnvelopes(refEnv, earlyTarget);
  assert.ok(Math.abs(resEarly.offsetSeconds - (-2.5)) < 0.05, `expected ~-2.5s, got ${resEarly.offsetSeconds}`);

  // Fine sample-level PCM refinement (exact within < 2 ms)
  const sr = 2000;
  const refPcm = { samples: makeDeterministicPcm(20000, sr, 0, 0.01), sampleRate: sr };
  const targetPcm = { samples: makeDeterministicPcm(18000, sr, 1.375, 0.02), sampleRate: sr };
  const fine = correlatePcmWindows(refPcm, targetPcm, 0, 0);
  assert.ok(Math.abs(fine.offsetSeconds - 1.375) < 0.005, `expected ~1.375s, got ${fine.offsetSeconds}`);
  assert.ok(fine.zScore > 10);
});

test('runProjectSynchronization aligns companion video, flags video-only honesty, and avoids arbitrary zero', async () => {
  const envRate = 100;
  const refSignal = makeDeterministicPulseSignal(3000, envRate, 11, 0, 0.02);
  const nokiaSignal = makeDeterministicPulseSignal(2400, envRate, 12, 3.5, 0.03);

  const project = {
    id: 'sync-demo',
    name: 'Build Test',
    media: [
      {
        id: 'screen',
        name: 'screen.mp4',
        path: '/fake/screen.mp4',
        durationSeconds: 30,
        streams: [
          { id: 'screen:0', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', syncReference: false, startTimeSeconds: 0.04, durationSeconds: 30 },
          { id: 'screen:1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false, startTimeSeconds: 0, durationSeconds: 30 }
        ]
      },
      {
        id: 'nokia',
        name: 'nokia.mp4',
        path: '/fake/nokia.mp4',
        durationSeconds: 24,
        streams: [
          { id: 'nokia:0', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'primary', syncReference: false, startTimeSeconds: 0.1, durationSeconds: 24 },
          { id: 'nokia:1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', syncReference: false, startTimeSeconds: 0, durationSeconds: 24 }
        ]
      },
      {
        id: 'webcam',
        name: 'webcam.mp4',
        path: '/fake/webcam.mp4',
        durationSeconds: 29.5,
        streams: [
          { id: 'webcam:0', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'secondary', syncReference: false, startTimeSeconds: 0, durationSeconds: 29.5 }
        ]
      },
      {
        id: 'silent-unknown',
        name: 'broll.mp4',
        path: '/fake/broll.mp4',
        durationSeconds: 12,
        streams: [
          { id: 'broll:0', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'secondary', syncReference: false, startTimeSeconds: 0, durationSeconds: 12 }
        ]
      }
    ]
  };

  const sync = await runProjectSynchronization(project, {
    probeMetadata: async filePath => {
      if (filePath.includes('screen')) {
        return { creationTimeIso: '2026-04-06T21:06:51.000Z', creationTimeMs: Date.parse('2026-04-06T21:06:51.000Z'), encoderFamily: 'bandicam', streamStartTimes: { 0: 0.04, 1: 0 } };
      }
      if (filePath.includes('webcam')) {
        return { creationTimeIso: '2026-04-06T21:06:52.000Z', creationTimeMs: Date.parse('2026-04-06T21:06:52.000Z'), encoderFamily: 'bandicam', streamStartTimes: { 0: 0 } };
      }
      if (filePath.includes('nokia')) {
        return { creationTimeIso: '2026-04-06T21:22:40.000Z', creationTimeMs: Date.parse('2026-04-06T21:22:40.000Z'), encoderFamily: null, streamStartTimes: { 0: 0.1, 1: 0 } };
      }
      return { creationTimeIso: null, creationTimeMs: null, encoderFamily: null, streamStartTimes: {} };
    },
    extractEnvelope: async filePath => {
      if (filePath.includes('screen')) return { envelope: refSignal, envelopeRate: envRate, durationSeconds: 30 };
      if (filePath.includes('nokia')) return { envelope: nokiaSignal, envelopeRate: envRate, durationSeconds: 24 };
      return null;
    },
    extractWindow: async () => null
  });

  // Reference is Primary Audio
  assert.equal(sync.referenceStreamId, 'screen:1');
  assert.equal(sync.results['screen:1'].status, SYNC_STATUS.REFERENCE);
  assert.equal(sync.results['screen:1'].offsetSeconds, 0);

  // Same-source screen video includes container start_time delta (+0.04s)
  assert.equal(sync.results['screen:0'].status, SYNC_STATUS.SYNCHRONIZED);
  assert.equal(sync.results['screen:0'].method, SYNC_METHOD.SAME_SOURCE);
  assert.equal(sync.results['screen:0'].offsetSeconds, 0.04);

  // Nokia audio aligned by waveform ~+3.5s
  assert.equal(sync.results['nokia:1'].status, SYNC_STATUS.SYNCHRONIZED);
  assert.equal(sync.results['nokia:1'].method, SYNC_METHOD.AUDIO_WAVEFORM);
  assert.ok(Math.abs(sync.results['nokia:1'].offsetSeconds - 3.5) < 0.05);

  // Nokia companion video inherits audio offset + 0.1s start delta
  assert.equal(sync.results['nokia:0'].status, SYNC_STATUS.SYNCHRONIZED);
  assert.equal(sync.results['nokia:0'].method, SYNC_METHOD.SAME_SOURCE);
  assert.ok(Math.abs(sync.results['nokia:0'].offsetSeconds - 3.6) < 0.05);

  // Same-encoder video-only webcam estimated from creation_time -> needs_review (NOT claimed synchronized!)
  assert.equal(sync.results['webcam:0'].status, SYNC_STATUS.NEEDS_REVIEW);
  assert.equal(sync.results['webcam:0'].method, SYNC_METHOD.METADATA_TIMESTAMP);
  assert.equal(sync.results['webcam:0'].offsetSeconds, 1);

  // Video-only file with no reliable evidence -> not_synchronized, offsetSeconds null (no fake zero!)
  assert.equal(sync.results['broll:0'].status, SYNC_STATUS.NOT_SYNCHRONIZED);
  assert.equal(sync.results['broll:0'].offsetSeconds, null);
});

test('weak or uncorrelated audio is marked not_synchronized with null offset', async () => {
  const envRate = 100;
  let rngA = 111;
  let rngB = 99999;
  const noiseA = Float32Array.from({ length: 2000 }, () => ((rngA = (rngA * 1664525 + 1013904223) >>> 0) / 0xffffffff) * 0.05);
  const noiseB = Float32Array.from({ length: 2000 }, () => ((rngB = (rngB * 1664525 + 1013904223) >>> 0) / 0xffffffff) * 0.05);

  const project = {
    id: 'weak',
    name: 'No Match',
    media: [
      { id: 'm1', name: 'a.wav', path: '/a.wav', durationSeconds: 20, streams: [{ id: 'a:0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false }] },
      { id: 'm2', name: 'b.wav', path: '/b.wav', durationSeconds: 20, streams: [{ id: 'b:0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', syncReference: false }] }
    ]
  };

  const sync = await runProjectSynchronization(project, {
    probeMetadata: async () => ({ creationTimeMs: null, timecode: null, encoderFamily: null, streamStartTimes: {} }),
    extractEnvelope: async p => ({ envelope: p === '/a.wav' ? noiseA : noiseB, envelopeRate: envRate, durationSeconds: 20 }),
    extractWindow: async () => null
  });

  assert.equal(sync.results['b:0'].status, SYNC_STATUS.NOT_SYNCHRONIZED);
  assert.equal(sync.results['b:0'].offsetSeconds, null);
  assert.equal(sync.results['b:0'].method, SYNC_METHOD.NONE);
});

test('manual offset adjustments persist, survive re-run, flag reference change, and isolate per project', async () => {
  const projectA = {
    id: 'proj-a',
    name: 'Project A',
    media: [
      { id: 'm1', name: 'a.wav', path: '/a.wav', durationSeconds: 10, streams: [{ id: 'a:0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false }] },
      { id: 'm2', name: 'cam.mp4', path: '/cam.mp4', durationSeconds: 10, streams: [{ id: 'cam:0', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'primary', syncReference: false }] }
    ]
  };
  const projectB = {
    id: 'proj-b',
    name: 'Project B',
    media: [
      { id: 'm3', name: 'b.wav', path: '/b.wav', durationSeconds: 10, streams: [{ id: 'b:0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false }] }
    ]
  };

  await runProjectSynchronization(projectA, {
    probeMetadata: async () => ({ creationTimeMs: null, streamStartTimes: {} }),
    extractEnvelope: async () => null,
    extractWindow: async () => null
  });
  applyManualSyncOffset(projectA, 'cam:0', { offsetSeconds: 12.345, note: 'Clap verified visually' });

  // Simulate restart persistence
  const reloadedA = JSON.parse(JSON.stringify(projectA));
  assert.equal(reloadedA.sync.results['cam:0'].manual, true);
  assert.equal(reloadedA.sync.results['cam:0'].offsetSeconds, 12.345);
  assert.equal(projectB.sync, undefined);

  // Re-run with preserveManual=true keeps manual adjustment intact
  await runProjectSynchronization(reloadedA, {
    preserveManual: true,
    probeMetadata: async () => ({ creationTimeMs: null, streamStartTimes: {} }),
    extractEnvelope: async () => null,
    extractWindow: async () => null
  });
  assert.equal(reloadedA.sync.results['cam:0'].manual, true);
  assert.equal(reloadedA.sync.results['cam:0'].offsetSeconds, 12.345);
  assert.equal(reloadedA.sync.results['cam:0'].status, SYNC_STATUS.SYNCHRONIZED);

  // Change reference -> evaluateSyncStaleness detects stale state, and re-run flags manual offset needs_review
  reloadedA.media[1].streams[0].syncReference = true;
  assert.equal(evaluateSyncStaleness(reloadedA).stale, true);

  // Change to new second audio stream as explicit ref to test manual flag warning
  reloadedA.media[1].streams[0].syncReference = false;
  reloadedA.media.push({
    id: 'm4',
    name: 'ref2.wav',
    path: '/ref2.wav',
    durationSeconds: 10,
    streams: [{ id: 'ref2:0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', syncReference: true }]
  });
  await runProjectSynchronization(reloadedA, {
    preserveManual: true,
    probeMetadata: async () => ({ creationTimeMs: null, streamStartTimes: {} }),
    extractEnvelope: async () => null,
    extractWindow: async () => null
  });
  assert.equal(reloadedA.sync.referenceStreamId, 'ref2:0');
  assert.equal(reloadedA.sync.results['cam:0'].offsetSeconds, 12.345);
  assert.equal(reloadedA.sync.results['cam:0'].status, SYNC_STATUS.NEEDS_REVIEW);

  // Resetting manual offset clears it and marks sync stale
  applyManualSyncOffset(reloadedA, 'cam:0', { reset: true });
  assert.equal(reloadedA.sync.results['cam:0'], undefined);
  assert.equal(reloadedA.sync.stale, true);
  assert.equal(deriveOverallSyncStatus({ r: { status: 'reference' }, m: { status: 'synchronized', manual: true, method: 'manual' } }), 'needs_review');
  assert.equal(deriveOverallSyncStatus({ r: { status: 'reference' }, a: { status: 'synchronized', manual: false, method: 'audio-waveform' } }), 'complete');
});

test('supports all seven combinations of Audio, Screen, and Presenter inputs', () => {
  const mkStream = (id, type, category) => ({
    id,
    streamIndex: 0,
    type,
    enabled: true,
    category,
    priority: 'primary',
    syncReference: false
  });

  const combos = [
    { name: 'Audio only', streams: [mkStream('a', 'audio', 'audio')], expectedRef: 'a', expectedMode: 'primary-audio' },
    { name: 'Screen only', streams: [mkStream('s', 'video', 'screen')], expectedRef: 's', expectedMode: 'primary-video' },
    { name: 'Presenter only', streams: [mkStream('p', 'video', 'presenter')], expectedRef: 'p', expectedMode: 'primary-video' },
    { name: 'Audio + Screen', streams: [mkStream('a', 'audio', 'audio'), mkStream('s', 'video', 'screen')], expectedRef: 'a', expectedMode: 'primary-audio' },
    { name: 'Audio + Presenter', streams: [mkStream('a', 'audio', 'audio'), mkStream('p', 'video', 'presenter')], expectedRef: 'a', expectedMode: 'primary-audio' },
    { name: 'Screen + Presenter', streams: [mkStream('s', 'video', 'screen'), mkStream('p', 'video', 'presenter')], expectedRef: 's', expectedMode: 'primary-video' },
    { name: 'Audio + Screen + Presenter', streams: [mkStream('a', 'audio', 'audio'), mkStream('s', 'video', 'screen'), mkStream('p', 'video', 'presenter')], expectedRef: 'a', expectedMode: 'primary-audio' }
  ];

  for (const combo of combos) {
    const project = {
      id: combo.name,
      name: combo.name,
      media: combo.streams.map((s, idx) => ({ id: `m${idx}`, name: `${s.id}.mp4`, streams: [s] }))
    };
    const ref = selectSyncReference(project);
    assert.ok(ref, `${combo.name}: expected a valid sync reference`);
    assert.equal(ref.stream.id, combo.expectedRef, `${combo.name}: wrong reference stream`);
    assert.equal(ref.mode, combo.expectedMode, `${combo.name}: wrong reference mode`);
  }
});

test('fine PCM refinement preserves signed negative polarity and respects maxDeltaSeconds', async () => {
  const envRate = 100;
  const sr = 2000;
  const refEnv = makeDeterministicPulseSignal(3000, envRate, 21, 0, 0.01);
  const tgtEnv = makeDeterministicPulseSignal(2500, envRate, 22, 2.0, 0.01);
  const refPcm = makeDeterministicPcm(20000, sr, 0, 0.01);
  // Inverted polarity copy shifted by +2.005s
  const shifted = makeDeterministicPcm(18000, sr, 2.005, 0.01);
  const inverted = Float32Array.from(shifted, v => -v);

  const bounded = correlatePcmWindows(
    { samples: refPcm, sampleRate: sr },
    { samples: inverted, sampleRate: sr },
    0,
    0,
    { expectedOffsetSeconds: 2.0, maxDeltaSeconds: 1.0 }
  );
  assert.ok(Math.abs(bounded.offsetSeconds - 2.005) < 0.005);
  assert.ok(bounded.correlation < -0.5, `expected negative polarity correlation, got ${bounded.correlation}`);

  const project = {
    id: 'polarity',
    name: 'Polarity Test',
    media: [
      { id: 'm1', name: 'ref.wav', path: '/ref.wav', durationSeconds: 30, streams: [{ id: 'r:0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false, durationSeconds: 30 }] },
      { id: 'm2', name: 'tgt.wav', path: '/tgt.wav', durationSeconds: 25, streams: [{ id: 't:0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', syncReference: false, durationSeconds: 25 }] }
    ]
  };

  const sync = await runProjectSynchronization(project, {
    probeMetadata: async () => ({ creationTimeMs: null, timecode: null, encoderFamily: null, streamStartTimes: {} }),
    extractEnvelope: async p => p === '/ref.wav'
      ? { envelope: refEnv, envelopeRate: envRate, durationSeconds: 30 }
      : { envelope: tgtEnv, envelopeRate: envRate, durationSeconds: 25 },
    extractWindow: async (p, _idx, start, dur) => {
      if (p === '/ref.wav') {
        const s0 = Math.floor(start * sr);
        const s1 = Math.min(refPcm.length, s0 + Math.floor(dur * sr));
        return { samples: makeDeterministicPcm(s1 - s0, sr, start, 0.01), sampleRate: sr };
      }
      const s0 = Math.floor(start * sr);
      const s1 = s0 + Math.floor(dur * sr);
      const pos = makeDeterministicPcm(s1 - s0, sr, start + 2.005, 0.01);
      return { samples: Float32Array.from(pos, v => -v), sampleRate: sr };
    }
  });

  const res = sync.results['t:0'];
  assert.equal(res.status, SYNC_STATUS.SYNCHRONIZED);
  assert.ok(Math.abs(res.offsetSeconds - 2.005) < 0.005, `expected ~2.005s, got ${res.offsetSeconds}`);
  assert.ok(res.evidence.fineCorrelation < -0.5, `expected signed negative fineCorrelation, got ${res.evidence.fineCorrelation}`);
  assert.equal(res.evidence.polarityInverted, true);
});

test('computeDriftWindows adapts across different source durations and overlapping intervals', () => {
  // Too short overlap returns empty
  assert.deepEqual(computeDriftWindows(0, 20, { minOverlapForDriftSeconds: 30 }), []);

  // Moderate overlap (60s) starting at non-zero offset
  const med = computeDriftWindows(12.5, 72.5, { maxWindows: 4, windowDurationSeconds: 10 });
  assert.equal(med.length, 4);
  assert.ok(med[0].refStart >= 12.5);
  assert.ok(med[med.length - 1].refStart + med[med.length - 1].duration <= 72.5);

  // Long overlap (900s) caps at configured maxWindows and spreads evenly
  const long = computeDriftWindows(40, 940, { maxWindows: 6, windowDurationSeconds: 20 });
  assert.equal(long.length, 6);
  assert.equal(long[0].duration, 20);
  assert.ok(long[long.length - 1].refStart > 800);
});

test('measureAudioDrift detects negligible drift, significant drift, inconsistent spread, and insufficient evidence', async () => {
  const sr = 1000;
  // Deterministic broadband noise-modulated signal (like speech) so autocorrelation sidelobes are negligible
  const baseSignalLen = 330 * sr;
  const baseSignal = new Float32Array(baseSignalLen);
  let seed = 98765;
  for (let i = 0; i < baseSignalLen; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const white = seed / 0xffffffff - 0.5;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * (i / sr) * 0.7);
    baseSignal[i] = white * env;
  }
  const sampleAt = t => {
    const idx = t * sr;
    const i0 = Math.floor(idx);
    if (i0 < 0 || i0 + 1 >= baseSignalLen) return 0;
    const frac = idx - i0;
    return baseSignal[i0] * (1 - frac) + baseSignal[i0 + 1] * frac;
  };

  // Helper that feeds ref and target PCM with exact offset(tau): target(tau) = ref(tau + offsetFn(tau))
  const makeExtractor = offsetFn => async (filePath, _idx, start, dur) => {
    const count = Math.floor(dur * sr);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const tau = start + i / sr;
      out[i] = sampleAt(filePath === '/ref.wav' ? tau : tau + offsetFn(tau));
    }
    return { samples: out, sampleRate: sr };
  };

  // 1. Consistent offsets with negligible drift (~0 ms)
  const negligible = await measureAudioDrift({
    refPath: '/ref.wav',
    refStreamIndex: 0,
    targetPath: '/tgt.wav',
    targetStreamIndex: 0,
    overlapStart: 10,
    overlapEnd: 310,
    expectedOffsetSeconds: 10.0,
    extractWindow: makeExtractor(() => 10.0),
    thresholds: { windowDurationSeconds: 8, maxWindows: 4, maxSearchDeltaSeconds: 0.4, significantDriftMs: 25, significantDriftPpm: 25 }
  });
  assert.equal(negligible.status, 'negligible');
  assert.equal(negligible.reliableWindowCount, 4);
  assert.ok(Math.abs(negligible.driftMs) < 5, `expected ~0ms drift, got ${negligible.driftMs}`);
  assert.ok(negligible.confidence > 0.7);

  // 2. Detectable linear drift (~150 ms across ~280s = ~535 ppm)
  const drifting = await measureAudioDrift({
    refPath: '/ref.wav',
    refStreamIndex: 0,
    targetPath: '/tgt.wav',
    targetStreamIndex: 0,
    overlapStart: 10,
    overlapEnd: 310,
    expectedOffsetSeconds: 10.0,
    extractWindow: makeExtractor(tau => 10.0 + tau * 0.0005),
    thresholds: { windowDurationSeconds: 8, maxWindows: 4, maxSearchDeltaSeconds: 0.4, significantDriftMs: 25, significantDriftPpm: 25, maxResidualSpreadMs: 20 }
  });
  assert.equal(drifting.status, 'drift_detected');
  assert.ok(drifting.driftMs > 80, `expected >80ms drift, got ${drifting.driftMs}`);
  assert.ok(drifting.driftPpm > 300, `expected >300 ppm drift, got ${drifting.driftPpm}`);

  // 3. Inconsistent non-linear offset jump across windows
  const inconsistent = await measureAudioDrift({
    refPath: '/ref.wav',
    refStreamIndex: 0,
    targetPath: '/tgt.wav',
    targetStreamIndex: 0,
    overlapStart: 10,
    overlapEnd: 310,
    expectedOffsetSeconds: 10.0,
    extractWindow: makeExtractor(tau => (tau > 100 && tau < 180 ? 10.12 : 10.0)),
    thresholds: { windowDurationSeconds: 8, maxWindows: 5, maxSearchDeltaSeconds: 0.4, maxResidualSpreadMs: 20 }
  });
  assert.equal(inconsistent.status, 'inconsistent');
  assert.ok(inconsistent.maxResidualMs > 20);

  // 4. Insufficient evidence when windows are uncorrelated / noisy
  const insufficient = await measureAudioDrift({
    refPath: '/ref.wav',
    refStreamIndex: 0,
    targetPath: '/tgt.wav',
    targetStreamIndex: 0,
    overlapStart: 10,
    overlapEnd: 310,
    expectedOffsetSeconds: 10.0,
    extractWindow: async (filePath, _idx, _start, dur) => {
      const count = Math.floor(dur * sr);
      let rng = filePath === '/ref.wav' ? 123 : 987654;
      const samples = Float32Array.from({ length: count }, () => ((rng = (rng * 1664525 + 1013904223) >>> 0) / 0xffffffff) - 0.5);
      return { samples, sampleRate: sr };
    },
    thresholds: { windowDurationSeconds: 8, maxWindows: 4, maxSearchDeltaSeconds: 0.4 }
  });
  assert.equal(insufficient.status, 'insufficient_evidence');
  assert.equal(insufficient.driftMs, null);
  assert.equal(insufficient.driftPpm, null);
  assert.equal(insufficient.confidence, 0);
});

test('decorateSyncState exposes verificationState, verifiedConfidence, inheritedFrom, and drift without mutating input', () => {
  const raw = {
    version: 1,
    status: 'complete',
    results: {
      'screen:1': { streamId: 'screen:1', offsetSeconds: 0, status: 'reference', confidence: 1, method: 'reference', manual: false },
      'screen:0': { streamId: 'screen:0', offsetSeconds: 0, status: 'synchronized', confidence: 1, method: 'same-source', manual: false, evidence: { anchorStreamId: 'screen:1', startTimeDeltaSeconds: 0 } },
      'nokia:1': {
        streamId: 'nokia:1',
        offsetSeconds: 47.402,
        status: 'synchronized',
        confidence: 0.99,
        method: 'audio-waveform',
        manual: false,
        evidence: { coarseOffsetSeconds: 47.4, fineOffsetSeconds: 47.402, drift: { status: 'negligible', driftMs: -2.1, driftPpm: -2.8, summary: 'Consistent drift' } }
      },
      'nokia:0': {
        streamId: 'nokia:0',
        offsetSeconds: 47.402,
        status: 'synchronized',
        confidence: 0.99,
        method: 'same-source',
        manual: false,
        evidence: { anchorStreamId: 'nokia:1', anchorMethod: 'audio-waveform', startTimeDeltaSeconds: 0, anchorVerified: true }
      },
      'webcam:0': { streamId: 'webcam:0', offsetSeconds: 1, status: 'synchronized', confidence: 1, method: 'manual', manual: true, evidence: { source: 'user-manual-adjustment' } }
    }
  };

  const decorated = decorateSyncState(raw);
  // Input must not be mutated
  assert.equal(raw.results['nokia:1'].verificationState, undefined);
  assert.equal(raw.status, 'complete');

  assert.equal(decorated.status, 'needs_review');
  assert.equal(decorated.results['screen:1'].verificationState, 'reference');
  assert.equal(decorated.results['screen:0'].verificationState, 'inherited_same_source');
  assert.equal(decorated.results['screen:0'].inheritedFrom.anchorVerified, true);
  assert.equal(decorated.results['nokia:1'].verificationState, 'verified_auto');
  assert.equal(decorated.results['nokia:1'].verifiedConfidence, 0.99);
  assert.equal(decorated.results['nokia:1'].drift.status, 'negligible');
  assert.equal(decorated.results['nokia:0'].verificationState, 'inherited_same_source');
  assert.equal(decorated.results['nokia:0'].inheritedFrom.anchorStreamId, 'nokia:1');
  assert.equal(decorated.results['webcam:0'].verificationState, 'manual_unverified');
  assert.equal(decorated.results['webcam:0'].verifiedConfidence, null);
});
