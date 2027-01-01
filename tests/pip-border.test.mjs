import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_PIP_BORDER,
  applyEdlApproval,
  planProjectEdl,
  resolveCircularBorderWidthPx,
  validateEdl,
  validatePipBorder
} from '../server/edl.mjs';
import { executeRenderJob, resolvePresenterPipGeometry } from '../server/render.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    child.stdout.on('data', c => chunks.push(c));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { if (err.length < 8192) err += c; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(err || `exit ${code}`)));
  });
}

async function sampleRgbFrame(videoPath, timeSec, width, height) {
  return runFfmpeg([
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(timeSec),
    '-i', videoPath,
    '-frames:v', '1',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1'
  ]);
}

function getPx(buf, width, x, y) {
  const ix = Math.max(0, Math.min(width - 1, Math.round(x)));
  const iy = Math.max(0, Math.round(y));
  const off = (iy * width + ix) * 3;
  return [buf[off], buf[off + 1], buf[off + 2]];
}

function makeProject(screenPath, presPath, presOffset = 0, duration = 2) {
  return {
    id: 'pip-border-test',
    name: 'PiP Border Test',
    media: [
      {
        id: 'm-scr', name: 'screen.mp4', path: screenPath, sizeBytes: 1024, durationSeconds: duration,
        streams: [
          { id: 'scr:0', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', sourceLabel: 'Screen', durationSeconds: duration, width: 1280, height: 720 },
          { id: 'scr:1', streamIndex: 1, type: 'audio', enabled: true, category: 'audio', priority: 'primary', sourceLabel: 'Audio', durationSeconds: duration, sampleRate: 48000, channels: 1 }
        ]
      },
      {
        id: 'm-pres', name: 'presenter.mp4', path: presPath, sizeBytes: 1024, durationSeconds: duration,
        streams: [
          { id: 'pres:0', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'primary', sourceLabel: 'Presenter', durationSeconds: duration, width: 640, height: 480 }
        ]
      }
    ],
    sync: {
      version: 2, status: 'complete', referenceStreamId: 'scr:1',
      results: {
        'scr:1': { streamId: 'scr:1', offsetSeconds: 0, status: 'reference', verificationState: 'reference', manual: false, confidence: 1 },
        'scr:0': { streamId: 'scr:0', offsetSeconds: 0, status: 'synchronized', verificationState: 'inherited_same_source', manual: false, confidence: 1, method: 'same-source' },
        'pres:0': { streamId: 'pres:0', offsetSeconds: presOffset, status: 'synchronized', verificationState: 'verified_auto', manual: false, confidence: 0.99, method: 'audio-waveform' }
      }
    },
    agentState: { instruction: '', answers: {}, approvals: {}, planHistory: [], lastPlan: null }
  };
}

test('validatePipBorder enforces strict hex color, width bounds, opacity bounds, and backward-compatible disabled default', () => {
  assert.deepEqual(validatePipBorder(undefined), { valid: true, errors: [], normalized: null });
  assert.deepEqual(validatePipBorder(null), { valid: true, errors: [], normalized: null });
  assert.deepEqual(validatePipBorder(false), { valid: true, errors: [], normalized: null });

  const def = validatePipBorder({ enabled: true });
  assert.equal(def.valid, true);
  assert.deepEqual(def.normalized, { enabled: true, color: '#FFFFFF', width: 4, opacity: 1 });

  const custom = validatePipBorder({ enabled: true, color: '#a9ec66', width: 8, opacity: 0.85 });
  assert.equal(custom.valid, true);
  assert.deepEqual(custom.normalized, { enabled: true, color: '#A9EC66', width: 8, opacity: 0.85 });

  assert.equal(validatePipBorder('white').valid, false);
  assert.equal(validatePipBorder({ enabled: true, color: '#FFF' }).valid, false);
  assert.equal(validatePipBorder({ enabled: true, color: 'red' }).valid, false);
  assert.equal(validatePipBorder({ enabled: true, color: '#GGGGGG' }).valid, false);
  assert.equal(validatePipBorder({ enabled: true, width: 0 }).valid, false);
  assert.equal(validatePipBorder({ enabled: true, width: -3 }).valid, false);
  assert.equal(validatePipBorder({ enabled: true, width: 50 }).valid, false);
  assert.equal(validatePipBorder({ enabled: true, opacity: 0 }).valid, false);
  assert.equal(validatePipBorder({ enabled: true, opacity: 1.5 }).valid, false);
  assert.equal(DEFAULT_PIP_BORDER.enabled, false);
});

test('resolvePresenterPipGeometry scales circular border across 720p, 1080p, portrait, small/large PiP, and skips non-circle', () => {
  const g1080 = resolvePresenterPipGeometry(
    { position: 'bottom-right', widthRatio: 0.2, marginPx: 28, shape: 'circle', border: { enabled: true, color: '#FFFFFF', width: 4, opacity: 1 } },
    1920, 1080
  );
  assert.equal(g1080.width, 384);
  assert.equal(g1080.border.renderedWidthPx, 4);

  const g720 = resolvePresenterPipGeometry(
    { position: 'bottom-right', widthRatio: 0.2, marginPx: 20, shape: 'circle', border: { enabled: true, color: '#FFFFFF', width: 4, opacity: 1 } },
    1280, 720
  );
  assert.equal(g720.width, 256);
  assert.equal(g720.border.renderedWidthPx, 3);

  const gPortrait = resolvePresenterPipGeometry(
    { position: 'bottom-right', widthRatio: 0.28, marginPx: 24, shape: 'circle', border: { enabled: true, color: '#A9EC66', width: 4, opacity: 1 } },
    1080, 1920
  );
  assert.equal(gPortrait.width, 302);
  assert.equal(gPortrait.border.renderedWidthPx, 3);
  assert.equal(gPortrait.border.color, '#A9EC66');

  const gLarge = resolvePresenterPipGeometry(
    { position: 'bottom-right', widthRatio: 0.35, marginPx: 28, shape: 'circle', border: { enabled: true, color: '#FFFFFF', width: 4, opacity: 1 } },
    1920, 1080
  );
  assert.equal(gLarge.border.renderedWidthPx, 7);

  // Scales proportionally (24 * 100 / 384 = 6.25 -> 6px) and never exceeds 12% cap
  assert.equal(resolveCircularBorderWidthPx(24, 100), 6);
  assert.ok(resolveCircularBorderWidthPx(24, 100) <= 12);

  // Non-circular shapes NEVER get a circular border
  const gRect = resolvePresenterPipGeometry(
    { position: 'bottom-right', widthRatio: 0.25, marginPx: 20, shape: 'rounded-rect', border: { enabled: true, color: '#FFFFFF', width: 4, opacity: 1 } },
    1920, 1080
  );
  assert.equal(gRect.border, null);

  // Disabled border stays null
  const gOff = resolvePresenterPipGeometry(
    { position: 'bottom-right', widthRatio: 0.2, marginPx: 28, shape: 'circle', border: { enabled: false, color: '#FFFFFF', width: 4, opacity: 1 } },
    1920, 1080
  );
  assert.equal(gOff.border, null);
});

test('EDL keeps border OFF by default, preserves backward compatibility, and invalidates approval on border change', async () => {
  const proj = makeProject('scr.mp4', 'pres.mp4', 0, 10);
  const baseEdl = await planProjectEdl(proj, { overrides: { pipShape: 'circle' } });
  const pipSeg = baseEdl.segments.find(s => s.presenter?.visible);
  assert.equal(pipSeg.presenter.placement.border, undefined);
  assert.equal(baseEdl.strategy.pipBorder, undefined);

  // Explicitly approve baseline circular EDL
  proj.edl = applyEdlApproval(baseEdl, { decision: 'approved', version: baseEdl.version, edlHash: baseEdl.edlHash });
  assert.equal(proj.edl.approval.status, 'approved');

  // Enable border -> new version, hash changes, approval invalidated!
  const borderedEdl = await planProjectEdl(proj, {
    overrides: { pipShape: 'circle', pipBorder: { enabled: true, color: '#A9EC66', width: 6, opacity: 0.9 } }
  });
  assert.equal(borderedEdl.approval.status, 'invalidated');
  assert.notEqual(borderedEdl.edlHash, baseEdl.edlHash);
  assert.deepEqual(borderedEdl.strategy.pipBorder, { enabled: true, color: '#A9EC66', width: 6, opacity: 0.9 });
  assert.deepEqual(
    borderedEdl.segments.find(s => s.presenter?.visible).presenter.placement.border,
    { enabled: true, color: '#A9EC66', width: 6, opacity: 0.9 }
  );
  assert.equal(validateEdl(borderedEdl).valid, true);

  // Bad border rejected by validateEdl
  const invalidEdl = structuredClone(borderedEdl);
  invalidEdl.overrides.pipBorder = { enabled: true, color: 'not-hex', width: 99 };
  assert.equal(validateEdl(invalidEdl).valid, false);
});

test('deterministic synthetic FFmpeg renders verify white border, custom lime border, border-off baseline, portrait, and hidden PiP', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-pip-border-'));
  try {
    const scrPath = path.join(dir, 'scr-blue.mp4');
    const presPath = path.join(dir, 'pres-green.mp4');
    // Solid dark blue screen (#102040) and solid medium green presenter (#208040)
    await runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x102040:s=1280x720:d=2:r=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=48000',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', scrPath
    ]);
    await runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x208040:s=640x480:d=2:r=15',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      presPath
    ]);

    const delivDir = path.join(dir, 'deliv');
    const renderVariant = async (name, { width = 1280, height = 720, pipScale = 0.25, pipBorder = null, presenterVisible = true }) => {
      const proj = makeProject(scrPath, presPath, 0, 2);
      const edl = await planProjectEdl(proj, {
        overrides: {
          pipShape: 'circle',
          pipScale,
          pipPosition: 'bottom-right',
          ...(pipBorder ? { pipBorder } : {})
        }
      });
      edl.output.width = width;
      edl.output.height = height;
      edl.output.frameRate = 15;
      if (!presenterVisible) {
        for (const s of edl.segments) {
          if (s.presenter) s.presenter.visible = false;
        }
      }
      proj.edl = applyEdlApproval(edl, { decision: 'approved', version: edl.version, edlHash: edl.edlHash });
      const deliv = await executeRenderJob({ project: proj, deliverablesDir: delivDir, rawOptions: { normalizeAudio: false } });
      const buf = await sampleRgbFrame(deliv.outputPath, 1.0, width, height);
      // Clean temp border/mask PNGs verified
      const entries = await fs.readdir(delivDir);
      assert.equal(entries.some(e => e.endsWith('.pip-mask.png') || e.includes('-border_')), false, `${name}: leftover temp mask/border PNG`);
      return { deliv, buf, width, height };
    };

    // 1. Border OFF baseline (no border metadata, rim is green/blue NOT white)
    const off = await renderVariant('off', { pipBorder: { enabled: false, color: '#FFFFFF', width: 6, opacity: 1 } });
    const gOff = resolvePresenterPipGeometry(off.deliv.compositionMetadata.presenterLayouts[0], 1280, 720);
    assert.equal(off.deliv.compositionMetadata.presenterLayouts[0].border, undefined);
    const rimOff = getPx(off.buf, 1280, gOff.x + gOff.width / 2, gOff.y + 3);
    assert.ok(rimOff[0] < 90 && rimOff[1] > 100, `off rim should be green presenter, got ${rimOff}`);

    // 2. White border ON (1280x720, scale 0.25 -> 320px dia, width 8 -> 7px ring)
    const white = await renderVariant('white', { pipBorder: { enabled: true, color: '#FFFFFF', width: 8, opacity: 1 } });
    const layoutW = white.deliv.compositionMetadata.presenterLayouts[0];
    assert.equal(layoutW.border.enabled, true);
    assert.equal(layoutW.border.color, '#FFFFFF');
    const cx = layoutW.x + layoutW.width / 2;
    const cy = layoutW.y + layoutW.height / 2;
    const rMid = layoutW.width / 2 - 1 - layoutW.border.renderedWidthPx / 2;
    for (const [dx, dy] of [[rMid, 0], [-rMid, 0], [0, rMid], [0, -rMid]]) {
      const [r, g, b] = getPx(white.buf, 1280, cx + dx, cy + dy);
      assert.ok(r > 210 && g > 210 && b > 210, `expected bright white ring at (${dx},${dy}), got [${r},${g},${b}]`);
    }
    // Outer square corner MUST remain dark blue background (zero rectangular artifact!)
    const [cr, cg, cb] = getPx(white.buf, 1280, layoutW.x + 2, layoutW.y + 2);
    assert.ok(cr < 40 && cg < 60 && cb > 40, `outer corner should stay dark blue background, got [${cr},${cg},${cb}]`);
    // Center face MUST stay green presenter
    const [fr, fg] = getPx(white.buf, 1280, cx, cy);
    assert.ok(fg > 100 && fr < 80, `center should stay green presenter, got [${fr},${fg}]`);

    // 3. Custom lime border on PORTRAIT 1080x1920
    const portrait = await renderVariant('portrait', {
      width: 1080, height: 1920, pipScale: 0.30,
      pipBorder: { enabled: true, color: '#A9EC66', width: 10, opacity: 1 }
    });
    const layoutP = portrait.deliv.compositionMetadata.presenterLayouts[0];
    const pcx = layoutP.x + layoutP.width / 2;
    const pcy = layoutP.y + layoutP.height / 2;
    const prMid = layoutP.width / 2 - 1 - layoutP.border.renderedWidthPx / 2;
    const [lr, lg, lb] = getPx(portrait.buf, 1080, pcx, pcy - prMid);
    assert.ok(lg > lr && lg > lb && lg > 180, `expected lime border on portrait, got [${lr},${lg},${lb}]`);

    // 4. Hidden PiP leaves ZERO stray border pixels
    const hidden = await renderVariant('hidden', {
      pipBorder: { enabled: true, color: '#FFFFFF', width: 10, opacity: 1 },
      presenterVisible: false
    });
    assert.equal(hidden.deliv.compositionMetadata.presenterLayouts.length, 0);
    const [hr, hg, hb] = getPx(hidden.buf, 1280, cx, cy - rMid);
    assert.ok(hr < 40 && hg < 60 && hb > 40, `hidden PiP must leave dark blue background, got [${hr},${hg},${hb}]`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
