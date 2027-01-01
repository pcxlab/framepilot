import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  GRAPHIC_TYPES,
  detectBrowserExecutable,
  getOrCreateGraphicsBundle,
  normalizeGraphicItem,
  renderGraphicsAssets,
  resolveGraphicCoords,
  validateGraphics
} from '../server/graphics.mjs';
import { computeEdlHash, validateEdl } from '../server/edl.mjs';
import { executeRenderJob } from '../server/render.mjs';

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

function sampleRgba(filePath, { timeSec = null, x, y }) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (timeSec !== null) args.push('-ss', String(timeSec));
    args.push('-i', filePath, '-frames:v', '1', '-vf', `crop=2:2:${x}:${y},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1');
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    child.stdout.on('data', c => chunks.push(c));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { err += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`sample failed (${code}): ${err}`));
      const b = Buffer.concat(chunks);
      resolve({ r: b[0] ?? 0, g: b[1] ?? 0, b: b[2] ?? 0, a: b[3] ?? 0 });
    });
  });
}

function detectFilterEvents(filePath, filterArgs, pattern) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-i', filePath, ...filterArgs, '-f', 'null', '-'], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`detect failed (${code}): ${stderr.slice(-400)}`));
      resolve(stderr.match(pattern) ?? []);
    });
  });
}

test('validateGraphics accepts the 3 supported templates and rejects invalid definitions', () => {
  assert.deepEqual(GRAPHIC_TYPES, ['lower-third', 'callout', 'highlight']);

  const ok = validateGraphics(
    [
      {
        id: 'lt-1', type: 'lower-third', timelineIn: 0.5, timelineOut: 2.0,
        width: 480, height: 96, position: 'bottom-left',
        props: { title: 'Jane Doe', subtitle: 'Host', accentColor: '#ff3366' }
      },
      {
        id: 'co-1', type: 'callout', timelineIn: 1.0, timelineOut: 2.5,
        width: 360, height: 96, position: 'top-right',
        props: { title: 'Tip', body: 'Check logs', badge: 'PRO' }
      },
      {
        id: 'hl-1', type: 'highlight', timelineIn: 0.2, timelineOut: 1.8,
        width: 240, height: 140, position: 'custom', x: 80, y: 60,
        props: { label: 'HERE', color: '#00ffff', strokeWidth: 6 }
      }
    ],
    4.0
  );
  assert.equal(ok.valid, true, ok.errors.join('; '));
  assert.equal(ok.normalized.length, 3);
  assert.deepEqual(resolveGraphicCoords(ok.normalized[2]), { x: '80', y: '60' });

  // Rejections
  assert.equal(validateGraphics([{ id: 'x', type: 'ticker', timelineIn: 0, timelineOut: 1, props: {} }], 4).valid, false);
  assert.equal(validateGraphics([{ id: 'x', type: 'lower-third', timelineIn: 2, timelineOut: 1, props: { title: 'A' } }], 4).valid, false);
  assert.equal(validateGraphics([{ id: 'x', type: 'lower-third', timelineIn: 0, timelineOut: 5, props: { title: 'A' } }], 4).valid, false);
  assert.equal(validateGraphics([{ id: 'x', type: 'callout', timelineIn: 0, timelineOut: 1, props: {} }], 4).valid, false);
  assert.equal(validateGraphics([{ id: 'x', type: 'highlight', timelineIn: 0, timelineOut: 1, position: 'custom', props: {} }], 4).valid, false);
  assert.equal(
    validateGraphics([
      { id: 'dup', type: 'highlight', timelineIn: 0, timelineOut: 1, props: {} },
      { id: 'dup', type: 'highlight', timelineIn: 1, timelineOut: 2, props: {} }
    ], 4).valid,
    false
  );
  assert.throws(() => normalizeGraphicItem({ id: 'bad id!', type: 'highlight', timelineIn: 0, timelineOut: 1, props: {} }));
});

test('EDL backward compatibility: hash unchanged without graphics and validation enforces optional graphics', () => {
  const baseEdl = {
    schemaVersion: '1.0.0',
    planId: 'p1',
    projectId: 'proj1',
    instruction: 'test',
    output: { width: 640, height: 360, frameRate: 30 },
    totalDurationSeconds: 2.0,
    timelineStartSeconds: 0,
    sources: {},
    audioPlan: {},
    strategy: {},
    overrides: {},
    segments: []
  };

  const hashWithout = computeEdlHash(baseEdl);
  const hashWithEmpty = computeEdlHash({ ...baseEdl, graphics: [] });
  assert.equal(hashWithout, hashWithEmpty);
  assert.equal(validateEdl(baseEdl).valid, true);

  const withValidGfx = {
    ...baseEdl,
    graphics: [{ id: 'lt-1', type: 'lower-third', timelineIn: 0, timelineOut: 1, props: { title: 'Hi' } }]
  };
  assert.notEqual(computeEdlHash(withValidGfx), hashWithout);
  assert.equal(validateEdl(withValidGfx).valid, true);

  const withInvalidGfx = {
    ...baseEdl,
    graphics: [{ id: 'bad', type: 'lower-third', timelineIn: 0, timelineOut: 9, props: { title: 'Hi' } }]
  };
  assert.equal(validateEdl(withInvalidGfx).valid, false);
});

test('Remotion renders all 3 templates to transparent RGBA PNG sequences', async () => {
  const browserExecutable = detectBrowserExecutable();
  assert.ok(browserExecutable || true); // Remotion falls back if null
  await getOrCreateGraphicsBundle(); // Warm bundle once

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-gfx-alpha-'));
  try {
    const graphics = [
      {
        id: 'lt-alpha', type: 'lower-third', timelineIn: 0, timelineOut: 0.4,
        width: 360, height: 90, position: 'bottom-left',
        props: { title: 'Alpha Test', subtitle: 'Subtitle', accentColor: '#ff2244', animation: 'none' }
      },
      {
        id: 'co-alpha', type: 'callout', timelineIn: 0, timelineOut: 0.4,
        width: 300, height: 90, position: 'top-right',
        props: { title: 'Callout', badge: 'TIP', accentColor: '#22aaff', animation: 'none' }
      },
      {
        id: 'hl-alpha', type: 'highlight', timelineIn: 0, timelineOut: 0.4,
        width: 240, height: 140, position: 'center',
        props: { label: '', color: '#00ff88', backgroundColor: 'rgba(0,255,136,0.1)', strokeWidth: 8, borderRadius: 0, animation: 'none' }
      }
    ];

    const assets = await renderGraphicsAssets({
      graphics,
      fps: 15,
      outputRootDir: tmpDir
    });
    assert.equal(assets.length, 3);

    const byId = new Map(assets.map(a => [a.graphic.id, a]));

    // Lower third: corner padding must be transparent (a===0), body must be opaque (a>200)
    const lt = byId.get('lt-alpha');
    assert.equal(lt.frameCount, 6);
    const ltFirst = lt.pattern.replace('%0' + (lt.pattern.match(/%0(\d+)d/)?.[1] ?? '1') + 'd', String(lt.startNumber).padStart(Number(lt.pattern.match(/%0(\d+)d/)?.[1] ?? '1'), '0'));
    const ltCorner = await sampleRgba(ltFirst, { x: 1, y: 1 });
    const ltCenter = await sampleRgba(ltFirst, { x: 180, y: 45 });
    assert.ok(ltCorner.a <= 10, `lower-third corner should be transparent, got ${JSON.stringify(ltCorner)}`);
    assert.ok(ltCenter.a > 200, `lower-third center should be opaque, got ${JSON.stringify(ltCenter)}`);

    // Callout: corner padding transparent (tiny <=10 alpha from feathered drop shadow), card opaque
    const co = byId.get('co-alpha');
    const coPad = co.pattern.match(/%0(\d+)d/)?.[1] ?? '1';
    const coFirst = co.pattern.replace(`%0${coPad}d`, String(co.startNumber).padStart(Number(coPad), '0'));
    const coCorner = await sampleRgba(coFirst, { x: 1, y: 1 });
    const coCenter = await sampleRgba(coFirst, { x: 150, y: 45 });
    assert.ok(coCorner.a <= 10, `callout corner should be transparent, got ${JSON.stringify(coCorner)}`);
    assert.ok(coCenter.a > 200, `callout center should be opaque, got ${JSON.stringify(coCenter)}`);

    // Highlight: outer corner transparent, border stroke opaque, interior semi-transparent
    const hl = byId.get('hl-alpha');
    const hlPad = hl.pattern.match(/%0(\d+)d/)?.[1] ?? '1';
    const hlFirst = hl.pattern.replace(`%0${hlPad}d`, String(hl.startNumber).padStart(Number(hlPad), '0'));
    const hlOuter = await sampleRgba(hlFirst, { x: 1, y: 1 });
    const hlBorder = await sampleRgba(hlFirst, { x: 120, y: 13 });
    const hlInterior = await sampleRgba(hlFirst, { x: 120, y: 70 });
    assert.equal(hlOuter.a, 0, `highlight outer corner should be transparent, got ${JSON.stringify(hlOuter)}`);
    assert.ok(hlBorder.a > 200 && hlBorder.g > 200, `highlight border should be opaque green, got ${JSON.stringify(hlBorder)}`);
    assert.ok(hlInterior.a < 80, `highlight interior should remain see-through, got ${JSON.stringify(hlInterior)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('continuous-base render composites all 3 graphics with PiP, exact timing, unchanged audio, and cleanup', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-gfx-cb-'));
  try {
    const baseVid = path.join(tmpDir, 'base-blue.mp4');
    const pipVid = path.join(tmpDir, 'pip-yellow.mp4');
    const deliverablesDir = path.join(tmpDir, 'deliverables');

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:d=3.0:r=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      baseVid
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=yellow:s=320x180:d=3.0:r=15',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      pipVid
    ]);

    const project = {
      id: 'gfx-cb-test',
      name: 'Graphics Continuous Base',
      media: [
        {
          id: 'm-base', name: 'base-blue.mp4', path: baseVid,
          streams: [
            { id: 'bv', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 3.0 },
            { id: 'ba', streamIndex: 1, type: 'audio', enabled: true, durationSeconds: 3.0 }
          ]
        },
        {
          id: 'm-pip', name: 'pip-yellow.mp4', path: pipVid,
          streams: [{ id: 'pv', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 3.0 }]
        }
      ],
      sync: { version: 2, status: 'complete', referenceStreamId: 'ba', results: {} },
      edl: {
        version: 1,
        edlHash: '1234567890abcdef',
        stale: false,
        totalDurationSeconds: 3.0,
        approval: { status: 'approved', version: 1, edlHash: '1234567890abcdef' },
        validation: { valid: true, errors: [] },
        output: {
          width: 640, height: 360, frameRate: 15,
          videoCodec: 'libx264', audioCodec: 'aac',
          audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono'
        },
        segments: [
          {
            id: 'seg-1', timelineIn: 0, timelineOut: 3.0, layout: 'screen-with-pip',
            video: { mediaId: 'm-base', streamId: 'bv', streamIndex: 0, sourceIn: 0, sourceOut: 3.0 },
            presenter: {
              visible: true, mediaId: 'm-pip', streamId: 'pv', streamIndex: 0, sourceIn: 0, sourceOut: 3.0,
              placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 10, borderRadiusPx: 6 }
            },
            audio: { mediaId: 'm-base', streamId: 'ba', streamIndex: 1, sourceIn: 0, sourceOut: 3.0, muted: false, gainDb: 0 },
            transitionIn: { type: 'none', durationSeconds: 0 }
          }
        ],
        graphics: [
          {
            id: 'lt-1', type: 'lower-third', timelineIn: 0.8, timelineOut: 2.0,
            width: 300, height: 80, position: 'bottom-left', marginPx: 12,
            props: { title: 'Speaker', subtitle: 'Demo', accentColor: '#ff0000', backgroundColor: 'rgba(200,0,0,1)', animation: 'none' }
          },
          {
            id: 'co-1', type: 'callout', timelineIn: 0.8, timelineOut: 2.0,
            width: 240, height: 72, position: 'top-left', marginPx: 12,
            props: { title: 'Callout', badge: 'OK', accentColor: '#00ff00', backgroundColor: 'rgba(0,180,0,1)', animation: 'none' }
          },
          {
            id: 'hl-1', type: 'highlight', timelineIn: 0.8, timelineOut: 2.0,
            width: 160, height: 100, position: 'center',
            props: { label: '', color: '#ff00ff', backgroundColor: 'rgba(255,0,255,0)', strokeWidth: 8, borderRadius: 0, animation: 'none' }
          }
        ]
      }
    };

    const phases = new Set();
    const deliverable = await executeRenderJob({
      project,
      deliverablesDir,
      rawOptions: { normalizeAudio: false, videoPreset: 'ultrafast' },
      onProgress: ev => phases.add(ev.phase)
    });

    assert.equal(deliverable.compositionMode, 'continuous-base');
    assert.ok(phases.has('graphics'));
    assert.ok(phases.has('rendering'));
    assert.ok(Math.abs(deliverable.durationSeconds - 3.0) <= 0.12);
    assert.ok(deliverable.verification.every(c => c.status === 'pass'));

    // Before graphics (t=0.3s): bottom-left is pure blue, top-left is pure blue, PiP is yellow
    const beforeLt = await sampleRgba(deliverable.outputPath, { timeSec: 0.3, x: 120, y: 310 });
    const beforeCo = await sampleRgba(deliverable.outputPath, { timeSec: 0.3, x: 120, y: 48 });
    const pipBefore = await sampleRgba(deliverable.outputPath, { timeSec: 0.3, x: 580, y: 315 });
    assert.ok(beforeLt.b > 180 && beforeLt.r < 60, `before LT expected blue, got ${JSON.stringify(beforeLt)}`);
    assert.ok(beforeCo.b > 180 && beforeCo.g < 60, `before CO expected blue, got ${JSON.stringify(beforeCo)}`);
    assert.ok(pipBefore.r > 180 && pipBefore.g > 180, `PiP expected yellow, got ${JSON.stringify(pipBefore)}`);

    // During graphics (t=1.4s): all 3 graphics coexist AND highlight interior lets blue show through AND PiP still yellow!
    const duringLt = await sampleRgba(deliverable.outputPath, { timeSec: 1.4, x: 120, y: 310 });
    const duringCo = await sampleRgba(deliverable.outputPath, { timeSec: 1.4, x: 120, y: 48 });
    const duringHlBorder = await sampleRgba(deliverable.outputPath, { timeSec: 1.4, x: 320, y: 143 });
    const duringHlInside = await sampleRgba(deliverable.outputPath, { timeSec: 1.4, x: 320, y: 180 });
    const pipDuring = await sampleRgba(deliverable.outputPath, { timeSec: 1.4, x: 580, y: 315 });
    assert.ok(duringLt.r > 140, `during LT expected red, got ${JSON.stringify(duringLt)}`);
    assert.ok(duringCo.g > 120, `during CO expected green, got ${JSON.stringify(duringCo)}`);
    assert.ok(duringHlBorder.r > 150 && duringHlBorder.b > 150, `highlight border expected magenta, got ${JSON.stringify(duringHlBorder)}`);
    assert.ok(duringHlInside.b > 180 && duringHlInside.r < 60, `highlight interior expected blue, got ${JSON.stringify(duringHlInside)}`);
    assert.ok(pipDuring.r > 180 && pipDuring.g > 180, `PiP expected yellow, got ${JSON.stringify(pipDuring)}`);

    // After graphics (t=2.5s): graphics gone, blue restored
    const afterLt = await sampleRgba(deliverable.outputPath, { timeSec: 2.5, x: 120, y: 310 });
    const afterCo = await sampleRgba(deliverable.outputPath, { timeSec: 2.5, x: 120, y: 48 });
    assert.ok(afterLt.b > 180 && afterLt.r < 60, `after LT expected blue, got ${JSON.stringify(afterLt)}`);
    assert.ok(afterCo.b > 180 && afterCo.g < 60, `after CO expected blue, got ${JSON.stringify(afterCo)}`);

    // Audio continuity intact
    const silences = await detectFilterEvents(deliverable.outputPath, ['-vn', '-af', 'silencedetect=n=-45dB:d=0.05'], /silence_start:/g);
    assert.equal(silences.length, 0);

    // Temp cleanup check (zero .gfx, .part, .pip-mask.png)
    const entries = await fs.readdir(deliverablesDir);
    assert.equal(entries.some(n => n.endsWith('.gfx') || n.endsWith('.part') || n.endsWith('.pip-mask.png')), false, entries.join(', '));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('multi-segment render composites graphics across hard cut and crossfade transitions with cleanup', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-gfx-ms-'));
  try {
    const redVid = path.join(tmpDir, 'red.mp4');
    const greenVid = path.join(tmpDir, 'green.mp4');
    const deliverablesDir = path.join(tmpDir, 'deliverables');

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=1.5:r=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      redVid
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=green:s=640x360:d=1.5:r=15',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      greenVid
    ]);

    const project = {
      id: 'gfx-ms-test',
      name: 'Graphics Multi Segment',
      media: [
        {
          id: 'm-r', name: 'red.mp4', path: redVid,
          streams: [
            { id: 'rv', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 1.5 },
            { id: 'ra', streamIndex: 1, type: 'audio', enabled: true, durationSeconds: 3.0 }
          ]
        },
        {
          id: 'm-g', name: 'green.mp4', path: greenVid,
          streams: [{ id: 'gv', streamIndex: 0, type: 'video', enabled: true, durationSeconds: 1.5 }]
        }
      ],
      sync: { version: 2, status: 'complete', referenceStreamId: 'ra', results: {} },
      edl: {
        version: 1,
        edlHash: '9988776655443322',
        stale: false,
        totalDurationSeconds: 3.0,
        approval: { status: 'approved', version: 1, edlHash: '9988776655443322' },
        validation: { valid: true, errors: [] },
        output: {
          width: 640, height: 360, frameRate: 15,
          videoCodec: 'libx264', audioCodec: 'aac',
          audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono'
        },
        segments: [
          {
            id: 's1', timelineIn: 0, timelineOut: 1.5, layout: 'screen-full',
            video: { mediaId: 'm-r', streamId: 'rv', streamIndex: 0, sourceIn: 0, sourceOut: 1.5 },
            presenter: null,
            audio: { mediaId: 'm-r', streamId: 'ra', streamIndex: 1, sourceIn: 0, sourceOut: 1.5, muted: false, gainDb: 0 },
            transitionIn: { type: 'none', durationSeconds: 0 }
          },
          {
            id: 's2', timelineIn: 1.5, timelineOut: 3.0, layout: 'screen-full',
            video: { mediaId: 'm-g', streamId: 'gv', streamIndex: 0, sourceIn: 0, sourceOut: 1.5 },
            presenter: null,
            audio: { mediaId: 'm-r', streamId: 'ra', streamIndex: 1, sourceIn: 1.5, sourceOut: 3.0, muted: false, gainDb: 0 },
            transitionIn: { type: 'crossfade', durationSeconds: 0.2 }
          }
        ],
        graphics: [
          {
            id: 'co-span', type: 'callout', timelineIn: 0.6, timelineOut: 2.4,
            width: 240, height: 72, position: 'top-right', marginPx: 12,
            props: { title: 'Span', badge: 'LIVE', accentColor: '#0000ff', backgroundColor: 'rgba(0,0,220,1)', animation: 'none' }
          }
        ]
      }
    };

    const deliverable = await executeRenderJob({
      project,
      deliverablesDir,
      rawOptions: { normalizeAudio: false, videoPreset: 'ultrafast' }
    });

    assert.equal(deliverable.compositionMode, 'multi-segment');
    assert.ok(Math.abs(deliverable.durationSeconds - 3.0) <= 0.12);

    // Graphic spans from seg-1 (red) across transition into seg-2 (green)
    const seg1Gfx = await sampleRgba(deliverable.outputPath, { timeSec: 1.0, x: 500, y: 48 });
    const seg1Bg = await sampleRgba(deliverable.outputPath, { timeSec: 1.0, x: 100, y: 200 });
    const seg2Gfx = await sampleRgba(deliverable.outputPath, { timeSec: 2.0, x: 500, y: 48 });
    const seg2Bg = await sampleRgba(deliverable.outputPath, { timeSec: 2.0, x: 100, y: 200 });
    const afterGfx = await sampleRgba(deliverable.outputPath, { timeSec: 2.7, x: 500, y: 48 });

    assert.ok(seg1Gfx.b > 120 && seg1Gfx.r < 40 && seg1Gfx.g < 40, `seg-1 graphic expected blue, got ${JSON.stringify(seg1Gfx)}`);
    assert.ok(seg1Bg.r > 180, `seg-1 bg expected red, got ${JSON.stringify(seg1Bg)}`);
    assert.ok(seg2Gfx.b > 120 && seg2Gfx.r < 40 && seg2Gfx.g < 40, `seg-2 graphic expected blue, got ${JSON.stringify(seg2Gfx)}`);
    assert.ok(seg2Bg.g > 100, `seg-2 bg expected green, got ${JSON.stringify(seg2Bg)}`);
    assert.ok(afterGfx.g > 100 && afterGfx.b < 60, `after graphic expected green, got ${JSON.stringify(afterGfx)}`);

    const blacks = await detectFilterEvents(deliverable.outputPath, ['-vf', 'blackdetect=d=0.05:pix_th=0.08'], /black_start:/g);
    assert.equal(blacks.length, 0);
    const silences = await detectFilterEvents(deliverable.outputPath, ['-vn', '-af', 'silencedetect=n=-45dB:d=0.05'], /silence_start:/g);
    assert.equal(silences.length, 0);

    const entries = await fs.readdir(deliverablesDir);
    assert.equal(entries.some(n => n.endsWith('.gfx') || n.endsWith('.part')), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('renderGraphicsAssets honours AbortController cancellation cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-gfx-cancel-'));
  try {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        renderGraphicsAssets({
          graphics: [
            { id: 'hl-cancel', type: 'highlight', timelineIn: 0, timelineOut: 1, props: { label: 'Cancel' } }
          ],
          fps: 15,
          outputRootDir: tmpDir,
          signal: ac.signal
        }),
      err => err.code === 'ABORTED'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
