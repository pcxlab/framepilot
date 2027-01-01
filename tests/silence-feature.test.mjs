import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isSilenceDetectionEnabled,
  loadProjectIntelligence,
  runAudioIntelligence
} from '../server/audio-intel.mjs';
import { buildFeatureRegistryReport } from '../server/features.mjs';
import { buildNoRecommendationReasons } from '../server/editing-quality.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { if (err.length < 4096) err += c; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(err || `exit ${code}`)));
  });
}

async function makeTestAudio(filePath) {
  // 1s tone + 1.5s silence + 1s tone
  await runFfmpeg([
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=48000:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000',
    '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
    '-map', '[a]',
    '-c:a', 'aac',
    filePath
  ]);
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch { /* retrying */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`Isolated server did not start at ${baseUrl}`);
}

test('isSilenceDetectionEnabled preserves backward-compatible default=true and reflects explicit boolean settings', () => {
  assert.equal(isSilenceDetectionEnabled(null), true);
  assert.equal(isSilenceDetectionEnabled({ id: 'legacy' }), true);
  assert.equal(isSilenceDetectionEnabled({ id: 'empty', features: {} }), true);
  assert.equal(isSilenceDetectionEnabled({ id: 'on', features: { 'silence-detection': true } }), true);
  assert.equal(isSilenceDetectionEnabled({ id: 'off', features: { 'silence-detection': false } }), false);
});

test('Feature Registry reports silence-detection enabled/disabled/unavailable accurately and stays independent of Whisper model', () => {
  const baseDeps = { ffmpeg: true, ffprobe: true, 'whisper-model': false, 'browser-executable': false };

  // Missing Whisper model does NOT make silence-detection unavailable
  const defaultEntry = buildFeatureRegistryReport({ project: { id: 'p1' }, env: {}, deps: baseDeps })
    .features.find(f => f.id === 'silence-detection');
  assert.equal(defaultEntry.enabled, true);
  assert.equal(defaultEntry.available, true);
  assert.equal(defaultEntry.ready, true);
  assert.equal(defaultEntry.status, 'ready');
  assert.equal(defaultEntry.enabledSource, 'default');
  assert.deepEqual(defaultEntry.dependencies.map(d => d.id), ['ffmpeg']);

  // Explicitly disabled
  const disabledEntry = buildFeatureRegistryReport({
    project: { id: 'p1', features: { 'silence-detection': false } },
    env: {},
    deps: baseDeps
  }).features.find(f => f.id === 'silence-detection');
  assert.equal(disabledEntry.enabled, false);
  assert.equal(disabledEntry.available, true);
  assert.equal(disabledEntry.ready, false);
  assert.equal(disabledEntry.status, 'disabled');
  assert.equal(disabledEntry.enabledSource, 'project');

  // Missing FFmpeg marks unavailable without breaking unrelated pure-JS core features
  const noFfmpegReport = buildFeatureRegistryReport({
    project: { id: 'p1', features: { 'silence-detection': true } },
    env: {},
    deps: { ffmpeg: false, ffprobe: true, 'whisper-model': true, 'browser-executable': true }
  });
  const noFfmpegSilence = noFfmpegReport.features.find(f => f.id === 'silence-detection');
  assert.equal(noFfmpegSilence.enabled, true);
  assert.equal(noFfmpegSilence.available, false);
  assert.equal(noFfmpegSilence.ready, false);
  assert.equal(noFfmpegSilence.status, 'unavailable');
  assert.equal(noFfmpegReport.features.find(f => f.id === 'edl-planning').ready, true);
  assert.equal(noFfmpegReport.features.find(f => f.id === 'audit-log').ready, true);

  // noRecommendationReasons explicitly distinguishes disabled state from clean scan
  const reasons = buildNoRecommendationReasons({ understanding: { audioEvents: [], freezes: [], blacks: [], captions: [] }, project: {}, silenceEnabled: false });
  assert.ok(reasons.some(r => /Silence detection is disabled/i.test(r)));
});

