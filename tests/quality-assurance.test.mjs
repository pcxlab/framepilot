import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  MISSING_CAPTION_SCHEMA_FIELDS,
  QA_CLASSIFICATIONS,
  analyzeFrameBuffer,
  buildSamplePlan,
  decideQaApproval,
  inspectPresenterMaskGeometry,
  loadQaReports,
  runQualityAssurance,
  validateCaptionsForQa
} from '../server/quality-assurance.mjs';
import { executeRenderJob, resolvePresenterPipGeometry } from '../server/render.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-qa-test-'));
}

function makeRgbBuffer(w, h, fillFn) {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fillFn(x, y);
      const i = (y * w + x) * 3;
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
    }
  }
  return buf;
}

function baseProject(screenPath, overrides = {}) {
  return {
    id: 'qa-proj-1',
    name: 'QA Test',
    media: screenPath
      ? [
          {
            id: 'm-screen',
            name: 'screen.mp4',
            path: screenPath,
            durationSeconds: 4,
            streams: [
              { id: 'm-screen:0', streamIndex: 0, type: 'video', enabled: true },
              { id: 'm-screen:1', streamIndex: 1, type: 'audio', enabled: true }
            ]
          }
        ]
      : [],
    sync: {
      version: 1,
      status: 'complete',
      results: {
        'm-screen:1': {
          streamId: 'm-screen:1',
          verificationState: 'reference',
          offsetSeconds: 0,
          manual: false,
          confidence: 1
        }
      }
    },
    edl: {
      version: 2,
      edlHash: '1122334455667788',
      totalDurationSeconds: 4,
      output: {
        width: 320,
        height: 180,
        frameRate: 15,
        videoCodec: 'libx264',
        audioSampleRate: 48000,
        audioChannels: 1
      },
      segments: [
        {
          id: 'seg-1',
          index: 0,
          timelineIn: 0,
          timelineOut: 4,
          video: { mediaId: 'm-screen', streamId: 'm-screen:0', streamIndex: 0, sourceIn: 0, sourceOut: 4 },
          presenter: null,
          audio: { mediaId: 'm-screen', streamId: 'm-screen:1', streamIndex: 1, sourceIn: 0, sourceOut: 4, muted: false }
        }
      ],
      graphics: [],
      ...overrides
    },
    deliverables: []
  };
}

test('buildSamplePlan includes start, end, segments, graphics boundaries, presenter transitions, and suspicious timestamps', () => {
  const plan = buildSamplePlan({
    durationSeconds: 20,
    edl: {
      segments: [
        { id: 's1', timelineIn: 0, timelineOut: 10, presenter: { visible: false } },
        { id: 's2', timelineIn: 10, timelineOut: 20, presenter: { visible: true } }
      ],
      graphics: [
        { id: 'g1', timelineIn: 4, timelineOut: 8 }
      ]
    },
    technicalFindings: {
      blackRegions: [{ startSeconds: 14, endSeconds: 16, durationSeconds: 2 }]
    },
    options: { intervalSeconds: 10, maxSamples: 20 }
  });

  const allReasons = plan.flatMap(p => p.reasons);
  assert.ok(allReasons.includes('start'));
  assert.ok(allReasons.includes('end'));
  assert.ok(allReasons.includes('suspicious_black_region'));
  assert.ok(allReasons.includes('presenter_transition:s2'));
  assert.ok(allReasons.includes('graphic_appear:g1'));
  assert.ok(allReasons.includes('graphic_disappear:g1'));
  assert.ok(plan.length <= 20);
});

