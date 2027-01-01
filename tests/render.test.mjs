import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_RENDER_OPTIONS,
  RenderError,
  buildRenderPlan,
  executeRenderJob,
  normalizeRenderOptions,
  parseByteRange,
  resolveSafeWorkspacePath,
  streamLocalFileWithRange,
  validateRenderReadiness
} from '../server/render.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { err += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${err}`));
    });
  });
}

function makeFixtureProject({ screenPath, presenterPath, edlOverrides = {} }) {
  return {
    id: 'test-render-project',
    name: 'Test Render Project',
    media: [
      {
        id: 'm-screen',
        name: 'screen.mp4',
        path: screenPath,
        streams: [
          { id: 's-screen-v', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 2.0 },
          { id: 's-screen-a', streamIndex: 1, type: 'audio', enabled: true, durationSeconds: 2.0 }
        ]
      },
      {
        id: 'm-pres',
        name: 'presenter.mp4',
        path: presenterPath,
        streams: [
          { id: 's-pres-v', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 1.0 }
        ]
      }
    ],
    sync: {
      version: 2,
      status: 'complete',
      referenceStreamId: 's-screen-a',
      results: { 's-screen-a': { streamId: 's-screen-a', offsetSeconds: 0, status: 'reference' } }
    },
    edl: {
      version: 3,
      edlHash: 'abc123def4567890',
      stale: false,
      staleReason: null,
      totalDurationSeconds: 2.0,
      approval: { status: 'approved', version: 3, edlHash: 'abc123def4567890' },
      validation: { valid: true, errors: [] },
      output: {
        width: 640,
        height: 360,
        frameRate: 30,
        videoCodec: 'libx264',
        audioCodec: 'aac',
        audioSampleRate: 48000,
        audioChannels: 1,
        audioChannelLayout: 'mono'
      },
      segments: [
        {
          id: 'seg-1',
          timelineIn: 0,
          timelineOut: 0.5,
          layout: 'screen-full',
          video: { mediaId: 'm-screen', streamId: 's-screen-v', streamIndex: 0, sourceIn: 0, sourceOut: 0.5 },
          presenter: null,
          audio: { mediaId: 'm-screen', streamId: 's-screen-a', streamIndex: 1, muted: false, gainDb: 0 },
          transitionIn: { type: 'none', durationSeconds: 0 }
        },
        {
          id: 'seg-2',
          timelineIn: 0.5,
          timelineOut: 1.5,
          layout: 'screen-with-pip',
          video: { mediaId: 'm-screen', streamId: 's-screen-v', streamIndex: 0, sourceIn: 0.5, sourceOut: 1.5 },
          presenter: {
            visible: true,
            mediaId: 'm-pres',
            streamId: 's-pres-v',
            streamIndex: 0,
            sourceIn: 0,
            sourceOut: 1.0,
            placement: { position: 'bottom-right', widthRatio: 0.26, marginPx: 12, borderRadiusPx: 8 }
          },
          audio: { mediaId: 'm-screen', streamId: 's-screen-a', streamIndex: 1, muted: false, gainDb: 0 },
          transitionIn: { type: 'crossfade', durationSeconds: 0.25 }
        },
        {
          id: 'seg-3',
          timelineIn: 1.5,
          timelineOut: 2.0,
          layout: 'screen-full',
          video: { mediaId: 'm-screen', streamId: 's-screen-v', streamIndex: 0, sourceIn: 1.5, sourceOut: 2.0 },
          presenter: null,
          audio: { mediaId: 'm-screen', streamId: 's-screen-a', streamIndex: 1, muted: false, gainDb: 0 },
          transitionIn: { type: 'crossfade', durationSeconds: 0.25 }
        }
      ],
      ...edlOverrides
    }
  };
}

test('normalizeRenderOptions defaults to -16 LUFS / -1.5 dBTP and validates bounds', () => {
  const defaults = normalizeRenderOptions();
  assert.equal(defaults.normalizeAudio, true);
  assert.equal(defaults.targetLufs, -16);
  assert.equal(defaults.targetTruePeak, -1.5);
  assert.equal(defaults.targetLra, 11);
  assert.deepEqual(defaults, DEFAULT_RENDER_OPTIONS);

  const disabled = normalizeRenderOptions({ normalizeAudio: false });
  assert.equal(disabled.normalizeAudio, false);

  assert.throws(() => normalizeRenderOptions({ targetLufs: -50 }), RenderError);
  assert.throws(() => normalizeRenderOptions({ targetTruePeak: 2 }), RenderError);
  assert.throws(() => normalizeRenderOptions({ targetLra: 0 }), RenderError);
});

