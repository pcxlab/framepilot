import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_LOCALIZED_ACTIVITY_PARAMS,
  LOCALIZED_ACTIVITY_FEATURE_ID,
  classifyAndAggregateActivitySamples,
  compareGrayscaleFrames,
  isLocalizedActivityEnabled
} from '../server/localized-activity.mjs';
import {
  projectVisualAnalysisToTimeline,
  runVisualIntelligence
} from '../server/visual-intel.mjs';
import { assessVisualActivityDuringSilence } from '../server/proposed-edl.mjs';
import {
  FEATURE_DEFINITIONS,
  PROJECT_TOGGLEABLE_FEATURE_IDS,
  buildFeatureRegistryReport
} from '../server/features.mjs';

function makeFrame(w, h, fill = 20) {
  return Buffer.alloc(w * h, fill);
}

function paintRect(buf, w, h, x, y, rw, rh, val) {
  for (let py = Math.max(0, y); py < Math.min(h, y + rh); py++) {
    for (let px = Math.max(0, x); px < Math.min(w, x + rw); px++) {
      buf[py * w + px] = val;
    }
  }
}

test('compareGrayscaleFrames ignores identical frames and low-level compression noise while detecting localized typing and subtle UI changes', () => {
  const w = 320;
  const h = 180;
  const base = makeFrame(w, h, 24);

  // 1. Identical frames -> 0 activity
  const same = compareGrayscaleFrames(base, Buffer.from(base), w, h);
  assert.equal(same.activeTileCount, 0);
  assert.equal(same.changedPixelRatio, 0);

  // 2. Subtle compression shimmer (<= pixelDeltaThreshold 12) -> 0 activity
  const noisy = Buffer.from(base);
  for (let i = 0; i < noisy.length; i += 3) noisy[i] = 24 + (i % 9);
  const noiseCmp = compareGrayscaleFrames(base, noisy, w, h);
  assert.equal(noiseCmp.activeTileCount, 0);
  assert.equal(noiseCmp.changedPixelRatio, 0);

  // 3. Localized typing row spanning several adjacent tiles
  const typed = Buffer.from(base);
  paintRect(typed, w, h, 20, 40, 100, 5, 220);
  const typedCmp = compareGrayscaleFrames(base, typed, w, h);
  assert.ok(typedCmp.activeTileCount >= 2);
  assert.ok(typedCmp.changedPixelRatio > 0.002);

  // 4. Subtle UI / slide change covering >= 8% of tiles
  const slide = Buffer.from(base);
  paintRect(slide, w, h, 40, 40, 200, 80, 90);
  const slideCmp = compareGrayscaleFrames(base, slide, w, h);
  assert.ok(slideCmp.activeTileRatio >= DEFAULT_LOCALIZED_ACTIVITY_PARAMS.subtleUiTileRatio);
});

