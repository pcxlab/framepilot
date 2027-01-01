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

function samplePixelRgb(filePath, timeSec, x, y) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error',
        '-ss', String(timeSec),
        '-i', filePath,
        '-frames:v', '1',
        '-vf', `crop=4:4:${x}:${y},scale=1:1`,
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        'pipe:1'
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let err = '';
    child.stdout.on('data', c => chunks.push(c));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { err += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`pixel sample failed (${code}): ${err}`));
      const buf = Buffer.concat(chunks);
      resolve({ r: buf[0] ?? 0, g: buf[1] ?? 0, b: buf[2] ?? 0 });
    });
  });
}

function detectFilterEvents(filePath, filterArgs, pattern) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      ['-hide_banner', '-i', filePath, ...filterArgs, '-f', 'null', '-'],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`detect failed (${code}): ${stderr.slice(-500)}`));
      resolve(stderr.match(pattern) ?? []);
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

test('validateRenderReadiness rejects invalid and overlapping timeline segments', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-render-val-'));
  try {
    const dummy = path.join(tmpDir, 'a.mp4');
    await fs.writeFile(dummy, 'data');

    const badRange = makeFixtureProject({
      screenPath: dummy,
      presenterPath: dummy,
      edlOverrides: {
        segments: [
          { id: 's1', timelineIn: 2, timelineOut: 1, video: { mediaId: 'm-screen', streamId: 's-screen-v', streamIndex: 0 } }
        ]
      }
    });
    await assert.rejects(() => validateRenderReadiness(badRange), err => err.code === 'INVALID_SEGMENT_RANGE');

    const overlap = makeFixtureProject({
      screenPath: dummy,
      presenterPath: dummy,
      edlOverrides: {
        segments: [
          { id: 's1', timelineIn: 0, timelineOut: 1.5, video: { mediaId: 'm-screen', streamId: 's-screen-v', streamIndex: 0 } },
          { id: 's2', timelineIn: 1.0, timelineOut: 2.0, video: { mediaId: 'm-screen', streamId: 's-screen-v', streamIndex: 0 } }
        ]
      }
    });
    await assert.rejects(() => validateRenderReadiness(overlap), err => err.code === 'OVERLAPPING_SEGMENT');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildRenderPlan selects multi-segment composition with split/asplit, xfade, concat, and continuous audio merging', () => {
  const proj = {
    id: 'ms-plan',
    name: 'Multi-Segment Plan',
    media: [
      { id: 'm-a', name: 'a.mp4', path: 'a.mp4', streams: [{ id: 'a-v', streamIndex: 0, type: 'video' }, { id: 'a-a', streamIndex: 1, type: 'audio' }] },
      { id: 'm-b', name: 'b.mp4', path: 'b.mp4', streams: [{ id: 'b-v', streamIndex: 0, type: 'video' }, { id: 'b-a', streamIndex: 1, type: 'audio' }] },
      { id: 'm-p', name: 'p.mp4', path: 'p.mp4', streams: [{ id: 'p-v', streamIndex: 0, type: 'video' }] }
    ],
    edl: {
      version: 1,
      edlHash: '1111222233334444',
      totalDurationSeconds: 6.0,
      output: { width: 640, height: 360, frameRate: 30, audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono' },
      segments: [
        {
          id: 'seg-1', timelineIn: 0, timelineOut: 2,
          video: { mediaId: 'm-a', streamId: 'a-v', streamIndex: 0, sourceIn: 0, sourceOut: 2 },
          presenter: null,
          audio: { mediaId: 'm-a', streamId: 'a-a', streamIndex: 1, sourceIn: 0, sourceOut: 2, muted: false, gainDb: 0 },
          transitionIn: { type: 'none', durationSeconds: 0 }
        },
        {
          id: 'seg-2', timelineIn: 2, timelineOut: 4,
          video: { mediaId: 'm-b', streamId: 'b-v', streamIndex: 0, sourceIn: 0, sourceOut: 2 },
          presenter: { visible: true, mediaId: 'm-p', streamId: 'p-v', streamIndex: 0, sourceIn: 0, sourceOut: 2, placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 10, borderRadiusPx: 6 } },
          audio: { mediaId: 'm-a', streamId: 'a-a', streamIndex: 1, sourceIn: 2, sourceOut: 4, muted: false, gainDb: 0 },
          transitionIn: { type: 'cut', durationSeconds: 0 }
        },
        {
          id: 'seg-3', timelineIn: 4, timelineOut: 6,
          video: { mediaId: 'm-a', streamId: 'a-v', streamIndex: 0, sourceIn: 0, sourceOut: 2 },
          presenter: null,
          audio: { mediaId: 'm-a', streamId: 'a-a', streamIndex: 1, sourceIn: 4, sourceOut: 6, muted: false, gainDb: 0 },
          transitionIn: { type: 'crossfade', durationSeconds: 0.25 }
        }
      ]
    }
  };

  const plan = buildRenderPlan(proj, { normalizeAudio: false }, { outputPath: 'out.mp4', maskPath: 'mask.png' });
  assert.equal(plan.compositionMode, 'multi-segment');
  // Stream a-v is used in seg-1 and seg-3 -> must emit split=2
  assert.match(plan.filterGraph, /\[0:0\]split=2/);
  // Seg-1 -> Seg-2 uses hard cut concat; Seg-2 -> Seg-3 uses xfade at offset=4
  assert.match(plan.filterGraph, /concat=n=2:v=1:a=0/);
  assert.match(plan.filterGraph, /xfade=transition=fade:duration=0\.25:offset=4/);
  // Contiguous audio across all 3 segments merged into ONE unbroken audio trim
  assert.doesNotMatch(plan.filterGraph, /acrossfade|concat=n=2:v=0:a=1/);
  assert.match(plan.filterGraph, /\[0:1\]atrim=0:6/);
});

