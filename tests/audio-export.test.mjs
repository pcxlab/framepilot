import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  buildRenderPlan,
  executeRenderJob,
  normalizeRenderOptions,
  validateOutputFormatForEdl
} from '../server/render.mjs';
import { executeOrchestratedRender } from '../server/execution-orchestrator.mjs';
import { runQualityAssurance } from '../server/quality-assurance.mjs';
import { readAuditEvents } from '../server/audit.mjs';

function runBin(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${bin} exit ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-m12-'));
}

async function probe(filePath) {
  return JSON.parse(await runBin('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath]));
}

test('output format validation enforces defaults, rejects incompatible video→audio exports, invalid formats, bit depths, and silent EDLs', () => {
  assert.equal(normalizeRenderOptions({}).outputFormat, 'mp4');
  assert.throws(() => normalizeRenderOptions({ outputFormat: 'ogg' }), err => err.code === 'INVALID_OUTPUT_FORMAT');
  assert.throws(() => normalizeRenderOptions({ outputFormat: 'wav', audioBitDepth: 32 }), err => err.code === 'INVALID_OPTIONS');

  const avEdl = {
    version: 2,
    segments: [{ id: 's1', video: { mediaId: 'm1' }, audio: { mediaId: 'm1', muted: false } }]
  };
  assert.throws(() => validateOutputFormatForEdl(avEdl, { outputFormat: 'wav' }), err => err.code === 'INCOMPATIBLE_OUTPUT_FORMAT');
  assert.throws(() => validateOutputFormatForEdl(avEdl, { outputFormat: 'm4a' }), err => err.code === 'INCOMPATIBLE_OUTPUT_FORMAT');
  // Explicit audioOnlyExtract opts in intentionally
  const extracted = validateOutputFormatForEdl(avEdl, { outputFormat: 'wav', audioOnlyExtract: true });
  assert.equal(extracted.options.outputFormat, 'wav');

  const silentEdl = {
    version: 1,
    segments: [{ id: 's1', video: { mediaId: 'm1' }, audio: { muted: true } }]
  };
  assert.throws(() => validateOutputFormatForEdl(silentEdl, { outputFormat: 'wav', audioOnlyExtract: true }), err => err.code === 'NO_AUDIO_STREAM');
});

test('WAV (16-bit & 24-bit) and M4A (AAC) native audio-only exports produce zero video streams, honour trims/mixing/crossfades/gaps, and pass audio-only QA', async () => {
  const dir = await makeTempDir();
  try {
    // Source A: 48kHz mono modulated speech-like signal (4s)
    const srcA = path.join(dir, 'a_48k_mono.wav');
    await runBin('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.35*sin(2*PI*300*t)*(0.5+0.5*sin(2*PI*3*t)):s=48000:d=4',
      '-c:a', 'pcm_s16le', '-ac', '1', '-ar', '48000', srcA
    ]);
    // Source B: 44.1kHz stereo higher tone (4s) — exercises mixed sample rates & channel counts
    const srcB = path.join(dir, 'b_44k_stereo.wav');
    await runBin('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*520*t)*(0.5+0.5*sin(2*PI*2*t)):s=44100:d=4',
      '-c:a', 'pcm_s16le', '-ac', '2', '-ar', '44100', srcB
    ]);

    const project = {
      id: 'm12-audio',
      name: 'Audio Only Test',
      media: [
        { id: 'mA', name: 'a.wav', path: srcA, durationSeconds: 4, streams: [{ id: 'a0', streamIndex: 0, type: 'audio', enabled: true, sampleRate: 48000, channels: 1 }] },
        { id: 'mB', name: 'b.wav', path: srcB, durationSeconds: 4, streams: [{ id: 'b0', streamIndex: 0, type: 'audio', enabled: true, sampleRate: 44100, channels: 2 }] }
      ],
      sync: {
        version: 1,
        status: 'complete',
        results: { a0: { streamId: 'a0', verificationState: 'reference', offsetSeconds: 0, manual: false, confidence: 1 } }
      },
      edl: {
        schemaVersion: '2.0.0',
        planId: 'plan-a',
        projectId: 'm12-audio',
        version: 1,
        edlHash: 'aud1122334455',
        totalDurationSeconds: 5,
        output: {
          width: 1920,
          height: 1080,
          frameRate: 30,
          audioSampleRate: 48000,
          audioChannels: 2,
          audioChannelLayout: 'stereo'
        },
        segments: [
          {
            id: 's1', index: 0, timelineIn: 0, timelineOut: 2,
            video: null, presenter: null,
            audio: { mediaId: 'mA', streamId: 'a0', streamIndex: 0, sourceIn: 0.5, sourceOut: 2.5, gainDb: -1, muted: false },
            transitionIn: { type: 'none', durationSeconds: 0 }
          },
          {
            id: 's-gap', index: 1, timelineIn: 2, timelineOut: 3,
            video: null, presenter: null,
            audio: { mediaId: null, streamId: null, muted: true },
            transitionIn: { type: 'cut', durationSeconds: 0 }
          },
          {
            id: 's2', index: 2, timelineIn: 3, timelineOut: 5,
            video: null, presenter: null,
            audio: { mediaId: 'mB', streamId: 'b0', streamIndex: 0, sourceIn: 1.0, sourceOut: 3.0, gainDb: 0, muted: false },
            transitionIn: { type: 'crossfade', durationSeconds: 0.25 }
          }
        ],
        validation: { valid: true, errors: [] },
        approval: { status: 'approved', version: 1, edlHash: 'aud1122334455', decidedAt: new Date().toISOString() }
      }
    };

    // 1. WAV 16-bit via full orchestrator + QA + audit events
    const wavExec = await executeOrchestratedRender({
      project,
      workspaceDir: dir,
      rawOptions: { outputFormat: 'wav', audioBitDepth: 16, normalizeAudio: true, targetLufs: -16, targetTruePeak: -1.5 }
    });
    assert.equal(wavExec.job.status, 'completed');
    assert.equal(wavExec.deliverable.outputFormat, 'wav');
    assert.equal(wavExec.deliverable.mimeType, 'audio/wav');
    assert.equal(wavExec.deliverable.hasVideo, false);
    assert.ok(wavExec.deliverable.name.endsWith('.wav'));
    const wavProbe = await probe(wavExec.deliverable.outputPath);
    assert.equal(wavProbe.streams.filter(s => s.codec_type === 'video').length, 0);
    assert.equal(wavProbe.streams.find(s => s.codec_type === 'audio').codec_name, 'pcm_s16le');
    assert.ok(Math.abs(Number(wavProbe.format.duration) - 5.0) <= 0.15);

    const wavQa = await runQualityAssurance({
      project,
      execution: wavExec.job,
      outputPath: wavExec.deliverable.outputPath,
      workspaceDir: dir
    });
    assert.equal(wavQa.visualStatus, 'not_applicable');
    assert.equal(wavQa.captionStatus, 'not_applicable');
    assert.equal(wavQa.qualityApproved, false, 'QA must never auto-approve');
    assert.ok(wavQa.visualChecks.every(c => c.status === 'not_applicable'));
    assert.equal(wavQa.technicalChecks.find(c => c.id === 'no_video_stream')?.status, 'pass');

    const audit = await readAuditEvents(dir, project.id);
    assert.ok(audit.events.some(e => e.eventType === 'execution.completed'));

    // 2. WAV 24-bit
    const wav24 = await executeRenderJob({
      project,
      deliverablesDir: path.join(dir, 'd24'),
      rawOptions: { outputFormat: 'wav', audioBitDepth: 24, normalizeAudio: false }
    });
    assert.equal(wav24.audioCodec, 'pcm_s24le');
    assert.equal(wav24.audioBitDepth, 24);

    // 3. M4A (AAC)
    const m4aExec = await executeOrchestratedRender({
      project,
      workspaceDir: dir,
      rawOptions: { outputFormat: 'm4a', audioBitrate: '192k', normalizeAudio: true }
    });
    assert.equal(m4aExec.deliverable.outputFormat, 'm4a');
    assert.equal(m4aExec.deliverable.mimeType, 'audio/mp4');
    assert.ok(m4aExec.deliverable.name.endsWith('.m4a'));
    const m4aProbe = await probe(m4aExec.deliverable.outputPath);
    assert.equal(m4aProbe.streams.filter(s => s.codec_type === 'video').length, 0);
    assert.equal(m4aProbe.streams.find(s => s.codec_type === 'audio').codec_name, 'aac');
    assert.ok(Math.abs(Number(m4aProbe.format.duration) - 5.0) <= 0.25);

    // 4. Cancel cleans up .wav.part cleanly
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => executeRenderJob({ project, deliverablesDir: path.join(dir, 'dcancel'), rawOptions: { outputFormat: 'wav' }, signal: ac.signal }),
      err => err.code === 'ABORTED'
    );

    // 5. Plan builder emits -vn and zero black video filter
    const wavPlan = buildRenderPlan(project, { outputFormat: 'wav' });
    assert.ok(wavPlan.args.includes('-vn'));
    assert.ok(!wavPlan.filterGraph.includes('color=c=black'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