test('classifyAndAggregateActivitySamples distinguishes typing, subtle UI, cursor-only cues, blinking indicators, and isolated glitches', () => {
  const meta = { sourceId: 'm1', streamId: 'v1', streamIndex: 0, syncMapping: { aligned: true, offsetSeconds: 3.5 } };

  // 1. Persistent localized typing across 3 samples -> meaningful
  const typingSamples = [0.5, 1.0, 1.5].map((t, i) => ({
    sourceStartSeconds: t,
    sourceEndSeconds: t + 0.5,
    changedPixelRatio: 0.004,
    activeTileCount: 3,
    activeTileRatio: 3 / 144,
    centroid: { x: 4 + i * 0.4, y: 2.5 },
    activeTileIndices: [20, 21, 22]
  }));
  const typingRes = classifyAndAggregateActivitySamples(typingSamples, meta);
  assert.equal(typingRes.intervals.length, 1);
  assert.equal(typingRes.intervals[0].kind, 'persistent_localized_change');
  assert.equal(typingRes.intervals[0].meaningful, true);
  assert.equal(typingRes.intervals[0].timelineStartSeconds, typingRes.intervals[0].sourceStartSeconds + 3.5);

  // 2. Subtle UI / slide change in 1 sample -> meaningful
  const slideRes = classifyAndAggregateActivitySamples([{
    sourceStartSeconds: 16.5,
    sourceEndSeconds: 17.0,
    changedPixelRatio: 0.05,
    activeTileCount: 24,
    activeTileRatio: 24 / 144,
    centroid: { x: 8, y: 4.5 },
    activeTileIndices: Array.from({ length: 24 }, (_, i) => i)
  }], meta);
  assert.equal(slideRes.intervals.length, 1);
  assert.equal(slideRes.intervals[0].kind, 'subtle_ui_change');
  assert.equal(slideRes.intervals[0].meaningful, true);

  // 3. Cursor-only shifting tiny box -> supporting cue only, NOT meaningful
  const cursorSamples = [0, 1, 2].map(i => ({
    sourceStartSeconds: 5 + i * 0.5,
    sourceEndSeconds: 5.5 + i * 0.5,
    changedPixelRatio: 0.0008,
    activeTileCount: 1,
    activeTileRatio: 1 / 144,
    centroid: { x: 2 + i * 1.5, y: 3 + i * 1.0 },
    activeTileIndices: [10 + i * 3]
  }));
  const cursorRes = classifyAndAggregateActivitySamples(cursorSamples, meta);
  assert.equal(cursorRes.intervals.length, 1);
  assert.equal(cursorRes.intervals[0].kind, 'cursor_only');
  assert.equal(cursorRes.intervals[0].meaningful, false);
  assert.equal(cursorRes.intervals[0].supportingCueOnly, true);

  // 4. Stationary single-tile blinking indicator -> filtered as noise
  const blinkSamples = [0, 1, 2, 3].map(i => ({
    sourceStartSeconds: 4 + i * 0.5,
    sourceEndSeconds: 4.5 + i * 0.5,
    changedPixelRatio: 0.0005,
    activeTileCount: 1,
    activeTileRatio: 1 / 144,
    centroid: { x: 15.5, y: 0.5 },
    activeTileIndices: [15]
  }));
  const blinkRes = classifyAndAggregateActivitySamples(blinkSamples, meta);
  assert.equal(blinkRes.intervals.length, 0);
  assert.equal(blinkRes.filteredNoiseSamples, 4);

  // 5. Isolated single-sample localized glitch -> filtered as noise
  const glitchRes = classifyAndAggregateActivitySamples([{
    sourceStartSeconds: 9.0,
    sourceEndSeconds: 9.5,
    changedPixelRatio: 0.003,
    activeTileCount: 2,
    activeTileRatio: 2 / 144,
    centroid: { x: 5, y: 5 },
    activeTileIndices: [50, 51]
  }], meta);
  assert.equal(glitchRes.intervals.length, 0);
  assert.equal(glitchRes.filteredNoiseSamples, 1);
});

test('assessVisualActivityDuringSilence integrates localized activity, cursor cues, disabled/incomplete fallback, and non-zero sync offset', () => {
  const project = {
    id: 'p1',
    edl: {
      timelineStartSeconds: 0,
      segments: [{ id: 's1', timelineIn: 3.5, timelineOut: 53.5, video: { streamId: 'v1', sourceIn: 0, sourceOut: 50, offsetSeconds: 3.5 } }]
    }
  };
  const safeRec = { safeTrimWindow: { safe: true, removableSeconds: 4.5, reason: 'safe' } };

  // 1. Typing (persistent_localized_change) inside a false freezedetect interval -> protected!
  const typed = assessVisualActivityDuringSilence({
    startTime: 4,
    endTime: 9,
    rec: safeRec,
    project,
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [{ type: 'freeze', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 0, sourceEndSeconds: 10 }],
        localizedActivity: {
          status: 'complete',
          parameters: { sampleFps: 2 },
          intervals: [{
            id: 'lact-1',
            sourceId: 'm1',
            streamId: 'v1',
            kind: 'persistent_localized_change',
            meaningful: true,
            supportingCueOnly: false,
            sourceStartSeconds: 1,
            sourceEndSeconds: 4
          }]
        }
      }
    }
  });
  assert.equal(typed.classification, 'meaningful_visual_demo');
  assert.equal(typed.trimEligible, false);
  assert.equal(typed.localizedActivityCount, 1);

  // 2. Cursor-only cue stays supporting cue only (does not force meaningful_visual_demo)
  const cursor = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 14,
    rec: safeRec,
    project,
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [],
        localizedActivity: {
          status: 'complete',
          parameters: { sampleFps: 2 },
          intervals: [{
            id: 'lact-c',
            sourceId: 'm1',
            streamId: 'v1',
            kind: 'cursor_only',
            meaningful: false,
            supportingCueOnly: true,
            sourceStartSeconds: 7.5,
            sourceEndSeconds: 9.5
          }]
        }
      }
    }
  });
  assert.equal(cursor.classification, 'dead_air_candidate');
  assert.equal(cursor.cursorCueCount, 1);
  assert.match(cursor.reason, /pointer-like cursor cue/i);

  // 3. Disabled localized detector with safeTrimWindow.safe=true MUST stay uncertain & non-trim-eligible
  const disabled = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 14,
    rec: safeRec,
    project,
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [],
        localizedActivity: { status: 'disabled', intervals: [] }
      }
    }
  });
  assert.equal(disabled.classification, 'uncertain');
  assert.equal(disabled.trimEligible, false);
  assert.equal(disabled.requiresManualReview, true);
  assert.match(disabled.reason, /disabled/i);
});

