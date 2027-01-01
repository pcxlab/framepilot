import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAudioIntelligence } from '../server/audio-intel.mjs';
import { runVisualIntelligence } from '../server/visual-intel.mjs';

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

async function waitForJobSettled(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${baseUrl}/api/intelligence/status`);
    const body = await r.json();
    if (!body.activeJob || body.activeJob.status !== 'running') return body.activeJob;
    await new Promise(res => setTimeout(res, 100));
  }
  throw new Error(`Intelligence job did not settle within ${timeoutMs}ms`);
}

test('audio progress emits indeterminate/null for missing, zero, or invalid durations and never fabricates 5%/20%', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-prog-audio-dur-'));
  try {
    const wavPath = path.join(tmpDir, 'tone.wav');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.8',
      '-ar', '16000', '-ac', '1', wavPath
    ]);

    const missingModel = path.join(tmpDir, 'missing.bin');

    for (const badDur of [null, 0, -5, Number.NaN]) {
      const events = [];
      const project = {
        id: `p-dur-${String(badDur)}`,
        name: 'Bad Duration',
        media: [
          {
            id: 'm1',
            name: 'tone.wav',
            path: wavPath,
            sizeBytes: 1000,
            durationSeconds: badDur,
            streams: [
              { id: 's1', streamIndex: 0, type: 'audio', category: 'audio', priority: 'primary', enabled: true, durationSeconds: badDur }
            ]
          }
        ]
      };

      const doc = await runAudioIntelligence({
        project,
        workspaceDir: tmpDir,
        modelPath: missingModel,
        onProgress: ev => events.push(ev)
      });

      assert.equal(doc.status, 'partial');
      assert.equal(doc.silence.status, 'ok');
      assert.equal(doc.transcription.status, 'failed');

      const silenceEvents = events.filter(e => e.phase === 'silence');
      assert.ok(silenceEvents.length >= 1);
      for (const ev of silenceEvents) {
        assert.equal(ev.progressMode, 'indeterminate');
        assert.equal(ev.percent, null);
        assert.equal(ev.totalDurationSeconds, null);
        assert.equal(ev.sourceName, 'tone.wav');
      }

      const transEvents = events.filter(e => e.phase === 'transcribing');
      assert.ok(transEvents.length >= 1);
      for (const ev of transEvents) {
        assert.equal(ev.progressMode, 'indeterminate');
        assert.equal(ev.percent, null);
        assert.equal(ev.sourceName, 'tone.wav');
      }

      // Never fabricated 5% or 20% at any point
      assert.ok(!events.some(e => e.percent === 5 || e.percent === 20));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('audio silence-only, whisper-only, and combined runs emit honest phase progress and never emit 100% on failure', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-prog-audio-modes-'));
  try {
    const wavPath = path.join(tmpDir, 'speech.wav');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
      '-ar', '16000', '-ac', '1', wavPath
    ]);
    const missingModel = path.join(tmpDir, 'missing.bin');
    const baseProj = {
      id: 'p-modes',
      name: 'Audio Modes',
      media: [
        {
          id: 'm1',
          name: 'speech.wav',
          path: wavPath,
          sizeBytes: 1000,
          durationSeconds: 0.6,
          streams: [
            { id: 's1', streamIndex: 0, type: 'audio', category: 'audio', priority: 'primary', enabled: true, durationSeconds: 0.6 }
          ]
        }
      ]
    };

    // Silence-only: first silence event is indeterminate/null, no transcribing event, ends with complete/100
    const silEvents = [];
    const silDoc = await runAudioIntelligence({
      project: baseProj,
      workspaceDir: tmpDir,
      skipTranscription: true,
      onProgress: ev => silEvents.push(ev)
    });
    assert.equal(silDoc.status, 'complete');
    assert.equal(silEvents[0].phase, 'silence');
    assert.equal(silEvents[0].progressMode, 'indeterminate');
    assert.equal(silEvents[0].percent, null);
    assert.equal(silEvents[0].sourceName, 'speech.wav');
    assert.ok(!silEvents.some(e => e.phase === 'transcribing'));
    assert.equal(silEvents[silEvents.length - 1].phase, 'complete');
    assert.equal(silEvents[silEvents.length - 1].percent, 100);

    // Whisper-only failure on fresh project (no prior silence): status failed, no fabricated 20%, NEVER emits 100%
    const whEvents = [];
    const whDoc = await runAudioIntelligence({
      project: { ...baseProj, id: 'p-whisper-fail' },
      workspaceDir: tmpDir,
      skipSilence: true,
      modelPath: missingModel,
      onProgress: ev => whEvents.push(ev)
    });
    assert.equal(whDoc.status, 'failed');
    assert.ok(!whEvents.some(e => e.phase === 'silence'));
    assert.equal(whEvents[0].phase, 'transcribing');
    assert.equal(whEvents[0].progressMode, 'indeterminate');
    assert.equal(whEvents[0].percent, null);
    assert.ok(!whEvents.some(e => e.percent === 100), 'failed run must never emit 100%');

    // Whisper-only failure WITH preserved prior silence: doc stays 'partial' (history preserved), NEVER emits 100%
    const whPreservedEvents = [];
    const whPreservedDoc = await runAudioIntelligence({
      project: baseProj,
      workspaceDir: tmpDir,
      skipSilence: true,
      modelPath: missingModel,
      onProgress: ev => whPreservedEvents.push(ev)
    });
    assert.equal(whPreservedDoc.status, 'partial');
    assert.equal(whPreservedDoc.silence.status, 'ok');
    assert.equal(whPreservedDoc.transcription.status, 'failed');
    assert.ok(!whPreservedEvents.some(e => e.percent === 100), 'all-active-failed run must never emit 100%');

    // Combined run: silence succeeds, Whisper fails -> partial, resets to indeterminate between phases
    const comboEvents = [];
    const comboDoc = await runAudioIntelligence({
      project: baseProj,
      workspaceDir: tmpDir,
      modelPath: missingModel,
      onProgress: ev => comboEvents.push(ev)
    });
    assert.equal(comboDoc.status, 'partial');
    const firstTrans = comboEvents.find(e => e.phase === 'transcribing');
    assert.ok(firstTrans);
    assert.equal(firstTrans.progressMode, 'indeterminate');
    assert.equal(firstTrans.percent, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('visual progress emits sourceName, indeterminate before work, and never emits 100% on failure', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-prog-visual-'));
  try {
    const vidPath = path.join(tmpDir, 'clip.mp4');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=0.6:r=10',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=0.6:r=10',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vidPath
    ]);

    const events = [];
    const doc = await runVisualIntelligence({
      project: {
        id: 'p-vis-ok',
        name: 'Visual OK',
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
        ]
      },
      workspaceDir: tmpDir,
      extractKeyframes: true,
      onProgress: ev => events.push(ev)
    });
    assert.equal(doc.visualAnalysis.status, 'complete');
    assert.equal(events[0].phase, 'analyzing');
    assert.equal(events[0].progressMode, 'indeterminate');
    assert.equal(events[0].percent, null);
    assert.equal(events[0].sourceName, 'clip.mp4');

    const kfStart = events.find(e => e.phase === 'keyframes');
    assert.ok(kfStart);
    assert.equal(kfStart.progressMode, 'indeterminate');
    assert.equal(kfStart.percent, null);
    assert.equal(kfStart.sourceName, 'clip.mp4');
    assert.ok(events.some(e => e.phase === 'keyframes' && e.progressMode === 'determinate' && e.percent > 0));

    // Failing visual source (missing path) -> status failed, never emits 100%
    const failEvents = [];
    const failDoc = await runVisualIntelligence({
      project: {
        id: 'p-vis-fail',
        name: 'Visual Fail',
        media: [
          {
            id: 'mv2',
            name: 'gone.mp4',
            path: path.join(tmpDir, 'does-not-exist.mp4'),
            sizeBytes: 2000,
            durationSeconds: 1.2,
            streams: [
              { id: 'sv2', streamIndex: 0, type: 'video', category: 'screen', priority: 'primary', enabled: true, durationSeconds: 1.2, width: 320, height: 180 }
            ]
          }
        ]
      },
      workspaceDir: tmpDir,
      extractKeyframes: false,
      onProgress: ev => failEvents.push(ev)
    });
    assert.equal(failDoc.visualAnalysis.status, 'failed');
    assert.ok(!failEvents.some(e => e.percent === 100), 'failed visual run must never emit 100%');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: truthful partial warningSummary, visual sourceName, cancel wording, and strict cross-project status isolation', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-prog-api-'));
  const port = 4499;
  const baseUrl = `http://127.0.0.1:${port}`;
  let srv = null;

  try {
    const wavPath = path.join(tmpWs, 'sample.wav');
    const vidPath = path.join(tmpWs, 'long-test.mp4');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
      '-ar', '16000', '-ac', '1', wavPath
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', vidPath
    ]);

    const projA = {
      id: 'proj-alpha',
      name: 'Alpha Secret Name',
      media: [
        {
          id: 'ma',
          name: 'sample.wav',
          path: wavPath,
          sizeBytes: 1000,
          durationSeconds: 0.6,
          streams: [
            { id: 'sa', streamIndex: 0, type: 'audio', category: 'audio', priority: 'primary', enabled: true, durationSeconds: 0.6 }
          ]
        },
        {
          id: 'mv',
          name: 'long-test.mp4',
          path: vidPath,
          sizeBytes: 50000,
          durationSeconds: 6,
          streams: [
            { id: 'sv', streamIndex: 0, type: 'video', category: 'screen', priority: 'primary', enabled: true, durationSeconds: 6, width: 640, height: 360 }
          ]
        }
      ],
      deliverables: []
    };
    const projB = { id: 'proj-beta', name: 'Beta Project', media: [], deliverables: [] };

    await fs.mkdir(path.join(tmpWs, 'projects'), { recursive: true });
    await fs.writeFile(path.join(tmpWs, 'projects', `${projA.id}.json`), JSON.stringify(projA, null, 2), 'utf8');
    await fs.writeFile(path.join(tmpWs, 'projects', `${projB.id}.json`), JSON.stringify(projB, null, 2), 'utf8');
    await fs.writeFile(path.join(tmpWs, 'project.json'), JSON.stringify(projA, null, 2), 'utf8');

    srv = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPILOT_TEST_MODE: '1',
        FRAMEPILOT_WORKSPACE_DIR: tmpWs,
        WHISPER_MODEL_PATH: path.join(tmpWs, 'no-such-model.bin'),
        PORT: String(port)
      },
      stdio: 'ignore'
    });
    await waitForServer(baseUrl);

    // Cancel with no active job uses neutral wording (not "audio")
    const cancelIdleRes = await fetch(`${baseUrl}/api/intelligence/cancel`, { method: 'POST' });
    assert.equal(cancelIdleRes.status, 409);
    const cancelIdleBody = await cancelIdleRes.json();
    assert.equal(cancelIdleBody.error, 'No intelligence job is currently running.');
    assert.ok(!/audio/i.test(cancelIdleBody.error));

    // Whisper-only failure via HTTP API -> status failed, percent null (never 100%)
    const failRunRes = await fetch(`${baseUrl}/api/intelligence/audio/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skipSilence: true })
    });
    assert.equal(failRunRes.status, 202);
    const failSnap = (await failRunRes.json()).job;
    assert.equal(failSnap.progressMode, 'indeterminate');
    assert.equal(failSnap.percent, null);
    assert.deepEqual(failSnap.activeComponents, ['whisper-transcription']);

    const failSettled = await waitForJobSettled(baseUrl);
    assert.equal(failSettled.status, 'failed');
    assert.equal(failSettled.percent, null);
    assert.equal(failSettled.progressMode, 'indeterminate');
    assert.equal(failSettled.sourceName, 'sample.wav');
    assert.match(failSettled.error, /Whisper model not found/i);

    // Combined run with missing model -> partial outcome surfaces warningSummary
    const partialRes = await fetch(`${baseUrl}/api/intelligence/audio/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(partialRes.status, 202);
    const partialSnap = (await partialRes.json()).job;
    assert.deepEqual(partialSnap.activeComponents, ['silence-detection', 'whisper-transcription']);

    const partialSettled = await waitForJobSettled(baseUrl);
    assert.equal(partialSettled.intelligenceStatus, 'partial');
    assert.equal(partialSettled.status, 'completed');
    assert.equal(partialSettled.percent, 100);
    assert.ok(typeof partialSettled.warningSummary === 'string' && partialSettled.warningSummary.length > 0);
    assert.match(partialSettled.warningSummary, /whisper-transcription failed/i);

    // Start visual job on Alpha, check sourceName survives, then switch to Beta and verify privacy
    const visRunRes = await fetch(`${baseUrl}/api/intelligence/visual/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ extractKeyframes: false })
    });
    assert.equal(visRunRes.status, 202);
    const visSnap = (await visRunRes.json()).job;
    assert.equal(visSnap.progressMode, 'indeterminate');
    assert.equal(visSnap.percent, null);
    assert.deepEqual(visSnap.activeComponents, ['visual-analysis']);

    // Poll briefly to capture running visual status on Alpha
    const alphaVisSt = await (await fetch(`${baseUrl}/api/intelligence/visual/status`)).json();
    assert.equal(alphaVisSt.busyOtherProject, false);
    if (alphaVisSt.activeJob) {
      assert.equal(alphaVisSt.activeJob.projectId, projA.id);
    }

    // Switch active project to Beta while Alpha job is running (or finished)
    const openBetaRes = await fetch(`${baseUrl}/api/projects/${projB.id}/open`, { method: 'POST' });
    assert.equal(openBetaRes.status, 200);

    const betaAudioSt = await (await fetch(`${baseUrl}/api/intelligence/status`)).json();
    const betaVisSt = await (await fetch(`${baseUrl}/api/intelligence/visual/status`)).json();
    assert.equal(betaAudioSt.activeJob, null);
    assert.equal(betaVisSt.activeJob, null);

    // Regardless of whether Alpha finished very fast, Alpha's metadata MUST NEVER appear on Beta!
    const serializedBeta = JSON.stringify({ betaAudioSt, betaVisSt });
    assert.ok(!serializedBeta.includes('proj-alpha'));
    assert.ok(!serializedBeta.includes('long-test.mp4'));
    assert.ok(!serializedBeta.includes('sample.wav'));

    // If Alpha was still running when queried, busyOtherProject must be true and 409 must not leak details
    if (betaAudioSt.busyOtherProject) {
      assert.equal(betaVisSt.busyOtherProject, true);
      const dupRes = await fetch(`${baseUrl}/api/intelligence/visual/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      });
      assert.equal(dupRes.status, 409);
      const dupBody = await dupRes.json();
      assert.equal(dupBody.activeJob, null);
      assert.equal(dupBody.busyOtherProject, true);
      assert.ok(!JSON.stringify(dupBody).includes('proj-alpha'));
      assert.ok(!JSON.stringify(dupBody).includes('long-test.mp4'));
    }

    // Switch back to Alpha and confirm visual sourceName was recorded
    await fetch(`${baseUrl}/api/projects/${projA.id}/open`, { method: 'POST' });
    const visDone = await waitForJobSettled(baseUrl);
    if (visDone && visDone.kind === 'visual') {
      assert.equal(visDone.sourceName, 'long-test.mp4');
    }
  } finally {
    if (srv && !srv.killed) srv.kill();
    await new Promise(r => setTimeout(r, 200));
    await fs.rm(tmpWs, { recursive: true, force: true }).catch(() => {});
  }
});