test('analyzeFrameBuffer detects black frames, letterboxing, and pillarboxing', () => {
  const black = makeRgbBuffer(80, 60, () => [2, 2, 2]);
  assert.equal(analyzeFrameBuffer(black, 80, 60).isMostlyBlack, true);

  const letterboxed = makeRgbBuffer(80, 60, (_, y) => (y < 6 || y >= 54 ? [0, 0, 0] : [120, 140, 160]));
  const lb = analyzeFrameBuffer(letterboxed, 80, 60);
  assert.equal(lb.hasLetterbox, true);
  assert.equal(lb.hasPillarbox, false);

  const pillarboxed = makeRgbBuffer(80, 60, x => (x < 8 || x >= 72 ? [0, 0, 0] : [120, 140, 160]));
  const pb = analyzeFrameBuffer(pillarboxed, 80, 60);
  assert.equal(pb.hasPillarbox, true);
  assert.equal(pb.hasLetterbox, false);
});

test('inspectPresenterMaskGeometry distinguishes circular vs rectangular masks and flags ambiguous contrast', () => {
  const w = 160;
  const h = 120;
  const pip = { x: 80, y: 40, width: 60, height: 60 };
  const cx = pip.x + pip.width / 2;
  const cy = pip.y + pip.height / 2;
  const r = pip.width / 2;

  // Circular presenter (bright skin-ish circle on dark blue background)
  const circularBuf = makeRgbBuffer(w, h, (x, y) => {
    const inside = Math.hypot(x - cx, y - cy) <= r;
    return inside ? [220, 180, 150] : [20, 40, 80];
  });
  const circRes = inspectPresenterMaskGeometry(circularBuf, w, h, pip, w, h);
  assert.equal(circRes.detectedShape, 'circular_or_heavily_rounded');

  // Rectangular presenter (bright box on dark blue background)
  const rectBuf = makeRgbBuffer(w, h, (x, y) => {
    const inside = x >= pip.x && x < pip.x + pip.width && y >= pip.y && y < pip.y + pip.height;
    return inside ? [220, 180, 150] : [20, 40, 80];
  });
  const rectRes = inspectPresenterMaskGeometry(rectBuf, w, h, pip, w, h);
  assert.equal(rectRes.detectedShape, 'rectangular');

  // Ambiguous low-contrast background
  const flatBuf = makeRgbBuffer(w, h, () => [30, 35, 40]);
  const ambRes = inspectPresenterMaskGeometry(flatBuf, w, h, pip, w, h);
  assert.equal(ambRes.status, 'not_verified');
});

test('validateCaptionsForQa handles empty, invalid timing, clipping, overlaps, and unrendered captions honestly', () => {
  // Empty / absent
  const empty = validateCaptionsForQa({ edl: { totalDurationSeconds: 10 }, outW: 1920, outH: 1080 });
  assert.equal(empty.check.status, 'not_applicable');
  assert.deepEqual(empty.missingSchemaFields, MISSING_CAPTION_SCHEMA_FIELDS);

  // Present with clipping + overlap + unrendered
  const bad = validateCaptionsForQa({
    edl: {
      totalDurationSeconds: 10,
      segments: [
        {
          id: 's1',
          timelineIn: 0,
          timelineOut: 10,
          presenter: { visible: true, placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 20 } }
        }
      ],
      graphics: [
        { id: 'g1', timelineIn: 0, timelineOut: 5, width: 400, height: 100, position: 'bottom-left', marginPx: 20 }
      ],
      captions: [
        { id: 'c1', text: '', startSeconds: 12, endSeconds: 14 },
        { id: 'c2', text: 'Overlaps and clips', startSeconds: 1, endSeconds: 4, box: { x: 100, y: 990, width: 1900, height: 120 } }
      ]
    },
    outW: 1920,
    outH: 1080,
    renderedWithCaptions: false
  });
  assert.equal(bad.check.status, 'fail');
  const ids = bad.findings.map(f => f.id);
  assert.ok(ids.includes('cap-missing-text-c1'));
  assert.ok(ids.includes('cap-timing-c1'));
  assert.ok(ids.includes('cap-clip-c2'));
  assert.ok(ids.includes('cap-overlap-pip-c2-s1'));
  assert.ok(ids.includes('cap-overlap-gfx-c2-g1'));
  assert.ok(ids.includes('cap-unrendered'));
});