test('validateRenderReadiness rejects missing, unapproved, stale, invalid EDL and missing files', async () => {
  await assert.rejects(() => validateRenderReadiness({ media: [] }), err => err.code === 'NO_EDL');

  const unapproved = makeFixtureProject({
    screenPath: 'C:/nope/a.mp4',
    presenterPath: 'C:/nope/b.mp4',
    edlOverrides: { approval: { status: 'pending' } }
  });
  await assert.rejects(() => validateRenderReadiness(unapproved), err => err.code === 'EDL_NOT_APPROVED');

  const stale = makeFixtureProject({
    screenPath: 'C:/nope/a.mp4',
    presenterPath: 'C:/nope/b.mp4',
    edlOverrides: { stale: true, staleReason: 'Source changed' }
  });
  await assert.rejects(() => validateRenderReadiness(stale), err => err.code === 'EDL_STALE');

  const invalid = makeFixtureProject({
    screenPath: 'C:/nope/a.mp4',
    presenterPath: 'C:/nope/b.mp4',
    edlOverrides: { validation: { valid: false, errors: ['bad range'] } }
  });
  await assert.rejects(() => validateRenderReadiness(invalid), err => err.code === 'EDL_INVALID');

  const missingFile = makeFixtureProject({
    screenPath: path.join(os.tmpdir(), 'definitely-missing-framepilot-source.mp4'),
    presenterPath: path.join(os.tmpdir(), 'definitely-missing-framepilot-pres.mp4')
  });
  await assert.rejects(() => validateRenderReadiness(missingFile), err => err.code === 'MISSING_SOURCE_FILE');
});

test('buildRenderPlan enforces yuv420p bt709 tv-range, absolute indices, PiP fade, and optional loudnorm', () => {
  const proj = makeFixtureProject({ screenPath: 'screen.mp4', presenterPath: 'presenter.mp4' });
  const withNorm = buildRenderPlan(proj, {}, { outputPath: 'out.mp4', maskPath: 'mask.png' });

  const presIdx = withNorm.inputs.indexOf('presenter.mp4');
  const maskIdx = withNorm.inputs.indexOf('mask.png');
  assert.ok(presIdx > 0);
  assert.ok(maskIdx > 0);
  assert.notEqual(presIdx, maskIdx);

  assert.match(withNorm.filterGraph, /^\[0:0\]scale=640:360.*out_range=tv:out_color_matrix=bt709/);
  assert.match(withNorm.filterGraph, new RegExp(`\\[${presIdx}:0\\]trim=0:1`));
  assert.match(withNorm.filterGraph, new RegExp(`\\[${maskIdx}:0\\]loop=-1:size=1:start=0`));
  assert.match(withNorm.filterGraph, /fade=t=in:st=0:d=0\.25:alpha=1/);
  assert.match(withNorm.filterGraph, /fade=t=out:st=0\.750:d=0\.25:alpha=1/);
  assert.match(withNorm.filterGraph, /\[0:1\]atrim=0:2.*loudnorm=I=-16:TP=-1\.5:LRA=11,aresample=48000/);
  assert.match(withNorm.filterGraph, /format=yuv420p\[vout\]/);
  assert.ok(withNorm.args.includes('-pix_fmt'));
  assert.equal(withNorm.args[withNorm.args.indexOf('-pix_fmt') + 1], 'yuv420p');
  assert.equal(withNorm.args[withNorm.args.indexOf('-color_range') + 1], 'tv');
  assert.equal(withNorm.args[withNorm.args.indexOf('-colorspace') + 1], 'bt709');

  const noNorm = buildRenderPlan(proj, { normalizeAudio: false }, { outputPath: 'out.mp4', maskPath: 'mask.png' });
  assert.doesNotMatch(noNorm.filterGraph, /loudnorm=/);
});