test('localized-activity feature flag defaults enabled, is project-toggleable, preserves history when disabled, and re-projects offsets', async () => {
  assert.ok(PROJECT_TOGGLEABLE_FEATURE_IDS.includes(LOCALIZED_ACTIVITY_FEATURE_ID));
  assert.ok(FEATURE_DEFINITIONS.some(f => f.id === LOCALIZED_ACTIVITY_FEATURE_ID));
  assert.equal(isLocalizedActivityEnabled({}), true);
  assert.equal(isLocalizedActivityEnabled({ features: { [LOCALIZED_ACTIVITY_FEATURE_ID]: false } }), false);
  const reg = buildFeatureRegistryReport({
    project: { id: 'p', features: { [LOCALIZED_ACTIVITY_FEATURE_ID]: false } },
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': false, 'browser-executable': false }
  });
  assert.equal(reg.features.find(f => f.id === LOCALIZED_ACTIVITY_FEATURE_ID).enabled, false);

  // End-to-end FFmpeg test on tiny synthetic clip (typing -> static) + disable preservation + offset projection
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-lact-'));
  try {
    const clipPath = path.join(tmpWs, 'typing.mp4');
    execFileSync('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x11151b:s=640x360:r=15:d=4',
      '-vf', "drawbox=x=40:y=60:w=220:h=16:color=white:t=fill:enable='between(t,0.5,4)',drawbox=x=40:y=90:w=260:h=16:color=0xa9ec66:t=fill:enable='between(t,1.2,4)',drawbox=x=40:y=120:w=200:h=16:color=white:t=fill:enable='between(t,2.0,4)'",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      clipPath
    ]);
    const st = await fs.stat(clipPath);
    const project = {
      id: 'p-lact',
      name: 'Lact Test',
      media: [{
        id: 'm1', name: 'typing.mp4', path: clipPath, sizeBytes: st.size, durationSeconds: 4,
        streams: [{ id: 'v1', streamIndex: 0, type: 'video', category: 'screen', priority: 'primary', enabled: true, width: 640, height: 360, durationSeconds: 4 }]
      }],
      sync: { version: 2, status: 'complete', referenceStreamId: 'v1', results: { v1: { streamId: 'v1', status: 'reference', offsetSeconds: 0, confidence: 1 } } }
    };

    const enabledDoc = await runVisualIntelligence({ project, workspaceDir: tmpWs, extractKeyframes: false });
    assert.equal(enabledDoc.visualAnalysis.localizedActivity.status, 'complete');
    assert.ok(enabledDoc.visualAnalysis.localizedActivity.intervals.some(i => i.meaningful));

    // Re-project with +3.5s offset
    const offsetProj = structuredClone(project);
    offsetProj.sync.results.v1.offsetSeconds = 3.5;
    const projected = projectVisualAnalysisToTimeline(enabledDoc.visualAnalysis, offsetProj);
    const firstOrig = enabledDoc.visualAnalysis.localizedActivity.intervals[0];
    const firstProj = projected.localizedActivity.intervals[0];
    assert.equal(Number((firstProj.timelineStartSeconds - firstOrig.sourceStartSeconds).toFixed(3)), 3.5);

    // Disable feature -> preserves prior stored localizedActivity intervals
    const disabledProj = { ...project, features: { [LOCALIZED_ACTIVITY_FEATURE_ID]: false } };
    const disabledDoc = await runVisualIntelligence({ project: disabledProj, workspaceDir: tmpWs, extractKeyframes: false });
    assert.equal(disabledDoc.visualAnalysis.localizedActivity.intervals.length, enabledDoc.visualAnalysis.localizedActivity.intervals.length);
  } finally {
    await fs.rm(tmpWs, { recursive: true, force: true }).catch(() => {});
  }
});
