import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  extractRealTimelineFramePng,
  renderGraphicPreviewStill,
  resolveEdlFrameSources,
  resolveGraphicPixelCoords,
  suggestProjectGraphics
} from '../server/graphics-author.mjs';
import { applyEdlApproval, computeEdlHash, planProjectEdl } from '../server/edl.mjs';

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

function samplePngBufferRgba(pngBuf, x, y) {
  return new Promise((resolve, reject) => {
    const ch = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1', '-vf', `crop=2:2:${x}:${y},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let err = '';
    ch.stdout.on('data', c => chunks.push(c));
    ch.stderr.setEncoding('utf8');
    ch.stderr.on('data', c => { err += c; });
    ch.on('error', reject);
    ch.on('close', code => {
      if (code !== 0) return reject(new Error(err));
      const b = Buffer.concat(chunks);
      resolve({ r: b[0] ?? 0, g: b[1] ?? 0, b: b[2] ?? 0, a: b[3] ?? 0 });
    });
    ch.stdin.end(pngBuf);
  });
}

test('suggestProjectGraphics generates honest deterministic drafts and supports custom providers', async () => {
  const project = { id: 'p1', name: 'SCCM Tutorial' };
  const edl = {
    totalDurationSeconds: 120,
    instruction: 'Highlight the deployment wizard',
    output: { width: 1920, height: 1080 },
    sources: {
      presenterPrimary: { sourceLabel: 'Harshith', mediaName: 'nokia.mp4' }
    },
    segments: [
      { id: 'seg-1', timelineIn: 0, timelineOut: 47.4, layout: 'screen-full', presenter: null },
      {
        id: 'seg-2', timelineIn: 47.4, timelineOut: 120, layout: 'screen-with-pip',
        presenter: { visible: true, sourceLabel: 'Harshith', mediaName: 'nokia.mp4' }
      }
    ]
  };

  const res = await suggestProjectGraphics(project, edl);
  assert.equal(res.provider.kind, 'deterministic');
  assert.match(res.note, /not automatically detected/i);
  assert.equal(res.drafts.length, 3);

  const lt = res.drafts.find(d => d.type === 'lower-third');
  assert.equal(lt.props.title, 'Harshith');
  assert.equal(lt.props.subtitle, 'SCCM Tutorial');
  assert.equal(lt.timelineIn, 47.4);
  assert.equal(lt.timelineOut, 51.4);

  const co = res.drafts.find(d => d.type === 'callout');
  assert.equal(co.props.body, 'Highlight the deployment wizard');

  const hl = res.drafts.find(d => d.type === 'highlight');
  assert.equal(hl.position, 'custom');
  assert.equal(typeof hl.x, 'number');
  assert.equal(typeof hl.y, 'number');

  // Custom future AI provider interface
  const customProvider = {
    id: 'mock-llm',
    kind: 'model',
    label: 'Mock AI Provider',
    suggest: async () => [
      { id: 'ai-co-1', type: 'callout', timelineIn: 10, timelineOut: 14, props: { title: 'Spoken insight' } }
    ]
  };
  const customRes = await suggestProjectGraphics(project, edl, customProvider);
  assert.equal(customRes.provider.kind, 'model');
  assert.equal(customRes.drafts[0].id, 'ai-co-1');
});