test('executeRenderJob renders multi-stream PiP video, reports progress, verifies yuv420p, and cleans temp files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-render-test-'));
  try {
    const screenPath = path.join(tmpDir, 'screen.mp4');
    const presenterPath = path.join(tmpDir, 'presenter.mp4');
    const deliverablesDir = path.join(tmpDir, 'deliverables');

    // Generate yuvj420p screen + quiet 48 kHz mono tone to prove tv-range yuv420p & loudnorm
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=2:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
      '-filter:a', 'volume=-20dB',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuvj420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      screenPath
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=lime:s=320x180:d=1:r=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      presenterPath
    ]);

    const project = makeFixtureProject({ screenPath, presenterPath });
    const edlSnapshot = JSON.stringify(project.edl);
    const syncSnapshot = JSON.stringify(project.sync);
    const progressEvents = [];

    const deliverable = await executeRenderJob({
      project,
      deliverablesDir,
      rawOptions: { normalizeAudio: true, targetLufs: -16, targetTruePeak: -1.5, videoPreset: 'ultrafast' },
      onProgress: ev => progressEvents.push(ev)
    });

    assert.equal(deliverable.status, 'ready');
    assert.equal(deliverable.pixelFormat, 'yuv420p');
    assert.equal(deliverable.resolution, '640×360');
    assert.ok(deliverable.sizeBytes > 1000);
    assert.ok(deliverable.previewUrl.includes(`/api/deliverables/${deliverable.id}/video`));
    assert.ok(deliverable.logUrl.includes(`/api/deliverables/${deliverable.id}/log`));
    assert.ok(deliverable.verification.every(c => c.status === 'pass'), JSON.stringify(deliverable.verification));

    // Progress phases reported
    const phases = new Set(progressEvents.map(e => e.phase));
    assert.ok(phases.has('preparing'));
    assert.ok(phases.has('rendering'));
    assert.ok(phases.has('verifying'));

    // Approved EDL and sync untouched
    assert.equal(JSON.stringify(project.edl), edlSnapshot);
    assert.equal(JSON.stringify(project.sync), syncSnapshot);

    // No lingering temp files
    const entries = await fs.readdir(deliverablesDir);
    assert.equal(entries.some(n => n.endsWith('.part') || n.endsWith('.pip-mask.png')), false, entries.join(', '));
    assert.equal(entries.some(n => n.endsWith('.render.log')), true);

    // Test failure cleanup when a referenced source disappears before execution
    await fs.rm(presenterPath, { force: true });
    await assert.rejects(
      () => executeRenderJob({ project, deliverablesDir }),
      err => err.code === 'MISSING_SOURCE_FILE'
    );
    const afterFailEntries = await fs.readdir(deliverablesDir);
    assert.equal(afterFailEntries.some(n => n.endsWith('.part') || n.endsWith('.pip-mask.png')), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('executeRenderJob supports cancellation via AbortController and removes temp artifacts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-render-cancel-'));
  try {
    const screenPath = path.join(tmpDir, 'screen.mp4');
    const presenterPath = path.join(tmpDir, 'presenter.mp4');
    const deliverablesDir = path.join(tmpDir, 'deliverables');

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=2:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      screenPath
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1:r=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      presenterPath
    ]);

    const project = makeFixtureProject({ screenPath, presenterPath });
    const ac = new AbortController();
    ac.abort();

    await assert.rejects(
      () => executeRenderJob({ project, deliverablesDir, signal: ac.signal }),
      err => err.code === 'ABORTED'
    );

    const entries = await fs.readdir(deliverablesDir);
    assert.equal(entries.some(n => n.endsWith('.part') || n.endsWith('.pip-mask.png')), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('resolveSafeWorkspacePath and parseByteRange handle boundaries and traversal safely', () => {
  const ws = path.resolve(os.tmpdir(), 'fp-ws');
  assert.equal(resolveSafeWorkspacePath(ws, path.join(ws, 'proj', 'deliverables', 'out.mp4')), path.join(ws, 'proj', 'deliverables', 'out.mp4'));
  assert.equal(resolveSafeWorkspacePath(ws, path.join(ws, '..', 'secret.txt')), null);
  assert.equal(resolveSafeWorkspacePath(ws, null), null);

  assert.equal(parseByteRange(undefined, 100), null);
  assert.deepEqual(parseByteRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange('bytes=50-', 100), { start: 50, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(parseByteRange('bytes=100-120', 100), 'invalid');
  assert.equal(parseByteRange('bytes=20-10', 100), 'invalid');
  assert.equal(parseByteRange('items=0-5', 100), 'invalid');
});

test('streamLocalFileWithRange serves 200, 206 Partial Content, HEAD, and 416', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-stream-test-'));
  const filePath = path.join(tmpDir, 'sample.mp4');
  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  await fs.writeFile(filePath, payload);

  const server = http.createServer(async (req, res) => {
    try {
      await streamLocalFileWithRange(req, res, filePath, 'video/mp4');
    } catch (err) {
      res.writeHead(err.statusCode ?? 500);
      res.end(err.message);
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/video`;

  try {
    const full = await fetch(baseUrl);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(Buffer.from(await full.arrayBuffer()).toString(), payload.toString());

    const partial = await fetch(baseUrl, { headers: { Range: 'bytes=10-15' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), `bytes 10-15/${payload.length}`);
    assert.equal(await partial.text(), 'ABCDEF');

    const head = await fetch(baseUrl, { method: 'HEAD', headers: { Range: 'bytes=0-3' } });
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('content-length'), '4');

    const bad = await fetch(baseUrl, { headers: { Range: 'bytes=999-1000' } });
    assert.equal(bad.status, 416);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
