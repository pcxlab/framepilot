import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  AudioIntelError,
  INTELLIGENCE_SCHEMA_VERSION,
  assertValidModelFile,
  evaluateIntelligenceStaleness,
  intelligenceFilePath,
  loadProjectIntelligence,
  parseSilenceDetectOutput,
  parseWhisperNdjson,
  projectIntelligenceToTimeline,
  runAudioIntelligence,
  selectAnalysisAudioSource
} from '../server/audio-intel.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const ch = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let err = '';
    ch.stderr.setEncoding('utf8');
    ch.stderr.on('data', c => { err += c; });
    ch.on('error', reject);
    ch.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed (${code}): ${err}`))));
  });
}

test('selectAnalysisAudioSource enforces priority: explicit ref > Primary Audio > other enabled audio', () => {
  const videoOnly = {
    media: [{ id: 'm1', name: 'cam.mp4', streams: [{ id: 'v1', streamIndex: 0, type: 'video', enabled: true }] }]
  };
  assert.equal(selectAnalysisAudioSource(videoOnly), null);

  const proj = {
    media: [
      {
        id: 'm1', name: 'scr.mp4',
        streams: [
          { id: 'v1', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary' },
          { id: 'a1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', syncReference: false }
        ]
      },
      {
        id: 'm2', name: 'mic.mp4',
        streams: [
          { id: 'a2', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false }
        ]
      },
      {
        id: 'm3', name: 'ref.wav',
        streams: [
          { id: 'a3', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'secondary', syncReference: true }
        ]
      }
    ]
  };

  assert.equal(selectAnalysisAudioSource(proj).stream.id, 'a3');
  assert.equal(selectAnalysisAudioSource(proj).selectionReason, 'explicit-sync-reference');

  proj.media[2].streams[0].syncReference = false;
  assert.equal(selectAnalysisAudioSource(proj).stream.id, 'a2');
  assert.equal(selectAnalysisAudioSource(proj).selectionReason, 'primary-audio');

  proj.media[1].streams[0].enabled = false;
  assert.equal(selectAnalysisAudioSource(proj).stream.id, 'a1');
  assert.equal(selectAnalysisAudioSource(proj).selectionReason, 'categorized-audio-fallback');
});

test('parseWhisperNdjson normalizes millisecond NDJSON segments and keeps source timestamps immutable', () => {
  const raw = [
    '{"start":0,"end":4500,"text":"First sentence."}',
    '',
    'not valid json line',
    '{"start":4500,"end":8600,"text":"   Second sentence.  "}',
    '{"start":9900,"end":12000,"text":""}'
  ].join('\n');

  const aligned = parseWhisperNdjson(raw, {
    sourceId: 'm1',
    streamId: 'a1',
    syncMapping: { aligned: true, offsetSeconds: 47.402 },
    maxDurationSeconds: 8.5
  });
  assert.equal(aligned.wordTimestampsSupported, false);
  assert.equal(aligned.segments.length, 2);
  assert.equal(aligned.segments[0].sourceStartSeconds, 0);
  assert.equal(aligned.segments[0].sourceEndSeconds, 4.5);
  assert.equal(aligned.segments[0].timelineStartSeconds, 47.402);
  assert.equal(aligned.segments[0].timelineEndSeconds, 51.902);
  assert.equal(aligned.segments[1].text, 'Second sentence.');
  assert.equal(aligned.segments[1].sourceEndSeconds, 8.5); // clamped

  const unaligned = parseWhisperNdjson(raw, { sourceId: 'm1', streamId: 'a1', syncMapping: { aligned: false, offsetSeconds: null } });
  assert.equal(unaligned.segments[0].timelineStartSeconds, null);
  assert.equal(unaligned.segments[0].timelineEndSeconds, null);
});

test('parseSilenceDetectOutput detects pauses, trailing silence, and complementary speech intervals', () => {
  const stderr = [
    '[silencedetect @ 001] silence_start: 2.000',
    '[silencedetect @ 001] silence_end: 3.500 | silence_duration: 1.500',
    '[silencedetect @ 001] silence_start: 6.000',
    '[silencedetect @ 001] silence_end: 6.100 | silence_duration: 0.100',
    '[silencedetect @ 001] silence_start: 8.500'
  ].join('\n');

  const { pauses, speechIntervals } = parseSilenceDetectOutput(stderr, {
    sourceId: 'm1',
    streamId: 'a1',
    totalDurationSeconds: 10.0,
    syncMapping: { aligned: true, offsetSeconds: 10 },
    minPauseSeconds: 0.25
  });

  assert.equal(pauses.length, 2); // 0.1s pause filtered out; trailing 8.5->10 kept
  assert.equal(pauses[0].sourceStartSeconds, 2);
  assert.equal(pauses[0].sourceEndSeconds, 3.5);
  assert.equal(pauses[0].timelineStartSeconds, 12);
  assert.equal(pauses[1].sourceStartSeconds, 8.5);
  assert.equal(pauses[1].sourceEndSeconds, 10);

  assert.equal(speechIntervals.length, 2);
  assert.equal(speechIntervals[0].sourceStartSeconds, 0);
  assert.equal(speechIntervals[0].sourceEndSeconds, 2);
  assert.equal(speechIntervals[1].sourceStartSeconds, 3.5);
  assert.equal(speechIntervals[1].sourceEndSeconds, 8.5);
});

test('projectIntelligenceToTimeline recalculates timeline times on sync change without staleness or source mutation', () => {
  const project = {
    id: 'p1',
    media: [
      { id: 'm1', name: 'a.mp4', sizeBytes: 100, durationSeconds: 20, streams: [{ id: 'a1', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false, durationSeconds: 20 }] }
    ],
    sync: {
      version: 2, status: 'needs_review', referenceStreamId: 'ref',
      results: { a1: { streamId: 'a1', offsetSeconds: 12.5, status: 'synchronized', manual: true, confidence: 1 } }
    }
  };
  const intel = {
    schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
    projectId: 'p1',
    status: 'complete',
    audioSource: {
      mediaId: 'm1', mediaName: 'a.mp4', streamId: 'a1', streamIndex: 0,
      fingerprint: null // set below via helper check
    },
    transcription: {
      status: 'ok',
      segments: [{ id: 'tr-0001', sourceId: 'm1', streamId: 'a1', text: 'Hello', sourceStartSeconds: 1.0, sourceEndSeconds: 3.0, durationSeconds: 2.0, timelineStartSeconds: 1.0, timelineEndSeconds: 3.0 }]
    },
    silence: {
      status: 'ok',
      pauses: [{ id: 'pause-0001', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 3.0, sourceEndSeconds: 4.5, durationSeconds: 1.5, timelineStartSeconds: 3.0, timelineEndSeconds: 4.5 }],
      speechIntervals: []
    }
  };

  const projected = projectIntelligenceToTimeline(intel, project);
  assert.equal(projected.transcription.segments[0].sourceStartSeconds, 1.0); // immutable
  assert.equal(projected.transcription.segments[0].timelineStartSeconds, 13.5);
  assert.equal(projected.silence.pauses[0].timelineStartSeconds, 15.5);
  assert.equal(projected.syncMapping.verificationState, 'manual_unverified'); // preserves manual uncertainty

  // Disabling the analyzed source marks intelligence stale
  project.media[0].streams[0].enabled = false;
  const staleCheck = evaluateIntelligenceStaleness(intel, project);
  assert.equal(staleCheck.stale, true);
});

test('runAudioIntelligence handles video-only, missing model partial failure, real silencedetect, sidecar isolation, and cancellation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-intel-test-'));
  try {
    // 1. Video-only project
    const videoOnlyProj = {
      id: 'proj-vo',
      media: [{ id: 'mv', name: 'silent.mp4', path: 'x.mp4', streams: [{ id: 'sv', streamIndex: 0, type: 'video', enabled: true }] }],
      sync: { status: 'idle', results: {} }
    };
    const voDoc = await runAudioIntelligence({ project: videoOnlyProj, workspaceDir: tmpDir });
    assert.equal(voDoc.status, 'no_audio');
    assert.equal(voDoc.transcription.status, 'skipped');
    assert.equal(voDoc.silence.status, 'skipped');
    const loadedVo = await loadProjectIntelligence(tmpDir, videoOnlyProj);
    assert.equal(loadedVo.status, 'no_audio');

    // 2. Real audio file: 1s tone, 1.2s silence, 1s tone
    const audioPath = path.join(tmpDir, 'tone-gap.wav');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1.0',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=1.2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1.0',
      '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
      '-map', '[a]', audioPath
    ]);

    const audioProj = {
      id: 'proj-audio',
      media: [{
        id: 'ma', name: 'tone-gap.wav', path: audioPath, sizeBytes: 1000, durationSeconds: 3.2,
        streams: [{ id: 'sa', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: true, durationSeconds: 3.2, sampleRate: 16000, channels: 1 }]
      }],
      sync: { version: 2, status: 'complete', referenceStreamId: 'sa', results: { sa: { streamId: 'sa', offsetSeconds: 5.0, status: 'reference', confidence: 1, method: 'reference', manual: false } } },
      edl: { version: 23, edlHash: 'preserve-me' }
    };
    const edlSnap = JSON.stringify(audioProj.edl);

    // 3. Missing model -> partial failure (silence STILL succeeds independently!)
    const partial = await runAudioIntelligence({
      project: audioProj,
      workspaceDir: tmpDir,
      modelPath: path.join(tmpDir, 'missing-model.bin'),
      silenceNoiseDb: -35,
      silenceMinDuration: 0.35
    });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.silence.status, 'ok');
    assert.equal(partial.silence.pauses.length, 1);
    assert.ok(partial.silence.pauses[0].sourceStartSeconds >= 0.9 && partial.silence.pauses[0].sourceStartSeconds <= 1.15);
    assert.ok(partial.silence.pauses[0].durationSeconds >= 1.0 && partial.silence.pauses[0].durationSeconds <= 1.35);
    assert.ok(partial.silence.pauses[0].timelineStartSeconds >= 5.9);
    assert.equal(partial.transcription.status, 'failed');
    assert.match(partial.transcription.error, /not found/i);

    // EDL untouched & sidecar persisted at exact path
    assert.equal(JSON.stringify(audioProj.edl), edlSnap);
    const sidecarStat = await fs.stat(intelligenceFilePath(tmpDir, audioProj.id));
    assert.ok(sidecarStat.size > 100);

    // 4. Invalid tiny model rejected
    const fakeModel = path.join(tmpDir, 'tiny.bin');
    await fs.writeFile(fakeModel, 'bad');
    await assert.rejects(() => assertValidModelFile(fakeModel), err => err instanceof AudioIntelError && err.code === 'MODEL_INVALID');

    // 5. Cancellation cleanly aborts and leaves zero temp whisper files
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => runAudioIntelligence({ project: audioProj, workspaceDir: tmpDir, signal: ac.signal }),
      err => err.code === 'ABORTED'
    );
    const entries = await fs.readdir(path.join(tmpDir, audioProj.id));
    assert.equal(entries.some(n => n.endsWith('.whisper.json') || n.endsWith('.tmp')), false, entries.join(', '));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseWhisperNdjson rejects null/empty/zero-length/beyond-duration entries and reports overlaps', () => {
  const raw = [
    '{"start":0,"end":2000,"text":"First"}',
    '{"start":1972,"end":3000,"text":"Overlap"}',
    '{"start":null,"end":1000,"text":"NullStart"}',
    '{"start":"","end":1000,"text":"EmptyStart"}',
    '{"start":3000,"end":3000,"text":"ZeroLen"}',
    '{"start":12000,"end":14000,"text":"PastEnd"}',
    '{"start":5000,"end":4000,"text":"Reversed"}'
  ].join('\n');

  const parsed = parseWhisperNdjson(raw, {
    sourceId: 'm1',
    streamId: 'a1',
    syncMapping: { aligned: true, offsetSeconds: 2.0 },
    maxDurationSeconds: 10.0
  });
  assert.deepEqual(parsed.segments.map(s => s.text), ['First', 'Overlap']);
  assert.equal(parsed.timestampIssues.length, 1);
  assert.equal(parsed.timestampIssues[0].type, 'overlap');
  assert.equal(parsed.timestampIssues[0].segmentId, 'tr-0002');
  assert.equal(parsed.timestampIssues[0].overlapSeconds, 0.028);
});

test('projectIntelligenceToTimeline does not apply audioSource offset to foreign source/stream segments', () => {
  const project = {
    id: 'p-cross',
    media: [{ id: 'm1', name: 'a.mp4', sizeBytes: 100, durationSeconds: 20, streams: [{ id: 'a1', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false, durationSeconds: 20 }] }],
    sync: { version: 2, status: 'complete', referenceStreamId: 'ref', results: { a1: { streamId: 'a1', offsetSeconds: 25.0, status: 'synchronized', manual: false, confidence: 0.99 } } }
  };
  const intel = {
    schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
    projectId: 'p-cross',
    status: 'complete',
    audioSource: { mediaId: 'm1', mediaName: 'a.mp4', streamId: 'a1', streamIndex: 0, fingerprint: 'fp' },
    transcription: {
      status: 'ok',
      segments: [
        { id: 'tr-1', sourceId: 'm1', streamId: 'a1', text: 'Own', sourceStartSeconds: 1, sourceEndSeconds: 2, durationSeconds: 1, timelineStartSeconds: 1, timelineEndSeconds: 2 },
        { id: 'tr-2', sourceId: 'm2', streamId: 'a2', text: 'Foreign', sourceStartSeconds: 1, sourceEndSeconds: 2, durationSeconds: 1, timelineStartSeconds: 1, timelineEndSeconds: 2 }
      ]
    },
    silence: { status: 'ok', pauses: [], speechIntervals: [] }
  };
  const projected = projectIntelligenceToTimeline(intel, project);
  assert.equal(projected.transcription.segments[0].timelineStartSeconds, 26);
  assert.equal(projected.transcription.segments[1].timelineStartSeconds, null);
  assert.equal(projected.transcription.segments[1].timelineEndSeconds, null);
});

test('runAudioIntelligence preserves prior valid transcription in lastValidTranscription when a re-run fails', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-intel-hist-'));
  try {
    const wavPath = path.join(tmpDir, 'sample.wav');
    await runFfmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=2.0', wavPath]);
    const proj = {
      id: 'proj-hist',
      media: [{ id: 'ma', name: 'sample.wav', path: wavPath, sizeBytes: 1000, durationSeconds: 2.0, streams: [{ id: 'sa', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: true, durationSeconds: 2.0, sampleRate: 16000, channels: 1 }] }],
      sync: { version: 2, status: 'complete', referenceStreamId: 'sa', results: { sa: { streamId: 'sa', offsetSeconds: 0, status: 'reference', confidence: 1, method: 'reference', manual: false } } }
    };
    const dir = path.join(tmpDir, proj.id);
    await fs.mkdir(dir, { recursive: true });
    const seed = {
      schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
      projectId: proj.id,
      status: 'complete',
      analyzedAt: '2027-01-01T00:00:00.000Z',
      audioSource: { mediaId: 'ma', mediaName: 'sample.wav', streamId: 'sa', streamIndex: 0, fingerprint: 'seed' },
      model: { engine: 'ffmpeg-whisper.cpp', file: 'ggml-base.en.bin', language: 'en' },
      transcription: {
        status: 'ok',
        segments: [{ id: 'tr-0001', sourceId: 'ma', streamId: 'sa', text: 'Prior valid line.', sourceStartSeconds: 0, sourceEndSeconds: 1.5, durationSeconds: 1.5, timelineStartSeconds: 0, timelineEndSeconds: 1.5 }]
      },
      silence: { status: 'ok', pauses: [], speechIntervals: [] }
    };
    await fs.writeFile(intelligenceFilePath(tmpDir, proj.id), JSON.stringify(seed));

    const res = await runAudioIntelligence({
      project: proj,
      workspaceDir: tmpDir,
      modelPath: path.join(tmpDir, 'ggml-base.en.bin'), // mismatch triggers failure before FFmpeg whisper
      language: 'hi'
    });
    assert.equal(res.transcription.status, 'failed');
    assert.deepEqual(res.transcription.segments, []);
    assert.equal(res.lastValidTranscription?.transcription?.segments?.[0]?.text, 'Prior valid line.');

    const reloaded = await loadProjectIntelligence(tmpDir, proj);
    assert.equal(reloaded.lastValidTranscription?.transcription?.segments?.length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
