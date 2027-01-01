import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_VISUAL_PARAMS,
  evaluateVisualStaleness,
  parseVisualFilterOutput,
  projectVisualAnalysisToTimeline,
  runVisualIntelligence,
  selectAnalysisVideoSources,
  selectKeyframeTargets
} from '../server/visual-intel.mjs';
import { saveProjectIntelligence } from '../server/intelligence-store.mjs';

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

test('selectAnalysisVideoSources prioritizes Primary Screen and Presenter, skips disabled, supports multiple sources', () => {
  const audioOnly = {
    media: [{ id: 'm1', name: 'a.wav', streams: [{ id: 'a1', streamIndex: 0, type: 'audio', enabled: true }] }]
  };
  assert.deepEqual(selectAnalysisVideoSources(audioOnly), []);

  const proj = {
    media: [
      {
        id: 'm1', name: 'scr.mp4',
        streams: [
          { id: 'sv-pri', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary' },
          { id: 'sv-off', streamIndex: 1, type: 'video', enabled: false, category: 'screen', priority: 'secondary' }
        ]
      },
      {
        id: 'm2', name: 'cam.mp4',
        streams: [{ id: 'pv-pri', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'primary' }]
      },
      {
        id: 'm3', name: 'bak.mp4',
        streams: [{ id: 'pv-sec', streamIndex: 0, type: 'video', enabled: true, category: 'presenter', priority: 'secondary' }]
      }
    ]
  };

  const defaultSel = selectAnalysisVideoSources(proj);
  assert.deepEqual(defaultSel.map(s => s.stream.id), ['sv-pri', 'pv-pri']);

  const withSecondary = selectAnalysisVideoSources(proj, { includeSecondary: true });
  assert.deepEqual(withSecondary.map(s => s.stream.id), ['sv-pri', 'pv-pri', 'pv-sec']);

  // Fallback when neither Primary Screen nor Presenter is configured
  const fallbackProj = {
    media: [{ id: 'm1', name: 'raw.mp4', streams: [{ id: 'v1', streamIndex: 0, type: 'video', enabled: true }] }]
  };
  assert.equal(selectAnalysisVideoSources(fallbackProj).length, 1);
  assert.equal(selectAnalysisVideoSources(fallbackProj)[0].selectionReason, 'enabled-video-fallback');
});

test('parseVisualFilterOutput parses scdet, freezedetect (incl. trailing), and blackdetect with no fake confidence', () => {
  const stderr = [
    '[Parsed_freezedetect_2 @ 01] lavfi.freezedetect.freeze_start: 0',
    '[Parsed_scdet_1 @ 01] lavfi.scd.score: 25.391, lavfi.scd.time: 2.533334',
    '[Parsed_freezedetect_2 @ 01] lavfi.freezedetect.freeze_end: 2.533334',
    '[Parsed_blackdetect_3 @ 01] black_start:2.533334 black_end:4.066668 black_duration:1.533334',
    '[Parsed_freezedetect_2 @ 01] lavfi.freezedetect.freeze_start: 4.066668'
  ].join('\n');

  const events = parseVisualFilterOutput(stderr, {
    sourceId: 'm1',
    streamId: 'v1',
    streamIndex: 0,
    totalDurationSeconds: 6.5,
    syncMapping: { aligned: true, offsetSeconds: 10 },
    params: { ...DEFAULT_VISUAL_PARAMS, freezeMinDuration: 1.0 }
  });

  const scene = events.find(e => e.type === 'scene_change');
  assert.ok(scene);
  assert.equal(scene.score, 25.391);
  assert.equal(scene.timelineStartSeconds, 12.533);
  assert.equal(Object.prototype.hasOwnProperty.call(scene, 'confidence'), false);

  const black = events.find(e => e.type === 'black_frame');
  assert.ok(black);
  assert.equal(black.score, null);
  assert.equal(black.durationSeconds, 1.533);
  assert.equal(black.timelineStartSeconds, 12.533);

  const freezes = events.filter(e => e.type === 'freeze');
  assert.equal(freezes.length, 2);
  assert.equal(freezes[1].sourceEndSeconds, 6.5); // trailing open freeze closed
  assert.equal(freezes[1].timelineEndSeconds, 16.5);
});

test('selectKeyframeTargets deduplicates clustered cuts, enforces cap, and falls back to opening frame', () => {
  const clustered = [
    { type: 'scene_change', sourceStartSeconds: 2.0, score: 20 },
    { type: 'scene_change', sourceStartSeconds: 2.4, score: 35 }, // stronger, wins spacing conflict
    { type: 'scene_change', sourceStartSeconds: 6.0, score: 15 },
    { type: 'scene_change', sourceStartSeconds: 9.0, score: 40 }
  ];
  const targets = selectKeyframeTargets(clustered, 12, { keyframeMaxCount: 2, keyframeMinSpacingSeconds: 1.5 });
  assert.equal(targets.length, 2);
  assert.deepEqual(targets.map(t => t.sourceTimeSeconds), [2.5, 9.1]);

  const empty = selectKeyframeTargets([], 5, DEFAULT_VISUAL_PARAMS);
  assert.equal(empty.length, 1);
  assert.equal(empty[0].reason, 'opening_reference');
});

test('projectVisualAnalysisToTimeline updates timeline times without mutation and detects staleness', () => {
  const project = {
    media: [{ id: 'm1', name: 'scr.mp4', sizeBytes: 10, durationSeconds: 10, streams: [{ id: 'v1', streamIndex: 0, type: 'video', enabled: true, width: 640, height: 360, durationSeconds: 10 }] }],
    sync: { version: 2, status: 'needs_review', results: { v1: { streamId: 'v1', offsetSeconds: 47.402, status: 'synchronized', manual: true, confidence: 1 } } }
  };
  const va = {
    status: 'complete',
    sources: [{ mediaId: 'm1', mediaName: 'scr.mp4', streamId: 'v1', streamIndex: 0, fingerprint: 'old' }],
    events: [{ id: 'vis-1', streamId: 'v1', sourceStartSeconds: 2, sourceEndSeconds: 2 }],
    keyframes: [{ id: 'kf-1', streamId: 'v1', sourceTimeSeconds: 2.1, timelineTimeSeconds: 2.1 }]
  };

  const projected = projectVisualAnalysisToTimeline(va, project);
  assert.equal(projected.events[0].sourceStartSeconds, 2);
  assert.equal(projected.events[0].timelineStartSeconds, 49.402);
  assert.equal(projected.keyframes[0].timelineTimeSeconds, 49.502);
  assert.equal(projected.sources[0].syncMapping.verificationState, 'manual_unverified');
  assert.equal(projected.stale, true);

  project.media[0].streams[0].enabled = false;
  assert.equal(evaluateVisualStaleness(va, project).stale, true);
});

test('runVisualIntelligence detects scenes/freezes/black, extracts keyframes, preserves audio intel, and handles cancellation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-vis-test-'));
  try {
    // Audio-only project
    const aoProj = { id: 'ao', media: [{ id: 'ma', name: 'a.wav', streams: [{ id: 'a1', streamIndex: 0, type: 'audio', enabled: true }] }], sync: { results: {} } };
    const aoDoc = await runVisualIntelligence({ project: aoProj, workspaceDir: tmpDir });
    assert.equal(aoDoc.visualAnalysis.status, 'no_video');

    // Generate synthetic multi-scene video: red 2.2s -> black 1.2s -> blue 2.2s -> green 1.8s
    const projId = 'vis-real';
    const projDir = path.join(tmpDir, projId);
    await fs.mkdir(projDir, { recursive: true });
    const vidPath = path.join(projDir, 'scenes.mp4');
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=2.2:r=15',
      '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=1.2:r=15',
      '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:d=2.2:r=15',
      '-f', 'lavfi', '-i', 'color=c=green:s=640x360:d=1.8:r=15',
      '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      vidPath
    ]);

    // Pre-seed existing audio intelligence sidecar to verify strict preservation
    await saveProjectIntelligence(tmpDir, projId, {
      schemaVersion: '1.0.0',
      projectId: projId,
      status: 'complete',
      audioSource: { mediaId: 'ma', streamId: 'a1' },
      transcription: { status: 'ok', segments: [{ id: 'tr-0001', text: 'Keep me!' }] },
      silence: { status: 'ok', pauses: [{ id: 'pause-0001', durationSeconds: 0.9 }], speechIntervals: [] }
    });

    const project = {
      id: projId,
      media: [{
        id: 'mv1', name: 'scenes.mp4', path: vidPath, sizeBytes: 1000, durationSeconds: 7.4,
        streams: [{ id: 'sv1', streamIndex: 0, type: 'video', enabled: true, category: 'screen', priority: 'primary', durationSeconds: 7.4, width: 640, height: 360 }]
      }],
      sync: { version: 2, status: 'complete', results: { sv1: { streamId: 'sv1', offsetSeconds: 3.0, status: 'synchronized', confidence: 1, method: 'same-source', manual: false } } }
    };

    const result = await runVisualIntelligence({
      project,
      workspaceDir: tmpDir,
      rawParams: { sceneThreshold: 10, freezeMinDuration: 1.0, blackMinDuration: 0.5, keyframeMaxCount: 8, keyframeMinSpacingSeconds: 0.8 }
    });

    // Audio intelligence preserved verbatim!
    assert.equal(result.transcription.segments[0].text, 'Keep me!');
    assert.equal(result.silence.pauses[0].durationSeconds, 0.9);

    // Visual detections & extracted JPEG keyframes
    const va = result.visualAnalysis;
    assert.equal(va.status, 'complete');
    assert.ok(va.events.some(e => e.type === 'scene_change'), 'expected scene_change events');
    assert.ok(va.events.some(e => e.type === 'black_frame'), 'expected black_frame event');
    assert.ok(va.events.some(e => e.type === 'freeze'), 'expected freeze event');
    assert.ok(va.keyframes.length >= 2, `expected keyframes, got ${va.keyframes.length}`);

    for (const kf of va.keyframes) {
      const st = await fs.stat(kf.path);
      assert.ok(st.size > 500);
      assert.equal(kf.timelineTimeSeconds, Number((kf.sourceTimeSeconds + 3.0).toFixed(3)));
    }

    // Cancellation leaves zero .tmp-* staging dirs
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => runVisualIntelligence({ project, workspaceDir: tmpDir, signal: ac.signal }),
      err => err.code === 'ABORTED'
    );
    const kfDirs = await fs.readdir(path.join(projDir, 'intelligence-frames'));
    assert.equal(kfDirs.some(n => n.startsWith('.tmp-')), false, kfDirs.join(', '));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
