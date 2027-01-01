import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_TOGGLEABLE_FEATURE_IDS,
  SILENCE_DETECTION_FEATURE_ID,
  VISUAL_ANALYSIS_FEATURE_ID,
  WHISPER_TRANSCRIPTION_FEATURE_ID,
  buildFeatureRegistryReport,
  isSilenceDetectionEnabled,
  isVisualAnalysisEnabled,
  isWhisperTranscriptionEnabled
} from '../server/features.mjs';
import {
  loadProjectIntelligence,
  runAudioIntelligence
} from '../server/audio-intel.mjs';
import {
  runVisualIntelligence
} from '../server/visual-intel.mjs';
import {
  INTELLIGENCE_SCHEMA_VERSION,
  intelligenceFilePath,
  saveProjectIntelligence
} from '../server/intelligence-store.mjs';
import { buildNoRecommendationReasons } from '../server/editing-quality.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

test('legacy defaults and explicit boolean settings stay independent across silence, whisper, and visual', () => {
  assert.deepEqual(
    PROJECT_TOGGLEABLE_FEATURE_IDS,
    ['silence-detection', 'whisper-transcription', 'visual-analysis', 'localized-activity']
  );

  // Legacy project omitting `features`
  const legacy = { id: 'leg-1', name: 'Legacy' };
  assert.equal(isSilenceDetectionEnabled(legacy), true);
  assert.equal(isWhisperTranscriptionEnabled(legacy), true);
  assert.equal(isVisualAnalysisEnabled(legacy), true);

  // Non-boolean values fall back safely to default=true
  const malformed = {
    id: 'mal-1',
    features: {
      [SILENCE_DETECTION_FEATURE_ID]: 'no',
      [WHISPER_TRANSCRIPTION_FEATURE_ID]: 0,
      [VISUAL_ANALYSIS_FEATURE_ID]: null
    }
  };
  assert.equal(isSilenceDetectionEnabled(malformed), true);
  assert.equal(isWhisperTranscriptionEnabled(malformed), true);
  assert.equal(isVisualAnalysisEnabled(malformed), true);

  // Disabling one never disables the others
  const whisperOff = { id: 'w-off', features: { [WHISPER_TRANSCRIPTION_FEATURE_ID]: false } };
  assert.equal(isSilenceDetectionEnabled(whisperOff), true);
  assert.equal(isWhisperTranscriptionEnabled(whisperOff), false);
  assert.equal(isVisualAnalysisEnabled(whisperOff), true);

  const visualOff = { id: 'v-off', features: { [VISUAL_ANALYSIS_FEATURE_ID]: false } };
  assert.equal(isSilenceDetectionEnabled(visualOff), true);
  assert.equal(isWhisperTranscriptionEnabled(visualOff), true);
  assert.equal(isVisualAnalysisEnabled(visualOff), false);
});

test('Feature Registry distinguishes enabled, disabled, available, unavailable, and reasons for Whisper and Visual', () => {
  const noModelDeps = { ffmpeg: true, ffprobe: true, 'whisper-model': false, 'browser-executable': true };
  const allDeps = { ffmpeg: true, ffprobe: true, 'whisper-model': true, 'browser-executable': true };
  const noFfmpegDeps = { ffmpeg: false, ffprobe: true, 'whisper-model': true, 'browser-executable': true };

  // Enabled but missing Whisper model -> unavailable (never claims available just because enabled)
  const wMissingModel = buildFeatureRegistryReport({
    project: { id: 'p1', features: { [WHISPER_TRANSCRIPTION_FEATURE_ID]: true } },
    deps: noModelDeps
  }).features.find(f => f.id === WHISPER_TRANSCRIPTION_FEATURE_ID);
  assert.equal(wMissingModel.enabled, true);
  assert.equal(wMissingModel.available, false);
  assert.equal(wMissingModel.ready, false);
  assert.equal(wMissingModel.status, 'unavailable');
  assert.equal(wMissingModel.enabledSource, 'project');
  assert.match(wMissingModel.reason, /Whisper model/i);

  // Disabled AND missing Whisper model -> disabled_and_unavailable
  const wBoth = buildFeatureRegistryReport({
    project: { id: 'p2', features: { [WHISPER_TRANSCRIPTION_FEATURE_ID]: false } },
    deps: noModelDeps
  }).features.find(f => f.id === WHISPER_TRANSCRIPTION_FEATURE_ID);
  assert.equal(wBoth.status, 'disabled_and_unavailable');
  assert.equal(wBoth.enabled, false);
  assert.equal(wBoth.available, false);
  assert.equal(wBoth.ready, false);

  // Disabled with deps present -> disabled with preserved-results message
  const vDisabled = buildFeatureRegistryReport({
    project: { id: 'p3', features: { [VISUAL_ANALYSIS_FEATURE_ID]: false } },
    deps: allDeps
  }).features.find(f => f.id === VISUAL_ANALYSIS_FEATURE_ID);
  assert.equal(vDisabled.status, 'disabled');
  assert.equal(vDisabled.enabled, false);
  assert.equal(vDisabled.available, true);
  assert.equal(vDisabled.ready, false);
  assert.match(vDisabled.reason, /preserved/i);

  // Visual enabled without FFmpeg -> unavailable
  const vNoFfmpeg = buildFeatureRegistryReport({
    project: { id: 'p4' },
    deps: noFfmpegDeps
  }).features.find(f => f.id === VISUAL_ANALYSIS_FEATURE_ID);
  assert.equal(vNoFfmpeg.status, 'unavailable');
  assert.equal(vNoFfmpeg.enabled, true);
  assert.equal(vNoFfmpeg.available, false);
  assert.equal(vNoFfmpeg.enabledSource, 'default');
  assert.match(vNoFfmpeg.reason, /FFmpeg/i);

  // Recommendation reasons report disabled Whisper and Visual honestly
  const reasons = buildNoRecommendationReasons({
    understanding: { audioEvents: [], freezes: [], blacks: [], captions: [] },
    project: { sync: { results: {} } },
    thresholds: {},
    silenceEnabled: true,
    whisperEnabled: false,
    visualEnabled: false
  });
  assert.ok(reasons.some(r => /Visual analysis is disabled/i.test(r)));
  assert.ok(reasons.some(r => /Whisper transcription is disabled/i.test(r)));
});