test('resolveEdlFrameSources maps timeline timestamps accurately with sourceIn offsets and crossfade transitions', () => {
  const project = {
    media: [
      { id: 'm-scr', name: 'screen.mp4', path: 'C:/media/screen.mp4', durationSeconds: 100, streams: [{ id: 'sv', streamIndex: 0, durationSeconds: 100 }] },
      { id: 'm-cam', name: 'cam.mp4', path: 'C:/media/cam.mp4', durationSeconds: 40, streams: [{ id: 'cv', streamIndex: 0, durationSeconds: 40 }] }
    ]
  };
  const edl = {
    totalDurationSeconds: 100,
    output: { width: 1280, height: 720 },
    segments: [
      {
        id: 'seg-1', timelineIn: 0, timelineOut: 47.402, layout: 'screen-full',
        video: { mediaId: 'm-scr', streamId: 'sv', streamIndex: 0, sourceIn: 0, sourceDurationSeconds: 100 },
        presenter: null,
        transitionIn: { type: 'none', durationSeconds: 0 }
      },
      {
        id: 'seg-2', timelineIn: 47.402, timelineOut: 87.402, layout: 'screen-with-pip',
        video: { mediaId: 'm-scr', streamId: 'sv', streamIndex: 0, sourceIn: 47.402, sourceDurationSeconds: 100 },
        presenter: { visible: true, mediaId: 'm-cam', streamId: 'cv', streamIndex: 0, sourceIn: 0, sourceDurationSeconds: 40, placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 20, borderRadiusPx: 8 } },
        transitionIn: { type: 'crossfade', durationSeconds: 0.25 }
      }
    ]
  };

  // Inside segment 1: no presenter, no transition
  const f1 = resolveEdlFrameSources(project, edl, 10.5);
  assert.equal(f1.segmentId, 'seg-1');
  assert.equal(f1.base.sourceTimeSeconds, 10.5);
  assert.equal(f1.presenter, null);
  assert.equal(f1.transition, null);

  // Mid-crossfade at segment 2 start (47.502s = 0.1s into seg-2)
  const f2 = resolveEdlFrameSources(project, edl, 47.502);
  assert.equal(f2.segmentId, 'seg-2');
  assert.equal(f2.base.sourceTimeSeconds, 47.502);
  assert.equal(f2.presenter.sourceTimeSeconds, 0.1); // NOT 47.502!
  assert.equal(f2.transition.type, 'crossfade');
  assert.ok(Math.abs(f2.transition.progress - 0.4) < 0.01);
  assert.equal(f2.transition.fromSegmentId, 'seg-1');

  // Deep inside segment 2 (60.0s): past transition, presenter mapped relative to sourceIn
  const f3 = resolveEdlFrameSources(project, edl, 60.0);
  assert.equal(f3.base.sourceTimeSeconds, 60.0);
  assert.ok(Math.abs(f3.presenter.sourceTimeSeconds - 12.598) < 0.002);
  assert.equal(f3.transition, null);

  // Pixel coordinate helper parity
  const coords = resolveGraphicPixelCoords({ position: 'bottom-right', width: 200, height: 100, marginPx: 20 }, 1280, 720);
  assert.deepEqual(coords, { x: 1060, y: 600 });
});

