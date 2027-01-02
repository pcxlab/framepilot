import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  buildAssSubtitles,
  detectCaptionCollisions,
  exportCaptionsSrt,
  exportCaptionsVtt,
  generateCaptionsFromTranscript,
  mapSourceIntervalToEdlTimeline,
  resolveCaptionLayoutBox,
  resolveRenderedCaptionBounds,
  resolveSafeGraphicsLayout,
  validateCaptions,
  wrapCaptionText
} from '../server/captions.mjs';
import { EDL_SCHEMA_VERSION, computeEdlHash, validateEdl } from '../server/edl.mjs';
import { buildRenderPlan, executeRenderJob } from '../server/render.mjs';
import { executeOrchestratedRender } from '../server/execution-orchestrator.mjs';
import { runQualityAssurance } from '../server/quality-assurance.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${stderr.slice(-400)}`))));
  });
}

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-cap-test-'));
}

test('wrapCaptionText preserves exact wording, punctuation, and Unicode without splitting words', () => {
  const input = 'Café résumé — implementingFramePilot’s “deterministic” captions cleanly without dropping a single word!';
  const lines = wrapCaptionText(input, 32, 3);
  assert.ok(lines.length >= 2);
  assert.equal(lines.join(' '), input);
});

test('validateCaptions rejects empty text, duplicate IDs, negative/out-of-range times, and overlaps', () => {
  const res = validateCaptions(
    [
      { id: 'c1', text: 'First cue', startSeconds: 1, endSeconds: 3 },
      { id: 'c1', text: 'Duplicate id', startSeconds: 3.5, endSeconds: 4.5 },
      { id: 'c2', text: '   ', startSeconds: 4, endSeconds: 5 },
      { id: 'c3', text: 'Bad start', startSeconds: -1, endSeconds: 1 },
      { id: 'c4', text: 'Too late', startSeconds: 8, endSeconds: 12 },
      { id: 'c5', text: 'Overlaps c1', startSeconds: 2, endSeconds: 4 }
    ],
    10
  );
  assert.equal(res.valid, false);
  assert.ok(res.errors.some(e => e.includes('Duplicate caption id')));
  assert.ok(res.errors.some(e => e.includes('non-empty text')));
  assert.ok(res.errors.some(e => e.includes('negative')));
  assert.ok(res.errors.some(e => e.includes('exceeds EDL total duration')));
  assert.ok(res.errors.some(e => e.includes('overlaps')));
});

test('mapSourceIntervalToEdlTimeline maps trims, segment boundaries, and cuts accurately', () => {
  const edl = {
    totalDurationSeconds: 10,
    segments: [
      {
        id: 's1',
        timelineIn: 0,
        timelineOut: 5,
        audio: { mediaId: 'm1', streamId: 'm1:1', sourceIn: 20, sourceOut: 25, muted: false }
      },
      {
        id: 's2',
        timelineIn: 5,
        timelineOut: 10,
        audio: { mediaId: 'm1', streamId: 'm1:1', sourceIn: 40, sourceOut: 45, muted: false }
      }
    ]
  };
  const m1 = mapSourceIntervalToEdlTimeline(edl, { streamId: 'm1:1', sourceStartSeconds: 21, sourceEndSeconds: 26 });
  assert.equal(m1.length, 1);
  assert.equal(m1[0].timelineStartSeconds, 1);
  assert.equal(m1[0].timelineEndSeconds, 5);

  const mCut = mapSourceIntervalToEdlTimeline(edl, { streamId: 'm1:1', sourceStartSeconds: 41, sourceEndSeconds: 43.5 });
  assert.equal(mCut.length, 1);
  assert.equal(mCut[0].segmentId, 's2');
  assert.equal(mCut[0].timelineStartSeconds, 6);
  assert.equal(mCut[0].timelineEndSeconds, 8.5);
});