test('combined audio lifecycle covers all 4 combinations and preserves historical results verbatim', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-intel-lifecycle-'));
  try {
    const wavPath = path.join(tmpDir, 'sample.wav');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=0.9',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
      '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
      '-map', '[a]', '-ar', '16000', '-ac', '1', wavPath
    ]);

    const projectId = 'proj-audio-combos';
    const baseProject = {
      id: projectId,
      name: 'Audio Combos',
      media: [
        {
          id: 'm1',
          name: 'sample.wav',
          path: wavPath,
          sizeBytes: 1000,
          durationSeconds: 2.1,
          streams: [
            { id: 's1', streamIndex: 0, type: 'audio', category: 'audio', priority: 'primary', enabled: true, durationSeconds: 2.1 }
          ]
        }
      ],
      sync: { referenceStreamId: 's1', results: { s1: { status: 'reference', offsetSeconds: 0, confidence: 1 } } }
    };

    const historicalTranscript = {
      status: 'ok',
      error: null,
      wordTimestampsSupported: false,
      timestampPrecision: 'milliseconds (segment-level)',
      segments: [
        {
          id: 'tr-0001',
          sourceId: 'm1',
          streamId: 's1',
          text: 'Historical transcript line.',
          sourceStartSeconds: 0,
          sourceEndSeconds: 0.6,
          durationSeconds: 0.6,
          timelineStartSeconds: 0,
          timelineEndSeconds: 0.6
        }
      ]
    };
    const historicalModel = {
      engine: 'ffmpeg-whisper.cpp',
      file: 'ggml-base.en.bin',
      path: 'C:/models/ggml-base.en.bin',
      language: 'en',
      useGpu: false,
      queueSeconds: 15,
      maxLen: 0
    };
    const historicalSilence = {
      status: 'ok',
      error: null,
      noiseThresholdDb: -35,
      minDurationSeconds: 0.35,
      pauses: [
        {
          id: 'pause-0001',
          sourceId: 'm1',
          streamId: 's1',
          sourceStartSeconds: 0.6,
          sourceEndSeconds: 1.5,
          durationSeconds: 0.9,
          timelineStartSeconds: 0.6,
          timelineEndSeconds: 1.5
        }
      ],
      speechIntervals: []
    };

    await saveProjectIntelligence(tmpDir, projectId, {
      schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
      projectId,
      status: 'complete',
      audioSource: { mediaId: 'm1', streamId: 's1', streamIndex: 0 },
      model: historicalModel,
      transcription: historicalTranscript,
      silence: historicalSilence
    });

    const missingModel = path.join(tmpDir, 'nonexistent-model.bin');

    // 1. Both disabled -> rejected 403 FEATURE_DISABLED and sidecar untouched
    const rawBeforeBothOff = await fs.readFile(intelligenceFilePath(tmpDir, projectId), 'utf8');
    const bothOff = {
      ...baseProject,
      features: { [SILENCE_DETECTION_FEATURE_ID]: false, [WHISPER_TRANSCRIPTION_FEATURE_ID]: false }
    };
    await assert.rejects(
      () => runAudioIntelligence({ project: bothOff, workspaceDir: tmpDir, modelPath: missingModel }),
      err => err.code === 'FEATURE_DISABLED' && err.statusCode === 403
    );
    assert.equal(await fs.readFile(intelligenceFilePath(tmpDir, projectId), 'utf8'), rawBeforeBothOff);

    // 2. Whisper disabled + Silence enabled -> runs silence detection & preserves historical transcript + model
    const whisperOff = {
      ...baseProject,
      features: { [SILENCE_DETECTION_FEATURE_ID]: true, [WHISPER_TRANSCRIPTION_FEATURE_ID]: false }
    };
    // Explicit silence-only skip targeting disabled Whisper -> rejected 403
    await assert.rejects(
      () => runAudioIntelligence({ project: whisperOff, workspaceDir: tmpDir, skipSilence: true, modelPath: missingModel }),
      err => err.code === 'FEATURE_DISABLED' && err.statusCode === 403
    );
    const resWhisperOff = await runAudioIntelligence({ project: whisperOff, workspaceDir: tmpDir, modelPath: missingModel });
    assert.equal(resWhisperOff.status, 'complete');
    assert.equal(resWhisperOff.silence.status, 'ok');
    assert.ok(resWhisperOff.silence.pauses.length >= 1, 'silence detection should still run when Whisper is disabled');
    assert.deepEqual(resWhisperOff.transcription.segments, historicalTranscript.segments);
    assert.deepEqual(resWhisperOff.model, historicalModel);

    // 3. Silence disabled + Whisper enabled -> skips silence (preserving historical pauses) & attempts Whisper phase
    const silenceOff = {
      ...baseProject,
      features: { [SILENCE_DETECTION_FEATURE_ID]: false, [WHISPER_TRANSCRIPTION_FEATURE_ID]: true }
    };
    const resSilenceOff = await runAudioIntelligence({ project: silenceOff, workspaceDir: tmpDir, modelPath: missingModel });
    assert.equal(resSilenceOff.status, 'partial');
    assert.equal(resSilenceOff.transcription.status, 'failed');
    assert.match(resSilenceOff.transcription.error, /Whisper model not found/i);
    assert.deepEqual(resSilenceOff.silence.pauses, historicalSilence.pauses);

    // 4. Re-enable both -> silence succeeds again and missing model fails only transcription phase
    const bothOn = {
      ...baseProject,
      features: { [SILENCE_DETECTION_FEATURE_ID]: true, [WHISPER_TRANSCRIPTION_FEATURE_ID]: true }
    };
    const resBothOn = await runAudioIntelligence({ project: bothOn, workspaceDir: tmpDir, modelPath: missingModel });
    assert.equal(resBothOn.status, 'partial');
    assert.equal(resBothOn.silence.status, 'ok');
    assert.equal(resBothOn.transcription.status, 'failed');
    assert.match(resBothOn.transcription.error, /Whisper model not found/i);

    const reloaded = await loadProjectIntelligence(tmpDir, bothOn);
    assert.ok(reloaded.silence.pauses.length >= 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('visual-analysis disabled blocks execution, preserves historical visual data, and re-enables cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-visual-lifecycle-'));
  try {
    const vidPath = path.join(tmpDir, 'clip.mp4');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=0.6:r=10',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=0.6:r=10',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vidPath
    ]);

    const projectId = 'proj-vis-life';
    const project = {
      id: projectId,
      name: 'Visual Lifecycle',
      media: [
        {
          id: 'mv1',
          name: 'clip.mp4',
          path: vidPath,
          sizeBytes: 2000,
          durationSeconds: 1.2,
          streams: [
            { id: 'sv1', streamIndex: 0, type: 'video', category: 'screen', priority: 'primary', enabled: true, durationSeconds: 1.2, width: 320, height: 180 }
          ]
        }
      ],
      sync: { referenceStreamId: 'sv1', results: { sv1: { status: 'reference', offsetSeconds: 0, confidence: 1 } } }
    };

    // Run enabled first
    const first = await runVisualIntelligence({ project, workspaceDir: tmpDir, extractKeyframes: false });
    assert.equal(first.visualAnalysis.status, 'complete');
    const savedBefore = await fs.readFile(intelligenceFilePath(tmpDir, projectId), 'utf8');

    // Disable -> rejected with 403 FEATURE_DISABLED and sidecar untouched byte-for-byte
    const disabledProj = { ...project, features: { [VISUAL_ANALYSIS_FEATURE_ID]: false } };
    await assert.rejects(
      () => runVisualIntelligence({ project: disabledProj, workspaceDir: tmpDir, extractKeyframes: false }),
      err => err.code === 'FEATURE_DISABLED' && err.statusCode === 403
    );
    assert.equal(await fs.readFile(intelligenceFilePath(tmpDir, projectId), 'utf8'), savedBefore);

    // Re-enable -> runs cleanly again
    const reenabledProj = { ...project, features: { [VISUAL_ANALYSIS_FEATURE_ID]: true } };
    const second = await runVisualIntelligence({ project: reenabledProj, workspaceDir: tmpDir, extractKeyframes: false });
    assert.equal(second.visualAnalysis.status, 'complete');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: PATCH /api/features/:id validates, isolates keys, and enforces disabled visual/whisper gates', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-lifecycle-api-'));
  const port = 4496;
  const baseUrl = `http://127.0.0.1:${port}`;
  let srv = null;

  try {
    const projectFile = path.join(tmpWs, 'project.json');
    await fs.writeFile(
      projectFile,
      JSON.stringify({ id: 'api-life', name: 'API Lifecycle', description: 'Keep me', media: [], deliverables: [] }, null, 2),
      'utf8'
    );

    srv = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPILOT_TEST_MODE: '1',
        FRAMEPILOT_WORKSPACE_DIR: tmpWs,
        PORT: String(port)
      },
      stdio: 'ignore'
    });
    await waitForServer(baseUrl);

    // Unknown and non-toggleable feature IDs rejected with 404
    const unknownRes = await fetch(`${baseUrl}/api/features/not-a-feature`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(unknownRes.status, 404);
    assert.equal((await unknownRes.json()).code, 'FEATURE_NOT_TOGGLEABLE');

    const nonToggleRes = await fetch(`${baseUrl}/api/features/captions`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(nonToggleRes.status, 404);

    // Malformed boolean rejected with 400
    const badBoolRes = await fetch(`${baseUrl}/api/features/visual-analysis`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'false' })
    });
    assert.equal(badBoolRes.status, 400);
    assert.equal((await badBoolRes.json()).code, 'INVALID_FEATURE_CONFIG');

    // Disable visual-analysis -> blocks POST /api/intelligence/visual/run with 403
    const patchVis = await fetch(`${baseUrl}/api/features/visual-analysis`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(patchVis.status, 200);
    const visBody = await patchVis.json();
    assert.equal(visBody.feature.id, VISUAL_ANALYSIS_FEATURE_ID);
    assert.equal(visBody.feature.enabled, false);
    assert.equal(visBody.features.find(f => f.id === SILENCE_DETECTION_FEATURE_ID).enabled, true);
    assert.equal(visBody.features.find(f => f.id === WHISPER_TRANSCRIPTION_FEATURE_ID).enabled, true);

    const blockedVis = await fetch(`${baseUrl}/api/intelligence/visual/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(blockedVis.status, 403);
    const blockedVisBody = await blockedVis.json();
    assert.equal(blockedVisBody.code, 'FEATURE_DISABLED');
    assert.equal(blockedVisBody.featureId, VISUAL_ANALYSIS_FEATURE_ID);

    // Disable whisper-transcription -> preserves visual-analysis=false and description
    const patchWhisper = await fetch(`${baseUrl}/api/features/whisper-transcription`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(patchWhisper.status, 200);
    const stored = JSON.parse(await fs.readFile(projectFile, 'utf8'));
    assert.equal(stored.description, 'Keep me');
    assert.equal(stored.features[VISUAL_ANALYSIS_FEATURE_ID], false);
    assert.equal(stored.features[WHISPER_TRANSCRIPTION_FEATURE_ID], false);

    // Explicit Whisper-only run rejected 403
    const blockedWhisper = await fetch(`${baseUrl}/api/intelligence/audio/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skipSilence: true })
    });
    assert.equal(blockedWhisper.status, 403);
    const blockedWhisperBody = await blockedWhisper.json();
    assert.equal(blockedWhisperBody.code, 'FEATURE_DISABLED');
    assert.equal(blockedWhisperBody.featureId, WHISPER_TRANSCRIPTION_FEATURE_ID);

    // Disable silence too -> combined POST /api/intelligence/audio/run rejected 403
    await fetch(`${baseUrl}/api/features/silence-detection`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    const blockedBoth = await fetch(`${baseUrl}/api/intelligence/audio/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(blockedBoth.status, 403);
    assert.equal((await blockedBoth.json()).code, 'FEATURE_DISABLED');

    // Re-enable visual-analysis -> POST /api/intelligence/visual/run succeeds with 202
    await fetch(`${baseUrl}/api/features/visual-analysis`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    const okVis = await fetch(`${baseUrl}/api/intelligence/visual/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(okVis.status, 202);
  } finally {
    if (srv && !srv.killed) srv.kill();
    await new Promise(r => setTimeout(r, 200));
    await fs.rm(tmpWs, { recursive: true, force: true }).catch(() => {});
  }
});