test('executeRenderJob renders multi-source EDL with hard cut, crossfade, PiP timing, audio switch, zero black/silence gaps', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-render-multi-'));
  try {
    const clipA = path.join(tmpDir, 'clipA-red.mp4');
    const clipB = path.join(tmpDir, 'clipB-blue.mp4');
    const clipC = path.join(tmpDir, 'clipC-green.mp4');
    const presD = path.join(tmpDir, 'presD-yellow.mp4');
    const deliverablesDir = path.join(tmpDir, 'deliverables');

    // Different resolutions & frame rates intentionally to verify normalization & timebase alignment
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=2.0:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      clipA
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2.0:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=3.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      clipB
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=green:s=640x360:d=1.5:r=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      clipC
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=yellow:s=320x180:d=1.5:r=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      presD
    ]);

    const project = {
      id: 'multi-source-test',
      name: 'Multi Source Test',
      media: [
        {
          id: 'm-a', name: 'clipA-red.mp4', path: clipA,
          streams: [
            { id: 'a-v', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 2.0 },
            { id: 'a-a', streamIndex: 1, type: 'audio', enabled: true, durationSeconds: 3.2 }
          ]
        },
        {
          id: 'm-b', name: 'clipB-blue.mp4', path: clipB,
          streams: [
            { id: 'b-v', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 2.0 },
            { id: 'b-a', streamIndex: 1, type: 'audio', enabled: true, durationSeconds: 3.0 }
          ]
        },
        {
          id: 'm-c', name: 'clipC-green.mp4', path: clipC,
          streams: [{ id: 'c-v', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 1.5 }]
        },
        {
          id: 'm-d', name: 'presD-yellow.mp4', path: presD,
          streams: [{ id: 'd-v', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 1.5 }]
        }
      ],
      sync: { version: 2, status: 'complete', referenceStreamId: 'a-a', results: {} },
      edl: {
        version: 4,
        edlHash: 'feedbeef01234567',
        stale: false,
        totalDurationSeconds: 5.5,
        approval: { status: 'approved', version: 4, edlHash: 'feedbeef01234567' },
        validation: { valid: true, errors: [] },
        output: {
          width: 640, height: 360, frameRate: 30,
          videoCodec: 'libx264', audioCodec: 'aac',
          audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono'
        },
        segments: [
          {
            id: 'seg-1', timelineIn: 0, timelineOut: 1.5, layout: 'screen-full',
            video: { mediaId: 'm-a', streamId: 'a-v', streamIndex: 0, sourceIn: 0.2, sourceOut: 1.7, scaleMode: 'cover' },
            presenter: null,
            audio: { mediaId: 'm-a', streamId: 'a-a', streamIndex: 1, sourceIn: 0, sourceOut: 1.5, muted: false, gainDb: 0 },
            transitionIn: { type: 'none', durationSeconds: 0 }
          },
          {
            id: 'seg-2', timelineIn: 1.5, timelineOut: 3.0, layout: 'screen-with-pip',
            video: { mediaId: 'm-b', streamId: 'b-v', streamIndex: 0, sourceIn: 0, sourceOut: 1.5, scaleMode: 'cover' },
            presenter: {
              visible: true, mediaId: 'm-d', streamId: 'd-v', streamIndex: 0, sourceIn: 0, sourceOut: 1.5,
              placement: { position: 'bottom-right', widthRatio: 0.28, marginPx: 10, borderRadiusPx: 6 }
            },
            audio: { mediaId: 'm-a', streamId: 'a-a', streamIndex: 1, sourceIn: 1.5, sourceOut: 3.0, muted: false, gainDb: 0 },
            transitionIn: { type: 'cut', durationSeconds: 0 }
          },
          {
            id: 'seg-3', timelineIn: 3.0, timelineOut: 4.5, layout: 'screen-full',
            video: { mediaId: 'm-a', streamId: 'a-v', streamIndex: 0, sourceIn: 0, sourceOut: 1.5, scaleMode: 'cover' },
            presenter: null,
            audio: { mediaId: 'm-b', streamId: 'b-a', streamIndex: 1, sourceIn: 0, sourceOut: 1.5, muted: false, gainDb: 0 },
            transitionIn: { type: 'crossfade', durationSeconds: 0.3 }
          },
          {
            id: 'seg-4', timelineIn: 4.5, timelineOut: 5.5, layout: 'screen-full',
            video: { mediaId: 'm-c', streamId: 'c-v', streamIndex: 0, sourceIn: 0, sourceOut: 1.0, scaleMode: 'cover' },
            presenter: null,
            audio: { mediaId: 'm-b', streamId: 'b-a', streamIndex: 1, sourceIn: 1.5, sourceOut: 2.5, muted: false, gainDb: 0 },
            transitionIn: { type: 'crossfade', durationSeconds: 0.2 }
          }
        ]
      }
    };

    const deliverable = await executeRenderJob({
      project,
      deliverablesDir,
      rawOptions: { normalizeAudio: false, videoPreset: 'ultrafast' }
    });

    assert.equal(deliverable.status, 'ready');
    assert.equal(deliverable.compositionMode, 'multi-segment');
    assert.equal(deliverable.pixelFormat, 'yuv420p');
    assert.ok(Math.abs(deliverable.durationSeconds - 5.5) <= 0.1, `duration=${deliverable.durationSeconds}`);
    assert.ok(deliverable.verification.every(c => c.status === 'pass'), JSON.stringify(deliverable.verification));

    // Verify exact segment visuals & hard-cut boundary + PiP timing
    const c1 = await samplePixelRgb(deliverable.outputPath, 0.75, 320, 180);
    assert.ok(c1.r > 180 && c1.b < 60, `seg-1 expected red, got ${JSON.stringify(c1)}`);

    const c1End = await samplePixelRgb(deliverable.outputPath, 1.40, 320, 180);
    assert.ok(c1End.r > 180 && c1End.b < 60, `seg-1 tail expected red, got ${JSON.stringify(c1End)}`);

    const c2Center = await samplePixelRgb(deliverable.outputPath, 1.65, 320, 180);
    assert.ok(c2Center.b > 180 && c2Center.r < 60, `seg-2 after hard cut expected blue, got ${JSON.stringify(c2Center)}`);

    const c2Pip = await samplePixelRgb(deliverable.outputPath, 2.25, 580, 310);
    assert.ok(c2Pip.r > 180 && c2Pip.g > 180 && c2Pip.b < 80, `seg-2 PiP expected yellow, got ${JSON.stringify(c2Pip)}`);

    const c2to3Fade = await samplePixelRgb(deliverable.outputPath, 3.15, 320, 180);
    assert.ok(c2to3Fade.r > 40 && c2to3Fade.b > 40, `seg-2->3 crossfade expected blend, got ${JSON.stringify(c2to3Fade)}`);

    const c3Center = await samplePixelRgb(deliverable.outputPath, 3.80, 320, 180);
    assert.ok(c3Center.r > 180 && c3Center.b < 60, `seg-3 reused clipA expected red, got ${JSON.stringify(c3Center)}`);

    const c3Corner = await samplePixelRgb(deliverable.outputPath, 3.80, 580, 310);
    assert.ok(c3Corner.r > 180 && c3Corner.g < 60, `seg-3 corner expected PiP gone (red), got ${JSON.stringify(c3Corner)}`);

    const c4Center = await samplePixelRgb(deliverable.outputPath, 5.05, 320, 180);
    assert.ok(c4Center.g > 100 && c4Center.r < 60 && c4Center.b < 60, `seg-4 expected green, got ${JSON.stringify(c4Center)}`);

    // Verify ZERO black frames and ZERO unexpected silence gaps
    const blacks = await detectFilterEvents(deliverable.outputPath, ['-vf', 'blackdetect=d=0.05:pix_th=0.08'], /black_start:/g);
    assert.equal(blacks.length, 0, `unexpected black frames: ${blacks.length}`);

    const silences = await detectFilterEvents(deliverable.outputPath, ['-vn', '-af', 'silencedetect=n=-45dB:d=0.05'], /silence_start:/g);
    assert.equal(silences.length, 0, `unexpected audio silence gaps: ${silences.length}`);

    // Clean temp artifacts check
    const entries = await fs.readdir(deliverablesDir);
    assert.equal(entries.some(n => n.endsWith('.part') || n.endsWith('.pip-mask.png')), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('executeRenderJob handles explicit gap segments and muted audio sections with accurate duration', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-render-gap-'));
  try {
    const clipA = path.join(tmpDir, 'clipA.mp4');
    const deliverablesDir = path.join(tmpDir, 'deliverables');

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=1.0:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      clipA
    ]);

    const project = {
      id: 'gap-test',
      name: 'Gap Test',
      media: [
        {
          id: 'm-a', name: 'clipA.mp4', path: clipA,
          streams: [
            { id: 'a-v', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 1.0 },
            { id: 'a-a', streamIndex: 1, type: 'audio', enabled: true, durationSeconds: 1.0 }
          ]
        }
      ],
      sync: { version: 2, status: 'complete', referenceStreamId: 'a-a', results: {} },
      edl: {
        version: 1,
        edlHash: 'aaaabbbbccccdddd',
        stale: false,
        totalDurationSeconds: 2.0,
        approval: { status: 'approved', version: 1, edlHash: 'aaaabbbbccccdddd' },
        validation: { valid: true, errors: [] },
        output: {
          width: 640, height: 360, frameRate: 30,
          videoCodec: 'libx264', audioCodec: 'aac',
          audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono'
        },
        segments: [
          {
            id: 'seg-1', timelineIn: 0, timelineOut: 1.0, layout: 'screen-full',
            video: { mediaId: 'm-a', streamId: 'a-v', streamIndex: 0, sourceIn: 0, sourceOut: 1.0 },
            presenter: null,
            audio: { mediaId: 'm-a', streamId: 'a-a', streamIndex: 1, sourceIn: 0, sourceOut: 1.0, muted: false, gainDb: 0 },
            transitionIn: { type: 'none', durationSeconds: 0 }
          },
          {
            id: 'seg-2', timelineIn: 1.0, timelineOut: 2.0, layout: 'gap',
            video: null,
            presenter: null,
            audio: { mediaId: null, streamId: null, streamIndex: null, muted: true, gainDb: 0 },
            transitionIn: { type: 'cut', durationSeconds: 0 }
          }
        ]
      }
    };

    const deliverable = await executeRenderJob({
      project,
      deliverablesDir,
      rawOptions: { normalizeAudio: false, videoPreset: 'ultrafast' }
    });

    assert.equal(deliverable.status, 'ready');
    assert.equal(deliverable.compositionMode, 'multi-segment');
    assert.ok(Math.abs(deliverable.durationSeconds - 2.0) <= 0.1, `duration=${deliverable.durationSeconds}`);
    assert.ok(deliverable.verification.every(c => c.status === 'pass'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('continuous-base honours scaleMode cover and non-zero sourceIn/sourceOut trims', () => {
  const project = {
    id: 'p-cover',
    name: 'Cover Trim Test',
    media: [
      { id: 'm1', name: 'src.mp4', path: '/tmp/src.mp4', durationSeconds: 20, streams: [{ id: 'v0', streamIndex: 0, type: 'video', enabled: true }, { id: 'a1', streamIndex: 1, type: 'audio', enabled: true }] }
    ],
    edl: {
      version: 1,
      edlHash: 'cover123',
      totalDurationSeconds: 5,
      output: { width: 720, height: 1280, frameRate: 30, videoCodec: 'libx264', audioCodec: 'aac', audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono' },
      segments: [
        {
          id: 's1',
          timelineIn: 0,
          timelineOut: 5,
          video: { mediaId: 'm1', streamId: 'v0', streamIndex: 0, sourceIn: 6, sourceOut: 11, scaleMode: 'cover' },
          presenter: null,
          audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 6, sourceOut: 11, muted: false },
          transitionIn: { type: 'none', durationSeconds: 0 }
        }
      ]
    }
  };
  const coverPlan = buildRenderPlan(project, { normalizeAudio: false });
  assert.equal(coverPlan.compositionMode, 'continuous-base');
  assert.ok(coverPlan.filterGraph.includes('force_original_aspect_ratio=increase'), 'cover must scale with increase');
  assert.ok(coverPlan.filterGraph.includes('crop=720:1280'), 'cover must crop to target frame');
  assert.ok(coverPlan.filterGraph.includes('trim=6:11'), 'must honour video sourceIn/sourceOut');
  assert.ok(coverPlan.filterGraph.includes('atrim=6:11'), 'must honour audio sourceIn/sourceOut');

  const containProj = structuredClone(project);
  containProj.edl.segments[0].video.scaleMode = 'contain';
  const containPlan = buildRenderPlan(containProj, { normalizeAudio: false });
  assert.ok(containPlan.filterGraph.includes('force_original_aspect_ratio=decrease'), 'contain must preserve full frame');
  assert.ok(containPlan.filterGraph.includes('pad=720:1280'), 'contain must pad cleanly');
});