test('extractRealTimelineFramePng and renderGraphicPreviewStill produce accurate composited & transparent PNGs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-gfx-preview-'));
  try {
    const scrA = path.join(tmpDir, 'scrA.mp4');
    const scrB = path.join(tmpDir, 'scrB.mp4');
    const pip = path.join(tmpDir, 'pip.mp4');
    await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=2:r=15', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', scrA]);
    await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=640x360:d=2:r=15', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', scrB]);
    await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=yellow:s=320x180:d=2:r=15', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', pip]);

    const project = {
      media: [
        { id: 'ma', name: 'scrA.mp4', path: scrA, durationSeconds: 2, streams: [{ id: 'av', streamIndex: 0, durationSeconds: 2 }] },
        { id: 'mb', name: 'scrB.mp4', path: scrB, durationSeconds: 2, streams: [{ id: 'bv', streamIndex: 0, durationSeconds: 2 }] },
        { id: 'mp', name: 'pip.mp4', path: pip, durationSeconds: 2, streams: [{ id: 'pv', streamIndex: 0, durationSeconds: 2 }] }
      ]
    };
    const edl = {
      totalDurationSeconds: 4,
      output: { width: 640, height: 360 },
      segments: [
        {
          id: 's1', timelineIn: 0, timelineOut: 2, layout: 'screen-full',
          video: { mediaId: 'ma', streamId: 'av', streamIndex: 0, sourceIn: 0, sourceDurationSeconds: 2 },
          presenter: null, transitionIn: { type: 'none', durationSeconds: 0 }
        },
        {
          id: 's2', timelineIn: 2, timelineOut: 4, layout: 'screen-with-pip',
          video: { mediaId: 'mb', streamId: 'bv', streamIndex: 0, sourceIn: 0, sourceDurationSeconds: 2 },
          presenter: { visible: true, mediaId: 'mp', streamId: 'pv', streamIndex: 0, sourceIn: 0, sourceDurationSeconds: 2, placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 10, borderRadiusPx: 6 } },
          transitionIn: { type: 'crossfade', durationSeconds: 0.4 }
        }
      ]
    };

    // Seg 1 frame at t=1.0: pure red
    const f1 = await extractRealTimelineFramePng({ project, edl, timelineSeconds: 1.0 });
    const c1 = await samplePngBufferRgba(f1.pngBuffer, 320, 180);
    assert.ok(c1.r > 180 && c1.b < 60, JSON.stringify(c1));

    // Mid-crossfade at t=2.2 (p=0.5): blended red/blue + yellow PiP!
    const f2 = await extractRealTimelineFramePng({ project, edl, timelineSeconds: 2.2 });
    const c2Center = await samplePngBufferRgba(f2.pngBuffer, 320, 180);
    const c2Pip = await samplePngBufferRgba(f2.pngBuffer, 580, 315);
    assert.ok(c2Center.r > 50 && c2Center.b > 50, `expected crossfade blend, got ${JSON.stringify(c2Center)}`);
    assert.ok(c2Pip.r > 180 && c2Pip.g > 180, `expected yellow PiP, got ${JSON.stringify(c2Pip)}`);

    // Concurrent single-flight Remotion renderStill calls both succeed cleanly with transparency
    const [p1, p2] = await Promise.all([
      renderGraphicPreviewStill({
        graphic: { id: 'lt-p', type: 'lower-third', timelineIn: 0, timelineOut: 2, width: 320, height: 80, position: 'bottom-left', props: { title: 'One', animation: 'none' } },
        fps: 15
      }),
      renderGraphicPreviewStill({
        graphic: { id: 'hl-p', type: 'highlight', timelineIn: 0, timelineOut: 2, width: 200, height: 120, position: 'center', props: { label: '', color: '#00ff00', strokeWidth: 6, borderRadius: 0, backgroundColor: 'rgba(0,255,0,0)', animation: 'none' } },
        fps: 15
      })
    ]);
    const ltCorner = await samplePngBufferRgba(p1.pngBuffer, 1, 1);
    const hlInside = await samplePngBufferRgba(p2.pngBuffer, 100, 60);
    assert.ok(ltCorner.a <= 10, `expected transparent corner, got ${JSON.stringify(ltCorner)}`);
    assert.equal(hlInside.a, 0, `expected transparent highlight interior, got ${JSON.stringify(hlInside)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('saving graphics via planProjectEdl persists graphics, preserves across overrides, and invalidates approval', async () => {
  const project = {
    id: 'edl-gfx-persist',
    name: 'Persist Test',
    media: [
      {
        id: 'm1', name: 'scr.mp4', durationSeconds: 10,
        streams: [
          { id: 'v1', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', syncReference: false, durationSeconds: 10, width: 1920, height: 1080 },
          { id: 'a1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: true, durationSeconds: 10, sampleRate: 48000, channels: 1 }
        ]
      }
    ],
    sync: {
      version: 2, status: 'complete', referenceStreamId: 'a1',
      results: {
        a1: { streamId: 'a1', offsetSeconds: 0, status: 'reference', confidence: 1, method: 'reference', manual: false },
        v1: { streamId: 'v1', offsetSeconds: 0, status: 'synchronized', confidence: 1, method: 'same-source', manual: false }
      }
    }
  };

  // v1: no graphics -> omitted cleanly
  const v1 = await planProjectEdl(project);
  assert.equal(v1.graphics, undefined);
  const v1Approved = applyEdlApproval(v1, { decision: 'approved', version: v1.version, edlHash: v1.edlHash });
  assert.equal(v1Approved.approval.status, 'approved');
  project.edl = v1Approved;

  // v2: save graphics -> invalidates v1 approval and updates hash
  const gfx = [{ id: 'lt-1', type: 'lower-third', timelineIn: 1, timelineOut: 4, width: 520, height: 100, position: 'bottom-left', props: { title: 'Saved Title' } }];
  const v2 = await planProjectEdl(project, { changeType: 'graphics-update', overrides: { graphics: gfx } });
  assert.equal(v2.version, 2);
  assert.equal(v2.approval.status, 'invalidated');
  assert.notEqual(v2.edlHash, v1.edlHash);
  assert.equal(v2.graphics.length, 1);
  assert.equal(v2.graphics[0].props.title, 'Saved Title');
  project.edl = v2;

  // v3: unrelated override preserves saved graphics
  const v3 = await planProjectEdl(project, { overrides: { transitionStyle: 'cut' } });
  assert.equal(v3.graphics.length, 1);
  assert.equal(v3.graphics[0].id, 'lt-1');

  // Hash without graphics stays strictly equal to baseline formula
  const stripped = { ...v1 };
  assert.equal(computeEdlHash(stripped), v1.edlHash);
});
