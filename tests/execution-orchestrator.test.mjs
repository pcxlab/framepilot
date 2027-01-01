import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  EXECUTION_SCHEMA_VERSION,
  ExecutionError,
  buildExecutionPlan,
  executeOrchestratedRender,
  findUnsupportedOperations,
  loadExecutionHistory,
  validateExecutionRequest,
  validateRenderedOutputQuality
} from '../server/execution-orchestrator.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-500)}`));
    });
  });
}

async function createTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-exec-test-'));
}

async function createSyntheticClip(filePath, { width = 320, height = 180, fps = 15, duration = 2, color = '0x2d6a4f', freq = 440, withAudio = true } = {}) {
  const args = [
    '-y',
    '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=${fps}:duration=${duration}`
  ];
  if (withAudio) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${duration}`);
  }
  args.push(
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-r', String(fps)
  );
  if (withAudio) {
    args.push('-c:a', 'aac', '-ar', '48000', '-ac', '1');
  }
  args.push('-t', String(duration), filePath);
  await runFfmpeg(args);
  const stat = await fs.stat(filePath);
  return { sizeBytes: stat.size, color };
}

function makeFixtureProject({ projectId = 'proj-a', screenPath, presenterPath = null, approvalStatus = 'approved', stale = false, edlOverrides = {} } = {}) {
  const media = [
    {
      id: 'm-screen',
      name: 'screen.mp4',
      path: screenPath,
      sizeBytes: 1024,
      durationSeconds: 2,
      streams: [
        {
          id: 'm-screen:0',
          streamIndex: 0,
          type: 'video',
          enabled: true,
          category: 'screen',
          priority: 'primary',
          width: 320,
          height: 180,
          frameRate: '15/1'
        },
        {
          id: 'm-screen:1',
          streamIndex: 1,
          type: 'audio',
          enabled: true,
          category: 'audio',
          priority: 'primary',
          sampleRate: 48000,
          channels: 1,
          channelLayout: 'mono',
          syncReference: true
        }
      ]
    }
  ];

  if (presenterPath) {
    media.push({
      id: 'm-pres',
      name: 'presenter.mp4',
      path: presenterPath,
      sizeBytes: 1024,
      durationSeconds: 2,
      streams: [
        {
          id: 'm-pres:0',
          streamIndex: 0,
          type: 'video',
          enabled: true,
          category: 'presenter',
          priority: 'primary',
          width: 320,
          height: 180,
          frameRate: '15/1'
        }
      ]
    });
  }

  const edl = {
    schemaVersion: '2.0.0',
    planId: 'plan-1',
    projectId,
    projectName: 'Exec Test',
    version: 3,
    edlHash: 'abcdef0123456789',
    stale,
    staleReason: stale ? 'Media updated' : null,
    output: {
      width: 320,
      height: 180,
      aspectRatio: '16:9',
      frameRate: 15,
      container: 'mp4',
      videoCodec: 'libx264',
      audioCodec: 'aac',
      audioSampleRate: 48000,
      audioChannels: 1,
      audioChannelLayout: 'mono'
    },
    totalDurationSeconds: 2,
    sources: {
      screen: { mediaId: 'm-screen', streamId: 'm-screen:0', mediaName: 'screen.mp4' },
      presenterPrimary: presenterPath ? { mediaId: 'm-pres', streamId: 'm-pres:0', mediaName: 'presenter.mp4' } : null,
      presenterSecondary: [],
      audioPrimary: { mediaId: 'm-screen', streamId: 'm-screen:1', mediaName: 'screen.mp4' },
      audioSecondary: []
    },
    segments: [
      {
        id: 'seg-1',
        index: 0,
        timelineIn: 0,
        timelineOut: 2,
        durationSeconds: 2,
        layout: presenterPath ? 'screen-with-pip' : 'screen-full',
        video: {
          mediaId: 'm-screen',
          mediaName: 'screen.mp4',
          streamId: 'm-screen:0',
          streamIndex: 0,
          sourceIn: 0,
          sourceOut: 2,
          scaleMode: 'contain'
        },
        presenter: presenterPath
          ? {
              visible: true,
              role: 'primary',
              mediaId: 'm-pres',
              mediaName: 'presenter.mp4',
              streamId: 'm-pres:0',
              streamIndex: 0,
              sourceIn: 0,
              sourceOut: 2,
              placement: {
                position: 'bottom-right',
                widthRatio: 0.26,
                marginPx: 10,
                borderRadiusPx: 8
              }
            }
          : null,
        audio: {
          mediaId: 'm-screen',
          mediaName: 'screen.mp4',
          streamId: 'm-screen:1',
          streamIndex: 1,
          sourceIn: 0,
          sourceOut: 2,
          gainDb: 0,
          muted: false
        },
        transitionIn: { type: 'none', durationSeconds: 0 }
      }
    ],
    validation: { valid: true, errors: [] },
    approval: {
      status: approvalStatus,
      version: 3,
      edlHash: 'abcdef0123456789',
      decidedAt: approvalStatus === 'approved' ? new Date().toISOString() : null,
      note: null
    },
    ...edlOverrides
  };

  return {
    id: projectId,
    name: 'Exec Test',
    media,
    sync: {
      version: 1,
      status: 'complete',
      referenceStreamId: 'm-screen:1',
      results: {
        'm-screen:1': {
          streamId: 'm-screen:1',
          mediaId: 'm-screen',
          mediaName: 'screen.mp4',
          streamIndex: 1,
          offsetSeconds: 0,
          status: 'reference',
          verificationState: 'reference',
          manual: false,
          confidence: 1
        },
        ...(presenterPath
          ? {
              'm-pres:0': {
                streamId: 'm-pres:0',
                mediaId: 'm-pres',
                mediaName: 'presenter.mp4',
                streamIndex: 0,
                offsetSeconds: 0,
                status: 'needs_review',
                verificationState: 'manual_unverified',
                manual: true,
                confidence: 0
              }
            }
          : {})
      }
    },
    edl,
    deliverables: []
  };
}

test('buildExecutionPlan produces deterministic plan and detects graphic-vs-PiP overlap and sync uncertainty', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    const presPath = path.join(dir, 'pres.mp4');
    await fs.writeFile(screenPath, 'x');
    await fs.writeFile(presPath, 'x');

    const project = makeFixtureProject({
      screenPath,
      presenterPath: presPath,
      edlOverrides: {
        graphics: [
          {
            id: 'callout-overlap',
            type: 'callout',
            timelineIn: 0,
            timelineOut: 1.5,
            width: 120,
            height: 60,
            position: 'bottom-right',
            marginPx: 10,
            props: { title: 'Note' }
          }
        ]
      }
    });

    const plan = buildExecutionPlan(project, { normalizeAudio: true, targetLufs: -16, targetTruePeak: -1.5 });
    assert.equal(plan.schemaVersion, EXECUTION_SCHEMA_VERSION);
    assert.equal(plan.edlVersion, 3);
    assert.equal(plan.edlHash, 'abcdef0123456789');
    assert.equal(plan.hasAudio, true);
    assert.equal(plan.hasGraphics, true);
    assert.equal(plan.hasPresenterPip, true);
    assert.equal(plan.unsupportedOperations.length, 0);
    assert.equal(plan.missingMedia.length, 0);

    const codes = plan.qualityChecks.map(c => c.code);
    assert.ok(codes.includes('GRAPHIC_PIP_OVERLAP'), 'expected spatial overlap warning');
    assert.ok(codes.includes('PIP_SHAPE_NOTE'), 'expected PiP rounded-rectangle note');
    assert.ok(codes.includes('SYNC_UNCERTAINTY_USED_STREAM'), 'expected sync uncertainty warning for used manual stream');
    assert.ok(codes.includes('LOUDNORM_SINGLE_PASS'), 'expected loudnorm precision note');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('validateExecutionRequest blocks unapproved, pending proposal, stale, mismatched hash, missing media, and unsupported ops', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'x');

    // Pending (e.g. newly applied proposal EDL)
    await assert.rejects(
      () => validateExecutionRequest(makeFixtureProject({ screenPath, approvalStatus: 'pending' })),
      err => err.code === 'EDL_NOT_APPROVED' && err.statusCode === 409
    );

    // Rejected
    await assert.rejects(
      () => validateExecutionRequest(makeFixtureProject({ screenPath, approvalStatus: 'rejected' })),
      err => err.code === 'EDL_NOT_APPROVED'
    );

    // Stale
    await assert.rejects(
      () => validateExecutionRequest(makeFixtureProject({ screenPath, stale: true })),
      err => err.code === 'EDL_STALE' && err.statusCode === 409
    );

    // Version / hash binding mismatch
    await assert.rejects(
      () => validateExecutionRequest(makeFixtureProject({ screenPath }), { edlVersion: 99 }),
      err => err.code === 'EDL_VERSION_MISMATCH' && err.statusCode === 409
    );
    await assert.rejects(
      () => validateExecutionRequest(makeFixtureProject({ screenPath }), { edlHash: 'wronghash' }),
      err => err.code === 'EDL_HASH_MISMATCH' && err.statusCode === 409
    );

    // Missing media file on disk
    await assert.rejects(
      () => validateExecutionRequest(makeFixtureProject({ screenPath: path.join(dir, 'missing.mp4') })),
      err => err.code === 'MISSING_SOURCE_FILE'
    );

    // Unsupported transition
    const badTrans = makeFixtureProject({ screenPath });
    badTrans.edl.segments[0].transitionIn = { type: 'wipe-left', durationSeconds: 0.5 };
    assert.equal(findUnsupportedOperations(badTrans.edl).length, 1);
    await assert.rejects(
      () => validateExecutionRequest(badTrans),
      err => err.code === 'UNSUPPORTED_OPERATION'
    );

    // Invalid captions rejected before rendering (Milestone 9 validates canonical caption cues)
    const withCaptions = makeFixtureProject({ screenPath, edlOverrides: { captions: [{ text: 'Hello' }] } });
    await assert.rejects(
      () => validateExecutionRequest(withCaptions),
      err => err.code === 'INVALID_CAPTIONS' && err.statusCode === 400
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('executeOrchestratedRender tracks full lifecycle, persists history, handles cancellation and render failures, and blocks failed validation', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');
    const project = makeFixtureProject({ screenPath, projectId: 'proj-lifecycle' });

    // 1. Successful mocked execution — checks stage order and visualVerification flag
    const stagesSeen = [];
    const result = await executeOrchestratedRender({
      project,
      workspaceDir: dir,
      binding: { edlVersion: 3, edlHash: 'abcdef0123456789' },
      onUpdate: job => {
        if (stagesSeen[stagesSeen.length - 1] !== job.stage) stagesSeen.push(job.stage);
      },
      renderRunner: async ({ deliverablesDir, onProgress }) => {
        onProgress({ phase: 'rendering', percent: 50, currentTimeSeconds: 1, totalDurationSeconds: 2 });
        return {
          id: 'deliv-1',
          name: 'out.mp4',
          status: 'ready',
          outputPath: path.join(deliverablesDir, 'out.mp4'),
          logPath: path.join(deliverablesDir, 'out.log'),
          durationSeconds: 2,
          renderElapsedSeconds: 0.5,
          verification: []
        };
      },
      outputValidator: async () => ({
        schemaVersion: EXECUTION_SCHEMA_VERSION,
        validatedAt: new Date().toISOString(),
        status: 'pass',
        checks: [{ id: 'av_duration_sync', label: 'A/V sync', status: 'pass', detail: 'delta 0.000s' }],
        warnings: [],
        findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
        metrics: { durationSeconds: 2 },
        visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
      })
    });

    assert.equal(result.job.status, 'completed');
    assert.equal(result.job.stage, 'completed');
    assert.equal(result.deliverable.validationStatus, 'pass');
    assert.equal(result.deliverable.validationSummary.visualVerified, false);
    assert.deepEqual(stagesSeen, ['queued', 'validating', 'preparing', 'rendering', 'finalizing', 'validating_output', 'completed']);

    // 2. Failed post-render validation must NOT register a ready deliverable
    await assert.rejects(
      () =>
        executeOrchestratedRender({
          project,
          workspaceDir: dir,
          renderRunner: async ({ deliverablesDir }) => ({
            id: 'deliv-bad',
            name: 'bad.mp4',
            status: 'ready',
            outputPath: path.join(deliverablesDir, 'bad.mp4'),
            logPath: path.join(deliverablesDir, 'bad.log'),
            durationSeconds: 0.1
          }),
          outputValidator: async () => ({
            schemaVersion: EXECUTION_SCHEMA_VERSION,
            validatedAt: new Date().toISOString(),
            status: 'fail',
            checks: [{ id: 'audio_stream', label: 'Audio stream', status: 'fail', detail: 'Missing audio' }],
            warnings: [],
            findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
            metrics: {},
            visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
          })
        }),
      err => err instanceof ExecutionError && err.code === 'OUTPUT_VALIDATION_FAILED' && err.statusCode === 422
    );

    // 3. Cancellation
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        executeOrchestratedRender({
          project,
          workspaceDir: dir,
          signal: ac.signal
        }),
      err => err.code === 'ABORTED'
    );

    // 4. Render runner failure
    await assert.rejects(
      () =>
        executeOrchestratedRender({
          project,
          workspaceDir: dir,
          renderRunner: async () => {
            throw new Error('Simulated ffmpeg crash');
          }
        }),
      /Simulated ffmpeg crash/
    );

    const history = await loadExecutionHistory(dir, 'proj-lifecycle');
    assert.equal(history.jobs.length, 4);
    assert.equal(history.jobs[0].status, 'failed');
    assert.equal(history.jobs[1].status, 'cancelled');
    assert.equal(history.jobs[2].status, 'failed');
    assert.equal(history.jobs[2].deliverableId, null);
    assert.equal(history.jobs[3].status, 'completed');
    assert.equal(history.jobs[3].deliverableId, 'deliv-1');

    // Project isolation: another project has empty history
    const otherHistory = await loadExecutionHistory(dir, 'proj-other');
    assert.equal(otherHistory.jobs.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('real FFmpeg end-to-end orchestrated render validates output and preserves EDL and sync immutably', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await createSyntheticClip(screenPath, { width: 320, height: 180, fps: 15, duration: 2 });

    const project = makeFixtureProject({ screenPath, projectId: 'proj-e2e' });
    const edlBefore = JSON.stringify(project.edl);
    const syncBefore = JSON.stringify(project.sync);

    const result = await executeOrchestratedRender({
      project,
      workspaceDir: dir,
      rawOptions: { normalizeAudio: true, targetLufs: -16, targetTruePeak: -1.5 },
      binding: { edlVersion: project.edl.version, edlHash: project.edl.edlHash }
    });

    assert.equal(result.job.status, 'completed');
    assert.equal(result.job.stage, 'completed');
    assert.ok(['pass', 'warn'].includes(result.validation.status));
    assert.equal(result.validation.visualVerification.verified, false);
    assert.ok(result.validation.metrics.durationSeconds > 1.8);
    assert.equal(result.validation.metrics.videoCodec, 'h264');
    assert.equal(result.validation.metrics.pixelFormat, 'yuv420p');
    assert.equal(result.validation.metrics.audioCodec, 'aac');
    assert.equal(result.deliverable.executionJobId, result.job.id);
    assert.equal(JSON.stringify(project.edl), edlBefore, 'EDL must remain immutable');
    assert.equal(JSON.stringify(project.sync), syncBefore, 'Sync must remain immutable');

    const stat = await fs.stat(result.deliverable.outputPath);
    assert.ok(stat.size > 0);
    const logStat = await fs.stat(result.deliverable.logPath);
    assert.ok(logStat.size > 0);

    // Negative validator test: pure black video without audio when audio is expected fails validation
    const blackPath = path.join(dir, 'black.mp4');
    await runFfmpeg([
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=15:d=2.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      blackPath
    ]);
    const badVal = await validateRenderedOutputQuality({
      outputPath: blackPath,
      plan: result.plan
    });
    assert.equal(badVal.status, 'fail', 'missing expected audio must fail validation');
    assert.ok(badVal.findings.blackRegions.length > 0, 'blackdetect must report black region');
    assert.ok(badVal.findings.frozenSections.length > 0, 'freezedetect must report static black video');
    assert.equal(badVal.visualVerification.verified, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