test('runQualityAssurance verifies real rendered video, catches defects, never mutates EDL/sync, and enforces explicit human approval', async () => {
  const dir = await makeTempDir();
  try {
    // 1. Valid synthetic clip (4s, 320x180, 15fps, audio + video)
    const clipPath = path.join(dir, 'good.mp4');
    await runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      '-t', '4', clipPath
    ]);

    const project = baseProject(clipPath);
    const edlBefore = JSON.stringify(project.edl);
    const syncBefore = JSON.stringify(project.sync);

    const report = await runQualityAssurance({
      project,
      execution: { id: 'exec-1', outputPath: clipPath },
      outputPath: clipPath,
      workspaceDir: dir,
      samplingOptions: { intervalSeconds: 2, maxSamples: 6, saveFrames: true }
    });

    assert.equal(report.executionId, 'exec-1');
    assert.equal(report.qualityApproved, false, 'automated pass must never auto-approve quality');
    assert.equal(report.humanApproval.status, 'pending');
    assert.equal(report.visualVerification.automatedPixelInspectionPerformed, true);
    assert.equal(report.visualVerification.semanticReviewPerformed, false);
    assert.ok(report.sampledFrames.filter(f => f.decodeOk).length >= 2);
    assert.equal(JSON.stringify(project.edl), edlBefore);
    assert.equal(JSON.stringify(project.sync), syncBefore);

    // Rerun QA produces a second report without overwriting the first
    const rerun = await runQualityAssurance({
      project,
      execution: { id: 'exec-1', outputPath: clipPath },
      outputPath: clipPath,
      workspaceDir: dir,
      samplingOptions: { intervalSeconds: 2, maxSamples: 4, saveFrames: false }
    });
    assert.notEqual(rerun.qaId, report.qaId);
    const store = await loadQaReports(dir, project.id);
    assert.equal(store.reports.length, 2);

    // Explicit human approval works when report is not failed
    if (report.overallStatus !== 'fail') {
      const approved = await decideQaApproval(dir, project.id, report.qaId, { decision: 'approved', note: 'Reviewed frames.' });
      assert.equal(approved.qualityApproved, true);
      assert.equal(approved.humanApproval.status, 'approved');
    }

    // 2. Rectangular PiP when circular mask expected + graphic out of frame + overlapping cards
    const rectPipProject = baseProject(clipPath, {
      segments: [
        {
          id: 'seg-1',
          index: 0,
          timelineIn: 0,
          timelineOut: 4,
          video: { mediaId: 'm-screen', streamId: 'm-screen:0', streamIndex: 0, sourceIn: 0, sourceOut: 4 },
          presenter: {
            visible: true,
            placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 8, shape: 'circle', expectedShape: 'circle' }
          },
          audio: { mediaId: 'm-screen', streamId: 'm-screen:1', streamIndex: 1, sourceIn: 0, sourceOut: 4, muted: false }
        }
      ],
      graphics: [
        { id: 'g-oob', type: 'callout', timelineIn: 0.2, timelineOut: 3.5, width: 120, height: 60, position: 'custom', x: 260, y: 150, marginPx: 0 },
        { id: 'g-over', type: 'lower-third', timelineIn: 0.5, timelineOut: 3.0, width: 120, height: 60, position: 'custom', x: 250, y: 140, marginPx: 0 }
      ]
    });
    const defectReport = await runQualityAssurance({
      project: rectPipProject,
      execution: { id: 'exec-defects', outputPath: clipPath },
      outputPath: clipPath,
      workspaceDir: dir,
      samplingOptions: { saveFrames: false }
    });
    assert.equal(defectReport.overallStatus, 'fail');
    assert.equal(defectReport.classification, QA_CLASSIFICATIONS.QUALITY_FAILED);
    assert.ok(defectReport.findings.some(f => f.id === 'gfx-oob-g-oob'));
    assert.ok(defectReport.findings.some(f => f.id === 'gfx-overlap-g-oob-g-over'));
    assert.ok(defectReport.findings.some(f => f.id.startsWith('gfx-covers-pip-')));

    // Cannot quality-approve a failed report
    await assert.rejects(
      () => decideQaApproval(dir, rectPipProject.id, defectReport.qaId, { decision: 'approved' }),
      err => err.code === 'QA_APPROVAL_BLOCKED' && err.statusCode === 409
    );

    // 3. Missing output => technically_invalid
    const missingReport = await runQualityAssurance({
      project,
      execution: { id: 'exec-missing', outputPath: path.join(dir, 'nope.mp4') },
      outputPath: path.join(dir, 'nope.mp4'),
      workspaceDir: dir,
      samplingOptions: { saveFrames: false }
    });
    assert.equal(missingReport.overallStatus, 'fail');
    assert.equal(missingReport.classification, QA_CLASSIFICATIONS.TECHNICALLY_INVALID);

    // 4. Video-only project (no audio) => waveform_sync is not_applicable
    const videoOnlyClip = path.join(dir, 'video-only.mp4');
    await runFfmpeg([
      '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-t', '2', videoOnlyClip
    ]);
    const voProject = baseProject(videoOnlyClip, {
      totalDurationSeconds: 2,
      segments: [
        {
          id: 'seg-vo',
          index: 0,
          timelineIn: 0,
          timelineOut: 2,
          video: { mediaId: 'm-screen', streamId: 'm-screen:0', streamIndex: 0, sourceIn: 0, sourceOut: 2 },
          presenter: null,
          audio: { mediaId: null, streamId: null, muted: true }
        }
      ]
    });
    const voReport = await runQualityAssurance({
      project: voProject,
      execution: { id: 'exec-vo', outputPath: videoOnlyClip },
      outputPath: videoOnlyClip,
      workspaceDir: dir,
      samplingOptions: { saveFrames: false }
    });
    const wfCheck = voReport.syncChecks.find(c => c.id === 'waveform_sync');
    assert.equal(wfCheck?.status, 'not_applicable');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('resolvePresenterPipGeometry keeps circular mask truly square and inside bounds across resolutions', () => {
  const cases = [
    { outW: 1920, outH: 1080, widthRatio: 0.2, marginPx: 32 },
    { outW: 1280, outH: 720, widthRatio: 0.22, marginPx: 24 },
    { outW: 720, outH: 1280, widthRatio: 0.35, marginPx: 20 },
    { outW: 720, outH: 720, widthRatio: 0.9, marginPx: 40 }
  ];
  for (const c of cases) {
    const geom = resolvePresenterPipGeometry(
      { shape: 'circle', position: 'bottom-right', widthRatio: c.widthRatio, marginPx: c.marginPx },
      c.outW,
      c.outH
    );
    assert.equal(geom.shape, 'circle');
    assert.equal(geom.width, geom.height, `expected square diameter for ${c.outW}x${c.outH}`);
    assert.equal(geom.radius, geom.width / 2);
    assert.ok(geom.x >= c.marginPx && geom.y >= c.marginPx);
    assert.ok(geom.x + geom.width <= c.outW - c.marginPx);
    assert.ok(geom.y + geom.height <= c.outH - c.marginPx);
  }
});