test('generateCaptionsFromTranscript preserves wording, speaker provenance, low-confidence review state, and never fabricates speakers', () => {
  const edl = {
    output: { width: 1920, height: 1080 },
    totalDurationSeconds: 12,
    segments: [
      {
        id: 's1',
        timelineIn: 0,
        timelineOut: 12,
        audio: { mediaId: 'm1', streamId: 'm1:1', sourceIn: 10, sourceOut: 22, muted: false }
      }
    ]
  };
  const result = generateCaptionsFromTranscript({
    edl,
    language: 'en',
    transcriptSegments: [
      { id: 't1', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 10.5, sourceEndSeconds: 13.0, text: 'Welcome to FramePilot — real local production.', confidence: 0.92 },
      { id: 't2', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 14.0, sourceEndSeconds: 16.5, text: 'Low confidence phrase needs checking.', confidence: 0.42, speaker: 'Host' }
    ]
  });
  assert.equal(result.captions.length, 2);
  assert.equal(result.captions[0].startSeconds, 0.5);
  assert.equal(result.captions[0].endSeconds, 3);
  assert.equal(result.captions[0].speaker, null);
  assert.equal(result.captions[0].reviewStatus, 'generated');
  assert.equal(result.captions[1].speaker, 'Host');
  assert.equal(result.captions[1].reviewStatus, 'needs_review');
  assert.equal(result.captions[1].provenance.transcriptRefId, 't2');

  const srt = exportCaptionsSrt(result.captions);
  assert.ok(srt.includes('00:00:00,500 --> 00:00:03,000'));
  assert.ok(srt.includes('Host: Low confidence phrase'));

  const vtt = exportCaptionsVtt(result.captions);
  assert.ok(vtt.startsWith('WEBVTT'));
  assert.ok(vtt.includes('00:00:00.500 --> 00:00:03.000'));
});

test('detectCaptionCollisions catches Presenter PiP and graphic overlaps deterministically', () => {
  const edl = {
    output: { width: 1280, height: 720 },
    totalDurationSeconds: 10,
    segments: [
      {
        id: 's1',
        timelineIn: 0,
        timelineOut: 10,
        presenter: { visible: true, placement: { shape: 'circle', position: 'bottom-right', widthRatio: 0.22, marginPx: 24 } }
      }
    ],
    graphics: [
      { id: 'lt-1', type: 'lower-third', timelineIn: 1, timelineOut: 5, width: 520, height: 110, position: 'bottom-left', marginPx: 24 }
    ]
  };
  const collisions = detectCaptionCollisions(
    [{ id: 'c1', text: 'Overlaps bottom overlays', startSeconds: 2, endSeconds: 4, reviewStatus: 'edited' }],
    edl
  );
  assert.ok(collisions.some(c => c.type === 'presenter_overlap'));
  assert.ok(collisions.some(c => c.type === 'graphic_overlap'));
});

test('computeEdlHash preserves backward compatibility without captions and changes when captions are added', () => {
  const base = {
    schemaVersion: EDL_SCHEMA_VERSION,
    planId: 'p1',
    projectId: 'proj',
    instruction: 'Test',
    output: { width: 1280, height: 720 },
    totalDurationSeconds: 5,
    timelineStartSeconds: 0,
    sources: {},
    audioPlan: {},
    strategy: {},
    overrides: {},
    segments: [{ id: 's1', timelineIn: 0, timelineOut: 5, video: { sourceIn: 0, sourceOut: 5 }, audio: { muted: true } }]
  };
  const hNoCap = computeEdlHash(base);
  const hEmptyCap = computeEdlHash({ ...base, captions: [] });
  const hWithCap = computeEdlHash({
    ...base,
    captions: [{ id: 'c1', text: 'Hello', startSeconds: 0.5, endSeconds: 2.5, reviewStatus: 'edited' }]
  });
  assert.equal(hNoCap, hEmptyCap, 'empty captions must not alter legacy EDL hash');
  assert.notEqual(hNoCap, hWithCap, 'adding captions must change EDL hash to invalidate approval');
  assert.equal(validateEdl(base).valid, true);
});