test('full isolated lifecycle: run enabled -> disable -> block silence-only -> preserve history -> composite skips silence -> re-enable runs fresh', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-silence-pilot-'));
  try {
    const audioPath = path.join(tmpDir, 'sample.m4a');
    await makeTestAudio(audioPath);

    const project = {
      id: 'silence-proj',
      name: 'Silence Pilot',
      media: [
        {
          id: 'm1', name: 'sample.m4a', path: audioPath, sizeBytes: 1000, durationSeconds: 3.5,
          streams: [
            { id: 'a1', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', durationSeconds: 3.5, sampleRate: 48000, channels: 1 }
          ]
        }
      ],
      sync: { version: 2, status: 'complete', referenceStreamId: 'a1', results: { a1: { streamId: 'a1', offsetSeconds: 0, status: 'reference', verificationState: 'reference' } } },
      edl: { version: 1, edlHash: 'preserve-me' }
    };
    const edlSnap = JSON.stringify(project.edl);
    const syncSnap = JSON.stringify(project.sync);

    // 1. Default enabled: real silencedetect finds the 1.5s pause
    const first = await runAudioIntelligence({ project, workspaceDir: tmpDir, skipTranscription: true });
    assert.equal(first.silence.status, 'ok');
    assert.ok(first.silence.pauses.length >= 1, 'expected detected pause in sample');
    const savedSilenceSnap = JSON.stringify(first.silence);

    // 2. Disable feature
    project.features = { 'silence-detection': false };

    // Direct silence-only call blocked at service boundary with 403 FEATURE_DISABLED
    await assert.rejects(
      () => runAudioIntelligence({ project, workspaceDir: tmpDir, skipTranscription: true }),
      err => err.statusCode === 403 && err.code === 'FEATURE_DISABLED'
    );

    // Historical results stay byte-for-byte intact on disk!
    const afterBlocked = await loadProjectIntelligence(tmpDir, project);
    assert.equal(JSON.stringify(afterBlocked.silence), savedSilenceSnap);

    // Composite call (transcription enabled, missing model) skips silencedetect AND preserves historical silence!
    const composite = await runAudioIntelligence({
      project,
      workspaceDir: tmpDir,
      modelPath: path.join(tmpDir, 'nonexistent-model.bin')
    });
    assert.equal(composite.transcription.status, 'failed'); // model missing, independent
    assert.equal(JSON.stringify(composite.silence), savedSilenceSnap); // old silence preserved untouched!

    // 3. Re-enable preserves old results until explicitly re-run, and permits fresh scan
    project.features = { 'silence-detection': true };
    const beforeRerun = await loadProjectIntelligence(tmpDir, project);
    assert.equal(JSON.stringify(beforeRerun.silence), savedSilenceSnap);
    const fresh = await runAudioIntelligence({ project, workspaceDir: tmpDir, skipTranscription: true });
    assert.equal(fresh.silence.status, 'ok');
    assert.ok(fresh.silence.pauses.length >= 1);

    // EDL and sync strictly untouched throughout
    assert.equal(JSON.stringify(project.edl), edlSnap);
    assert.equal(JSON.stringify(project.sync), syncSnap);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: PATCH /api/features/silence-detection validates, persists, isolates, and blocks disabled silence-only runs', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-silence-http-'));
  const port = 4494;
  const baseUrl = `http://127.0.0.1:${port}`;
  let srv = null;

  try {
    const projectFile = path.join(tmpWs, 'project.json');
    const seed = {
      id: 'sil-http',
      name: 'Silence HTTP Test',
      description: 'Keep intact',
      media: [],
      deliverables: []
    };
    await fs.writeFile(projectFile, JSON.stringify(seed, null, 2), 'utf8');

    srv = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPILOT_TEST_MODE: '1',
        FRAMEPILOT_WORKSPACE_DIR: tmpWs,
        PORT: String(port)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    await waitForHealth(baseUrl);

    // Invalid body rejected
    const badRes = await fetch(`${baseUrl}/api/features/silence-detection`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'nope' })
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).code, 'INVALID_FEATURE_CONFIG');

    // Disable via API
    const offRes = await fetch(`${baseUrl}/api/features/silence-detection`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(offRes.status, 200);
    const offBody = await offRes.json();
    assert.equal(offBody.feature.enabled, false);
    assert.equal(offBody.feature.status, 'disabled');
    assert.equal(offBody.feature.enabledSource, 'project');

    // Confirm persisted project kept unrelated fields intact
    const saved = JSON.parse(await fs.readFile(projectFile, 'utf8'));
    assert.equal(saved.name, 'Silence HTTP Test');
    assert.equal(saved.description, 'Keep intact');
    assert.equal(saved.features['silence-detection'], false);

    // GET /api/features reflects disabled state
    const featRes = await fetch(`${baseUrl}/api/features`);
    const featText = await featRes.text();
    const featBody = JSON.parse(featText);
    assert.equal(featBody.features.find(f => f.id === 'silence-detection').enabled, false);
    assert.ok(!featText.includes(tmpWs), 'must not expose filesystem paths');

    // POST /api/intelligence/audio/run (silence-only) blocked cleanly with 403 FEATURE_DISABLED
    const blockedRes = await fetch(`${baseUrl}/api/intelligence/audio/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skipTranscription: true })
    });
    assert.equal(blockedRes.status, 403);
    const blockedText = await blockedRes.text();
    const blockedBody = JSON.parse(blockedText);
    assert.equal(blockedBody.code, 'FEATURE_DISABLED');
    assert.equal(blockedBody.featureId, 'silence-detection');
    assert.ok(!blockedText.includes(tmpWs), 'must not expose filesystem paths');

    // Unrelated visual intelligence route is NOT blocked by disabled silence-detection!
    const visRes = await fetch(`${baseUrl}/api/intelligence/visual/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(visRes.status, 202);
    // Allow brief settle
    await new Promise(r => setTimeout(r, 200));

    // Re-enable via API
    const onRes = await fetch(`${baseUrl}/api/features/silence-detection`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(onRes.status, 200);
    assert.equal((await onRes.json()).feature.enabled, true);
  } finally {
    if (srv && srv.exitCode === null) {
      const done = new Promise(r => srv.once('close', r));
      srv.kill('SIGTERM');
      await Promise.race([done, new Promise(r => setTimeout(r, 4000))]);
      if (srv.exitCode === null) srv.kill('SIGKILL');
    }
    await fs.rm(tmpWs, { recursive: true, force: true });
  }
});