test('real FFmpeg renderer produces a true circular presenter mask verified on actual pixels, preserves audio when hidden, and flags rectangular mismatch & honours intentionalOverlap', async () => {
  const dir = await makeTempDir();
  try {
    const bgPath = path.join(dir, 'bg.mp4');
    const presPath = path.join(dir, 'pres.mp4');
    const delivDir = path.join(dir, 'deliverables');

    // Deep blue background with modulated tone; bright amber presenter video-only
    await runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'color=c=0x1e3a8a:s=640x360:r=15:d=4.5',
      '-f', 'lavfi', '-i', 'aevalsrc=0.35*sin(2*PI*300*t)*(0.5+0.5*sin(2*PI*3*t)):s=48000:d=4.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      '-t', '4.5', bgPath
    ]);
    await runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'color=c=0xf59e0b:s=640x360:r=15:d=4.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-t', '4.5', presPath
    ]);

    const makeProject = (presPlacement, extraEdl = {}) => ({
      id: 'qa-circ-1',
      name: 'Circular Mask Test',
      media: [
        {
          id: 'm-bg',
          name: 'bg.mp4',
          path: bgPath,
          durationSeconds: 4.5,
          streams: [
            { id: 'm-bg:0', streamIndex: 0, type: 'video', enabled: true },
            { id: 'm-bg:1', streamIndex: 1, type: 'audio', enabled: true }
          ]
        },
        {
          id: 'm-pres',
          name: 'pres.mp4',
          path: presPath,
          durationSeconds: 4.5,
          streams: [{ id: 'm-pres:0', streamIndex: 0, type: 'video', enabled: true }]
        }
      ],
      sync: {
        version: 1,
        status: 'complete',
        results: {
          'm-bg:1': { streamId: 'm-bg:1', verificationState: 'reference', offsetSeconds: 0, manual: false, confidence: 1 },
          'm-pres:0': { streamId: 'm-pres:0', verificationState: 'verified_auto', offsetSeconds: 0, manual: false, confidence: 0.99 }
        }
      },
      edl: {
        version: 1,
        edlHash: 'aaaabbbbccccdddd',
        totalDurationSeconds: 4.5,
        output: {
          width: 640,
          height: 360,
          frameRate: 15,
          videoCodec: 'libx264',
          audioCodec: 'aac',
          audioSampleRate: 48000,
          audioChannels: 1,
          audioChannelLayout: 'mono'
        },
        segments: [
          {
            id: 'seg-circ-lg',
            index: 0,
            timelineIn: 0,
            timelineOut: 1.5,
            video: { mediaId: 'm-bg', streamId: 'm-bg:0', streamIndex: 0, sourceIn: 0, sourceOut: 1.5, scaleMode: 'contain' },
            presenter: { visible: true, mediaId: 'm-pres', streamId: 'm-pres:0', streamIndex: 0, sourceIn: 0, sourceOut: 1.5, placement: presPlacement },
            audio: { mediaId: 'm-bg', streamId: 'm-bg:1', streamIndex: 1, sourceIn: 0, sourceOut: 1.5, muted: false },
            transitionIn: { type: 'none', durationSeconds: 0 }
          },
          {
            id: 'seg-circ-sm',
            index: 1,
            timelineIn: 1.5,
            timelineOut: 3.0,
            video: { mediaId: 'm-bg', streamId: 'm-bg:0', streamIndex: 0, sourceIn: 1.5, sourceOut: 3.0, scaleMode: 'contain' },
            presenter: {
              visible: true,
              mediaId: 'm-pres',
              streamId: 'm-pres:0',
              streamIndex: 0,
              sourceIn: 1.5,
              sourceOut: 3.0,
              placement: { ...presPlacement, widthRatio: 0.16 }
            },
            audio: { mediaId: 'm-bg', streamId: 'm-bg:1', streamIndex: 1, sourceIn: 1.5, sourceOut: 3.0, muted: false },
            transitionIn: { type: 'none', durationSeconds: 0 }
          },
          {
            id: 'seg-hidden',
            index: 2,
            timelineIn: 3.0,
            timelineOut: 4.5,
            video: { mediaId: 'm-bg', streamId: 'm-bg:0', streamIndex: 0, sourceIn: 3.0, sourceOut: 4.5, scaleMode: 'contain' },
            presenter: null,
            audio: { mediaId: 'm-bg', streamId: 'm-bg:1', streamIndex: 1, sourceIn: 3.0, sourceOut: 4.5, muted: false },
            transitionIn: { type: 'none', durationSeconds: 0 }
          }
        ],
        validation: { valid: true, errors: [] },
        approval: { status: 'approved', version: 1, edlHash: 'aaaabbbbccccdddd', decidedAt: new Date().toISOString() },
        graphics: [],
        ...extraEdl
      }
    });

    // 1. True circular presenter render + QA verification on actual rendered pixels
    const circProj = makeProject({ shape: 'circle', position: 'bottom-right', widthRatio: 0.25, marginPx: 20 });
    const circDeliv = await executeRenderJob({
      project: circProj,
      deliverablesDir: delivDir,
      rawOptions: { normalizeAudio: false }
    });
    assert.equal(circDeliv.compositionMetadata.presenterLayouts[0].shape, 'circle');
    assert.equal(circDeliv.compositionMetadata.presenterLayouts[0].width, circDeliv.compositionMetadata.presenterLayouts[0].height);

    const circQa = await runQualityAssurance({
      project: circProj,
      execution: { id: 'exec-circ', outputPath: circDeliv.outputPath },
      outputPath: circDeliv.outputPath,
      workspaceDir: dir,
      samplingOptions: { saveFrames: false }
    });
    assert.ok(circQa.presenterMaskResults.length >= 2);
    assert.equal(circQa.presenterMaskResults[0].detectedShape, 'circular_or_heavily_rounded');
    assert.equal(circQa.presenterMaskResults[0].status, 'pass');
    assert.equal(circQa.presenterMaskResults[1].detectedShape, 'circular_or_heavily_rounded');
    assert.equal(circQa.syncChecks.find(c => c.id === 'waveform_sync')?.status, 'pass');
    // Intentional position/size shift warning is informational/warning, never hard fail
    assert.notEqual(circQa.overallStatus, 'fail');

    // 2. Rectangular render when circular mask is expected MUST fail QA
    const rectRenderProj = makeProject({ shape: 'rect', borderRadiusPx: 0, position: 'bottom-right', widthRatio: 0.25, marginPx: 20 });
    const rectDeliv = await executeRenderJob({
      project: rectRenderProj,
      deliverablesDir: delivDir,
      rawOptions: { normalizeAudio: false }
    });
    const expectCircleProj = makeProject({ shape: 'circle', expectedShape: 'circle', position: 'bottom-right', widthRatio: 0.25, marginPx: 20 });
    const rectQa = await runQualityAssurance({
      project: expectCircleProj,
      execution: { id: 'exec-rect-bad', outputPath: rectDeliv.outputPath },
      outputPath: rectDeliv.outputPath,
      workspaceDir: dir,
      samplingOptions: { saveFrames: false }
    });
    assert.equal(rectQa.overallStatus, 'fail');
    assert.ok(rectQa.findings.some(f => f.id.startsWith('pres-rect-not-circle-')));

    // 3. Intentional overlap opted in must NOT be flagged as overlap failure
    const overlapProj = makeProject(
      { shape: 'circle', position: 'bottom-right', widthRatio: 0.25, marginPx: 20 },
      {
        graphics: [
          {
            id: 'g-int-1',
            type: 'callout',
            timelineIn: 0.2,
            timelineOut: 1.2,
            width: 120,
            height: 60,
            position: 'bottom-right',
            marginPx: 20,
            intentionalOverlap: true
          }
        ]
      }
    );
    const intQa = await runQualityAssurance({
      project: overlapProj,
      execution: { id: 'exec-int', outputPath: circDeliv.outputPath },
      outputPath: circDeliv.outputPath,
      workspaceDir: dir,
      samplingOptions: { saveFrames: false }
    });
    assert.ok(!intQa.findings.some(f => f.id.startsWith('gfx-covers-pip-')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