test('buildAssSubtitles scales cleanly across landscape, portrait, and square frames', () => {
  const cues = [{ id: 'c1', text: 'Readable across every aspect ratio — café!', startSeconds: 0.2, endSeconds: 2.8, speaker: null }];
  for (const [w, h] of [[1920, 1080], [1080, 1920], [1080, 1080]]) {
    const layout = resolveCaptionLayoutBox(null, w, h);
    assert.ok(layout.x >= 0 && layout.y >= 0 && layout.x + layout.width <= w && layout.y + layout.height <= h);
    const ass = buildAssSubtitles(cues, { width: w, height: h });
    assert.ok(ass.includes(`PlayResX: ${w}`));
    assert.ok(ass.includes(`PlayResY: ${h}`));
    assert.ok(ass.includes('0:00:00.20,0:00:02.80'));
    assert.ok(ass.includes('café!'));
  }
});

test('real FFmpeg burns captions end-to-end across landscape and portrait, cleans temp .ass, and passes QA without auto-approval', async () => {
  const dir = await makeTempDir();
  try {
    const bgPath = path.join(dir, 'bg.mp4');
    await runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'color=c=0x1f2937:s=640x360:r=15:d=3',
      '-f', 'lavfi', '-i', 'aevalsrc=0.35*sin(2*PI*300*t)*(0.5+0.5*sin(2*PI*3*t)):s=48000:d=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '1',
      '-t', '3', bgPath
    ]);

    for (const [label, w, h] of [['landscape', 640, 360], ['portrait', 360, 640]]) {
      const project = {
        id: `cap-e2e-${label}`,
        name: `Caption E2E ${label}`,
        media: [
          {
            id: 'm-bg',
            name: 'bg.mp4',
            path: bgPath,
            durationSeconds: 3,
            streams: [
              { id: 'm-bg:0', streamIndex: 0, type: 'video', enabled: true },
              { id: 'm-bg:1', streamIndex: 1, type: 'audio', enabled: true }
            ]
          }
        ],
        sync: {
          version: 1,
          status: 'complete',
          results: {
            'm-bg:1': { streamId: 'm-bg:1', verificationState: 'reference', offsetSeconds: 0, manual: false, confidence: 1 }
          }
        },
        edl: {
          schemaVersion: '2.0.0',
          planId: `plan-${label}`,
          projectId: `cap-e2e-${label}`,
          version: 1,
          edlHash: `cap0001${label.slice(0, 4)}`,
          totalDurationSeconds: 3,
          output: {
            width: w,
            height: h,
            frameRate: 15,
            videoCodec: 'libx264',
            audioCodec: 'aac',
            audioSampleRate: 48000,
            audioChannels: 1,
            audioChannelLayout: 'mono'
          },
          segments: [
            {
              id: 's1',
              index: 0,
              timelineIn: 0,
              timelineOut: 3,
              video: { mediaId: 'm-bg', streamId: 'm-bg:0', streamIndex: 0, sourceIn: 0, sourceOut: 3, scaleMode: 'contain' },
              presenter: null,
              audio: { mediaId: 'm-bg', streamId: 'm-bg:1', streamIndex: 1, sourceIn: 0, sourceOut: 3, muted: false },
              transitionIn: { type: 'none', durationSeconds: 0 }
            }
          ],
          captions: [
            {
              id: 'c1',
              text: 'Burned-in caption verification test — FramePilot!',
              startSeconds: 0.3,
              endSeconds: 2.7,
              reviewStatus: 'reviewed'
            }
          ],
          overrides: { captionStyle: { presetId: 'clean_dark' } },
          validation: { valid: true, errors: [] },
          approval: { status: 'approved', version: 1, edlHash: `cap0001${label.slice(0, 4)}`, decidedAt: new Date().toISOString() }
        }
      };

      const execRes = await executeOrchestratedRender({
        project,
        workspaceDir: dir,
        rawOptions: { normalizeAudio: false }
      });
      assert.equal(execRes.job.status, 'completed');
      assert.equal(execRes.deliverable.compositionMetadata.captions.rendered, true);
      assert.equal(execRes.deliverable.compositionMetadata.captions.burnedIn, true);

      // Temp .ass file must be cleaned up
      const delivFiles = await fs.readdir(path.dirname(execRes.deliverable.outputPath));
      assert.ok(!delivFiles.some(f => f.endsWith('.ass')), 'temp .ass file should be cleaned up');

      const qa = await runQualityAssurance({
        project,
        execution: execRes.job,
        outputPath: execRes.deliverable.outputPath,
        workspaceDir: dir,
        samplingOptions: { saveFrames: false }
      });
      assert.equal(qa.captionStatus, 'pass', `${label}: caption QA check should pass`);
      assert.equal(qa.qualityApproved, false, 'QA must never auto-approve quality');
      assert.equal(qa.syncChecks.find(c => c.id === 'waveform_sync')?.status, 'pass');
    }

    // No-caption regression check
    const noCapDeliv = await executeRenderJob({
      project: {
        id: 'cap-absent',
        name: 'No Captions',
        media: [{ id: 'm-bg', name: 'bg.mp4', path: bgPath, durationSeconds: 3, streams: [{ id: 'm-bg:0', streamIndex: 0, type: 'video', enabled: true }, { id: 'm-bg:1', streamIndex: 1, type: 'audio', enabled: true }] }],
        edl: {
          schemaVersion: '2.0.0', planId: 'pn', projectId: 'cap-absent', version: 1, edlHash: 'nocap123',
          totalDurationSeconds: 3,
          output: { width: 640, height: 360, frameRate: 15, videoCodec: 'libx264', audioCodec: 'aac', audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono' },
          segments: [{ id: 's1', index: 0, timelineIn: 0, timelineOut: 3, video: { mediaId: 'm-bg', streamId: 'm-bg:0', streamIndex: 0, sourceIn: 0, sourceOut: 3, scaleMode: 'contain' }, presenter: null, audio: { mediaId: 'm-bg', streamId: 'm-bg:1', streamIndex: 1, sourceIn: 0, sourceOut: 3, muted: false }, transitionIn: { type: 'none', durationSeconds: 0 } }],
          validation: { valid: true, errors: [] },
          approval: { status: 'approved', version: 1, edlHash: 'nocap123', decidedAt: new Date().toISOString() }
        }
      },
      deliverablesDir: path.join(dir, 'deliv-nocap'),
      rawOptions: { normalizeAudio: false }
    });
    assert.equal(noCapDeliv.compositionMetadata.captions.rendered, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('generateCaptionsFromTranscript resolves nested/near-simultaneous Whisper overlaps deterministically for validateCaptions', () => {
  const edl = {
    totalDurationSeconds: 90,
    segments: [
      {
        id: 'segment-02',
        timelineIn: 0,
        timelineOut: 90,
        audio: { mediaId: 'm1', streamId: 'a1', sourceIn: 0, sourceOut: 90, muted: false }
      }
    ]
  };
  const { captions, warnings } = generateCaptionsFromTranscript({
    transcriptSegments: [
      { id: 'tr-1', sourceId: 'm1', streamId: 'a1', text: 'First overlapping line here', sourceStartSeconds: 74.986, sourceEndSeconds: 80.826 },
      { id: 'tr-2', sourceId: 'm1', streamId: 'a1', text: 'Nested cue', sourceStartSeconds: 75.108, sourceEndSeconds: 76.788 }
    ],
    edl
  });
  assert.ok(captions.length >= 2);
  const check = validateCaptions(captions, edl.totalDurationSeconds);
  assert.equal(check.valid, true, check.errors.join('; '));
  for (let i = 1; i < captions.length; i++) {
    assert.ok(captions[i - 1].endSeconds <= captions[i].startSeconds);
  }
  assert.ok(captions.some(c => c.reviewStatus === 'needs_review'));
  assert.ok(warnings.some(w => /overlapping/i.test(w)));
});

test('resolveSafeGraphicsLayout fixes 700px bottom-left lower-third vs centered caption collision deterministically without mutating EDL', () => {
  const edl = {
    output: { width: 1920, height: 1080 },
    segments: [{
      id: 'seg-pip',
      timelineIn: 0,
      timelineOut: 60,
      presenter: { visible: true, placement: { position: 'bottom-right', widthRatio: 0.26, marginPx: 28, shape: 'circle' } }
    }],
    graphics: [
      { id: 'gfx-lt', type: 'lower-third', timelineIn: 10, timelineOut: 16, width: 700, height: 118, position: 'bottom-left', marginPx: 32, zIndex: 30, props: { title: 'Title' } },
      { id: 'gfx-co', type: 'callout', timelineIn: 10, timelineOut: 16, width: 480, height: 120, position: 'top-right', marginPx: 32, zIndex: 25, props: { title: 'Callout' } },
      { id: 'gfx-hl', type: 'highlight', timelineIn: 10, timelineOut: 16, width: 460, height: 200, position: 'center', marginPx: 0, zIndex: 20, props: { label: 'Highlight' } },
      { id: 'gfx-lt-nonoverlap', type: 'lower-third', timelineIn: 30, timelineOut: 36, width: 700, height: 118, position: 'bottom-left', marginPx: 32, zIndex: 30, props: { title: 'Later' } },
      { id: 'gfx-lt-shortcap', type: 'lower-third', timelineIn: 45, timelineOut: 50, width: 700, height: 118, position: 'bottom-left', marginPx: 32, zIndex: 30, props: { title: 'ShortCap' } }
    ],
    captions: [
      { id: 'cap-long', text: '[EARLY 00:12] Both cameras recording, checking audio levels.', startSeconds: 12, endSeconds: 15 },
      { id: 'cap-short', text: 'Hi!', startSeconds: 46, endSeconds: 49 }
    ]
  };
  const snap = JSON.stringify(edl.graphics);
  const res1 = resolveSafeGraphicsLayout(edl.graphics, edl);
  const res2 = resolveSafeGraphicsLayout([...edl.graphics].reverse(), edl);

  // Non-mutating & deterministic regardless of input array order
  assert.equal(JSON.stringify(edl.graphics), snap);
  assert.deepEqual(res1.adjustments, res2.adjustments);
  assert.equal(res1.warnings.length, 0);

  // Colliding 700px bottom-left lower-third lifted vertically above centered caption box
  const lt = res1.placements.get('gfx-lt');
  assert.equal(lt.adjusted, true);
  assert.equal(lt.strategy, 'vertical-lift-above-caption');
  assert.equal(lt.x, 32);
  const capBounds = resolveRenderedCaptionBounds(edl.captions[0], null, 1920, 1080);
  assert.ok(lt.y + 118 < capBounds.y, `expected lifted LT bottom (${lt.y + 118}) < caption top (${capBounds.y})`);
  assert.ok(lt.y >= 16);

  // Callout, highlight, non-time-overlapping LT, and short-caption LT keep exact original layout
  assert.equal(res1.placements.get('gfx-co').adjusted, false);
  assert.equal(res1.placements.get('gfx-hl').adjusted, false);
  assert.equal(res1.placements.get('gfx-lt-nonoverlap').adjusted, false);
  assert.equal(res1.placements.get('gfx-lt-shortcap').adjusted, false);
});

test('resolveSafeGraphicsLayout handles multi-line captions, safe-area fallback, partial overlaps, and emits warning when unresolvable', () => {
  // 1. Multi-line (3-line) caption pushes bottom-left lower-third higher without overlap
  const multiEdl = {
    output: { width: 1920, height: 1080 },
    overrides: { captionStyle: { presetId: 'clean_dark', maxLines: 3 } },
    segments: [],
    graphics: [
      { id: 'lt-3line', type: 'lower-third', timelineIn: 0, timelineOut: 5, width: 700, height: 118, position: 'bottom-left', marginPx: 32, zIndex: 30, props: { title: 'Multi' } }
    ],
    captions: [
      { id: 'c-3line', text: 'This is a deliberately long multi-line captioncue that wraps cleanly across three full readable lines on screen.', startSeconds: 1, endSeconds: 4 }
    ]
  };
  const multiRes = resolveSafeGraphicsLayout(multiEdl.graphics, multiEdl);
  const multiCap = resolveRenderedCaptionBounds(multiEdl.captions[0], multiEdl.overrides.captionStyle, 1920, 1080);
  assert.equal(multiCap.lines.length, 3);
  assert.equal(multiRes.placements.get('lt-3line').adjusted, true);
  assert.ok(multiRes.placements.get('lt-3line').y + 118 < multiCap.y);

  // 2. Unresolvable crowded frame emits structured GRAPHICS_CAPTION_COLLISION warning with requiresReview=true
  const crowdedEdl = {
    output: { width: 640, height: 360 },
    segments: [{
      id: 'seg-full',
      timelineIn: 0,
      timelineOut: 5,
      presenter: { visible: true, placement: { position: 'top-left', widthRatio: 0.45, marginPx: 0, shape: 'circle' } }
    }],
    graphics: [
      { id: 'gfx-huge', type: 'lower-third', timelineIn: 0, timelineOut: 5, width: 580, height: 240, position: 'bottom-left', marginPx: 20, zIndex: 30, props: { title: 'Huge' } }
    ],
    captions: [
      { id: 'c-wide', text: 'Long centered caption occupying bottom safe area across frame.', startSeconds: 1, endSeconds: 4 }
    ]
  };
  const crowdedRes = resolveSafeGraphicsLayout(crowdedEdl.graphics, crowdedEdl);
  assert.equal(crowdedRes.placements.get('gfx-huge').adjusted, false);
  assert.equal(crowdedRes.warnings.length, 1);
  assert.equal(crowdedRes.warnings[0].code, 'GRAPHICS_CAPTION_COLLISION');
  assert.equal(crowdedRes.warnings[0].requiresReview, true);
  assert.deepEqual(crowdedRes.warnings[0].conflictingIds, ['c-wide']);
  assert.equal(crowdedRes.warnings[0].overlapStartSeconds, 1);
  assert.equal(crowdedRes.warnings[0].overlapEndSeconds, 4);
});

test('buildRenderPlan applies safe graphic overlay coordinates without mutating EDL hash or timing', () => {
  const edl = {
    schemaVersion: EDL_SCHEMA_VERSION,
    planId: 'plan-layout',
    projectId: 'proj-layout',
    version: 1,
    totalDurationSeconds: 10,
    output: { width: 1920, height: 1080, frameRate: 30, videoCodec: 'libx264', audioCodec: 'aac', audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono' },
    segments: [{
      id: 's1', index: 0, timelineIn: 0, timelineOut: 10,
      video: { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn: 0, sourceOut: 10, scaleMode: 'contain' },
      presenter: null,
      audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 0, sourceOut: 10, muted: false },
      transitionIn: { type: 'none', durationSeconds: 0 }
    }],
    graphics: [
      { id: 'gfx-lt', type: 'lower-third', timelineIn: 1, timelineOut: 6, width: 700, height: 118, position: 'bottom-left', marginPx: 32, zIndex: 30, props: { title: 'Test' } }
    ],
    captions: [
      { id: 'cap-1', text: '[EARLY 00:12] Both cameras recording, checking audio levels.', startSeconds: 2, endSeconds: 5 }
    ],
    sources: {}, audioPlan: {}, strategy: {}, overrides: {}
  };
  const hashBefore = computeEdlHash(edl);
  const project = {
    id: 'proj-layout',
    media: [{ id: 'm1', name: 'bg.mp4', path: 'bg.mp4', durationSeconds: 10, streams: [{ id: 'v1', streamIndex: 0, type: 'video' }, { id: 'a1', streamIndex: 1, type: 'audio' }] }],
    edl
  };
  const plan = buildRenderPlan(project, { normalizeAudio: false }, {
    outputPath: 'out.mp4',
    graphicAssets: [{ graphic: edl.graphics[0], pattern: 'gfx-%03d.png', fps: 30, startNumber: 0 }],
    captionAssPath: 'caps.ass'
  });
  assert.equal(computeEdlHash(edl), hashBefore);
  assert.equal(plan.layoutAdjustments.length, 1);
  assert.equal(plan.layoutAdjustments[0].strategy, 'vertical-lift-above-caption');
  const adjustedY = plan.layoutAdjustments[0].resolved.y;
  assert.ok(plan.filterGraph.includes(`overlay=x=32:y=${adjustedY}:`), plan.filterGraph);
  assert.ok(plan.filterGraph.includes("enable='between(t,1,6)'"));
});
