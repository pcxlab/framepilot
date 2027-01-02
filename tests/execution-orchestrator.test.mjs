import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  appendAuditEvent,
  readAuditEvents
} from '../server/audit.mjs';
import {
  EXECUTION_SCHEMA_VERSION,
  ExecutionError,
  buildExecutionPlan,
  commitDeliverableSnapshot,
  executeOrchestratedRender,
  findUnsupportedOperations,
  loadExecutionHistory,
  reconcileActiveProjectWithSnapshot,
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

test('Stage 4.1: terminal completed is strictly gated on deliverable persistence (no race, immediate read, delayed persist)', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');
    const project = makeFixtureProject({ screenPath, projectId: 'proj-persist-order' });
    const projectFile = path.join(dir, 'proj-persist-order.json');
    await fs.writeFile(projectFile, JSON.stringify(project), 'utf8');

    const timeline = [];
    let releasePersist;
    let persistStarted;
    const persistStartedPromise = new Promise(resolve => { persistStarted = resolve; });
    const persistGate = new Promise(resolve => { releasePersist = resolve; });
    let observedProjectAtCompletion = null;
    let observedHistoryAtCompletion = null;
    const eventsOnUpdate = [];

    const runPromise = executeOrchestratedRender({
      project,
      workspaceDir: dir,
      binding: { edlVersion: 3, edlHash: 'abcdef0123456789' },
      renderRunner: async ({ deliverablesDir }) => ({
        id: 'deliv-ordered',
        name: 'ordered.mp4',
        status: 'ready',
        outputPath: path.join(deliverablesDir, 'ordered.mp4'),
        logPath: path.join(deliverablesDir, 'ordered.log'),
        durationSeconds: 2,
        renderElapsedSeconds: 0.2,
        verification: []
      }),
      outputValidator: async () => ({
        schemaVersion: EXECUTION_SCHEMA_VERSION,
        validatedAt: new Date().toISOString(),
        status: 'pass',
        checks: [{ id: 'av_duration_sync', label: 'A/V sync', status: 'pass', detail: 'delta 0.000s' }],
        warnings: [],
        findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
        metrics: { durationSeconds: 2 },
        visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
      }),
      persistDeliverable: async decorated => {
        timeline.push('persist_started');
        persistStarted();
        await persistGate;
        const nextProject = {
          ...project,
          deliverables: [decorated, ...project.deliverables],
          updatedAt: new Date().toISOString()
        };
        await fs.writeFile(projectFile, JSON.stringify(nextProject), 'utf8');
        timeline.push('persist_committed');
      },
      onUpdate: job => {
        eventsOnUpdate.push({ status: job.status, stage: job.stage, deliverableId: job.deliverableId });
        if (job.status === 'completed') {
          timeline.push('completed_emitted');
          // Synchronous immediate reads at the exact moment completion is exposed
          observedProjectAtCompletion = fs.readFile(projectFile, 'utf8').then(raw => JSON.parse(raw));
          observedHistoryAtCompletion = loadExecutionHistory(dir, 'proj-persist-order');
        }
      }
    });

    // Wait deterministically until persistDeliverable is actually running and blocked
    await persistStartedPromise;

    // While persistence is delayed, terminal completed MUST NOT be emitted or persisted
    assert.equal(eventsOnUpdate.some(e => e.status === 'completed'), false);
    const historyWhileBlocked = await loadExecutionHistory(dir, 'proj-persist-order');
    assert.equal(historyWhileBlocked.jobs.length, 1);
    assert.equal(historyWhileBlocked.jobs[0].status, 'running');
    assert.equal(historyWhileBlocked.jobs[0].deliverableId, null);
    const projectWhileBlocked = JSON.parse(await fs.readFile(projectFile, 'utf8'));
    assert.equal(projectWhileBlocked.deliverables.length, 0);

    // Release the persistence gate and wait for completion
    releasePersist();
    const result = await runPromise;

    assert.deepEqual(timeline, ['persist_started', 'persist_committed', 'completed_emitted']);
    assert.equal(result.job.status, 'completed');
    assert.equal(result.job.deliverableId, 'deliv-ordered');

    const projAtCompletion = await observedProjectAtCompletion;
    assert.equal(projAtCompletion.deliverables.length, 1);
    assert.equal(projAtCompletion.deliverables[0].id, 'deliv-ordered');
    assert.equal(projAtCompletion.deliverables[0].executionJobId, result.job.id);
    assert.equal(projAtCompletion.deliverables[0].validationStatus, 'pass');

    const histAtCompletion = await observedHistoryAtCompletion;
    assert.equal(histAtCompletion.jobs[0].status, 'completed');
    assert.equal(histAtCompletion.jobs[0].deliverableId, 'deliv-ordered');

    const audit = await readAuditEvents(dir, 'proj-persist-order');
    assert.equal(audit.chainValid, true);
    assert.ok(audit.events.some(e => e.eventType === 'execution.completed' && e.outcome === 'completed'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.1: persistence failure prevents completed emission, preserves recovery context, and records failed audit', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');
    const project = makeFixtureProject({ screenPath, projectId: 'proj-persist-fail' });
    const projectFile = path.join(dir, 'proj-persist-fail.json');
    await fs.writeFile(projectFile, JSON.stringify(project), 'utf8');

    const eventsOnUpdate = [];
    const ac = new AbortController();
    let expectedOutputPath = null;
    let expectedLogPath = null;

    await assert.rejects(
      () =>
        executeOrchestratedRender({
          project,
          workspaceDir: dir,
          signal: ac.signal,
          binding: { edlVersion: 3, edlHash: 'abcdef0123456789' },
          renderRunner: async ({ deliverablesDir }) => {
            expectedOutputPath = path.join(deliverablesDir, 'rendered.mp4');
            expectedLogPath = path.join(deliverablesDir, 'rendered.log');
            return {
              id: 'deliv-unpersisted',
              name: 'rendered.mp4',
              status: 'ready',
              outputPath: expectedOutputPath,
              logPath: expectedLogPath,
              durationSeconds: 2,
              renderElapsedSeconds: 0.2,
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
          }),
          persistDeliverable: async () => {
            // Even if an abort arrives near persistence failure, the failure must stay honest (not masked as cancelled).
            ac.abort();
            throw new Error('Simulated ENOSPC during project snapshot write');
          },
          onUpdate: job => {
            eventsOnUpdate.push({ status: job.status, stage: job.stage });
          }
        }),
      err =>
        err instanceof ExecutionError &&
        err.code === 'DELIVERABLE_PERSIST_FAILED' &&
        err.statusCode === 500 &&
        err.details?.outputPath === expectedOutputPath &&
        err.details?.logPath === expectedLogPath &&
        err.details?.deliverableId === 'deliv-unpersisted'
    );

    assert.equal(eventsOnUpdate.some(e => e.status === 'completed'), false);
    assert.equal(eventsOnUpdate[eventsOnUpdate.length - 1].status, 'failed');

    const storedProject = JSON.parse(await fs.readFile(projectFile, 'utf8'));
    assert.equal(storedProject.deliverables.length, 0);

    const history = await loadExecutionHistory(dir, 'proj-persist-fail');
    assert.equal(history.jobs.length, 1);
    assert.equal(history.jobs[0].status, 'failed');
    assert.equal(history.jobs[0].deliverableId, null);
    assert.equal(history.jobs[0].outputPath, expectedOutputPath);
    assert.equal(history.jobs[0].logPath, expectedLogPath);
    assert.equal(history.jobs[0].validation?.status, 'pass');
    assert.match(history.jobs[0].error, /Simulated ENOSPC/);

    const audit = await readAuditEvents(dir, 'proj-persist-fail');
    assert.equal(audit.chainValid, true);
    assert.equal(audit.events.some(e => e.eventType === 'execution.completed'), false);
    assert.ok(
      audit.events.some(
        e => e.eventType === 'execution.failed' && e.errorCode === 'DELIVERABLE_PERSIST_FAILED' && e.outcome === 'failed'
      )
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.1: cancellation before persist skips persistence; abort during in-flight commit still reports committed deliverable', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');

    // Case A: abort right after validation, before persistDeliverable begins
    const projectA = makeFixtureProject({ screenPath, projectId: 'proj-cancel-before-persist' });
    const acA = new AbortController();
    let persistCalledA = false;
    await assert.rejects(
      () =>
        executeOrchestratedRender({
          project: projectA,
          workspaceDir: dir,
          signal: acA.signal,
          renderRunner: async ({ deliverablesDir }) => ({
            id: 'deliv-a',
            name: 'a.mp4',
            status: 'ready',
            outputPath: path.join(deliverablesDir, 'a.mp4'),
            logPath: path.join(deliverablesDir, 'a.log'),
            durationSeconds: 2,
            renderElapsedSeconds: 0.1,
            verification: []
          }),
          outputValidator: async () => {
            acA.abort();
            return {
              schemaVersion: EXECUTION_SCHEMA_VERSION,
              validatedAt: new Date().toISOString(),
              status: 'pass',
              checks: [],
              warnings: [],
              findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
              metrics: { durationSeconds: 2 },
              visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
            };
          },
          persistDeliverable: async () => {
            persistCalledA = true;
          }
        }),
      err => err instanceof ExecutionError && err.code === 'ABORTED'
    );
    assert.equal(persistCalledA, false);
    const histA = await loadExecutionHistory(dir, 'proj-cancel-before-persist');
    assert.equal(histA.jobs[0].status, 'cancelled');
    assert.equal(histA.jobs[0].deliverableId, null);
    const auditA = await readAuditEvents(dir, 'proj-cancel-before-persist');
    assert.equal(auditA.events.some(e => e.eventType === 'execution.completed'), false);
    assert.ok(auditA.events.some(e => e.eventType === 'execution.cancelled'));

    // Case B: abort arrives after persistDeliverable has started and commits successfully
    const projectB = makeFixtureProject({ screenPath, projectId: 'proj-abort-during-persist' });
    const acB = new AbortController();
    let committedIdB = null;
    const resB = await executeOrchestratedRender({
      project: projectB,
      workspaceDir: dir,
      signal: acB.signal,
      renderRunner: async ({ deliverablesDir }) => ({
        id: 'deliv-b',
        name: 'b.mp4',
        status: 'ready',
        outputPath: path.join(deliverablesDir, 'b.mp4'),
        logPath: path.join(deliverablesDir, 'b.log'),
        durationSeconds: 2,
        renderElapsedSeconds: 0.1,
        verification: []
      }),
      outputValidator: async () => ({
        schemaVersion: EXECUTION_SCHEMA_VERSION,
        validatedAt: new Date().toISOString(),
        status: 'pass',
        checks: [],
        warnings: [],
        findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
        metrics: { durationSeconds: 2 },
        visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
      }),
      persistDeliverable: async decorated => {
        acB.abort();
        committedIdB = decorated.id;
      }
    });
    assert.equal(committedIdB, 'deliv-b');
    assert.equal(resB.job.status, 'completed');
    assert.equal(resB.job.deliverableId, 'deliv-b');
    const histB = await loadExecutionHistory(dir, 'proj-abort-during-persist');
    assert.equal(histB.jobs[0].status, 'completed');
    assert.equal(histB.jobs[0].deliverableId, 'deliv-b');
    const auditB = await readAuditEvents(dir, 'proj-abort-during-persist');
    assert.ok(auditB.events.some(e => e.eventType === 'execution.completed'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.2 A: snapshot save failure never commits deliverable, never touches active pointer, and fails execution cleanly', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');
    const activeProject = makeFixtureProject({ screenPath, projectId: 'proj-s42-snap-fail' });
    const snapshotFile = path.join(dir, 'proj-s42-snap-fail.json');
    await fs.writeFile(snapshotFile, JSON.stringify(activeProject), 'utf8');

    let pointerCalled = false;
    const warnings = [];
    const eventsOnUpdate = [];

    await assert.rejects(
      () =>
        executeOrchestratedRender({
          project: activeProject,
          workspaceDir: dir,
          binding: { edlVersion: 3, edlHash: 'abcdef0123456789' },
          renderRunner: async ({ deliverablesDir }) => ({
            id: 'deliv-snap-fail',
            name: 'fail.mp4',
            status: 'ready',
            outputPath: path.join(deliverablesDir, 'fail.mp4'),
            logPath: path.join(deliverablesDir, 'fail.log'),
            durationSeconds: 2,
            renderElapsedSeconds: 0.1,
            verification: []
          }),
          outputValidator: async () => ({
            schemaVersion: EXECUTION_SCHEMA_VERSION,
            validatedAt: new Date().toISOString(),
            status: 'pass',
            checks: [],
            warnings: [],
            findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
            metrics: { durationSeconds: 2 },
            visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
          }),
          persistDeliverable: decoratedDeliverable =>
            commitDeliverableSnapshot({
              targetProjectId: activeProject.id,
              decoratedDeliverable,
              jobId: 'job-snap-fail',
              getActiveProject: () => activeProject,
              saveSnapshot: async () => {
                throw new Error('Simulated snapshot EIO');
              },
              persistActivePointer: async () => {
                pointerCalled = true;
              },
              onWarning: (_diag, msg) => warnings.push(msg)
            }),
          onUpdate: job => eventsOnUpdate.push(job.status)
        }),
      err => err instanceof ExecutionError && err.code === 'DELIVERABLE_PERSIST_FAILED' && err.statusCode === 500
    );

    assert.equal(pointerCalled, false, 'active pointer must not run if snapshot commit failed');
    assert.equal(warnings.length, 0);
    assert.equal(activeProject.deliverables.length, 0, 'in-memory project must remain untouched on snapshot failure');
    assert.equal(JSON.parse(await fs.readFile(snapshotFile, 'utf8')).deliverables.length, 0);
    assert.equal(eventsOnUpdate.includes('completed'), false);
    assert.equal(eventsOnUpdate[eventsOnUpdate.length - 1], 'failed');

    const hist = await loadExecutionHistory(dir, activeProject.id);
    assert.equal(hist.jobs[0].status, 'failed');
    assert.equal(hist.jobs[0].deliverableId, null);
    assert.equal(hist.jobs[0].validation?.status, 'pass');
    const audit = await readAuditEvents(dir, activeProject.id);
    assert.equal(audit.events.some(e => e.eventType === 'execution.completed'), false);
    assert.ok(audit.events.some(e => e.eventType === 'execution.failed' && e.errorCode === 'DELIVERABLE_PERSIST_FAILED'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.2 B: active-pointer failure after snapshot commit still completes, retries boundedly, passes committed snapshot, and surfaces diagnostic warning', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');

    // Subcase B1: transient pointer failure recovered on attempt 2, receives COMMITTED snapshot (not stale pre-commit project)
    const projB1 = makeFixtureProject({ screenPath, projectId: 'proj-s42-ptr-transient' });
    let b1Attempts = 0;
    let b1PointerDeliverablesCount = 0;
    const b1Res = await commitDeliverableSnapshot({
      targetProjectId: projB1.id,
      decoratedDeliverable: { id: 'deliv-b1', executionJobId: 'job-b1', name: 'b1.mp4', status: 'ready' },
      jobId: 'job-b1',
      getActiveProject: () => projB1,
      saveSnapshot: async snap => {
        await fs.writeFile(path.join(dir, `${projB1.id}.json`), JSON.stringify(snap), 'utf8');
      },
      persistActivePointer: async snap => {
        b1Attempts += 1;
        b1PointerDeliverablesCount = snap.deliverables.length;
        if (b1Attempts === 1) throw new Error('Transient EBUSY on project.json');
      },
      pointerMaxAttempts: 2
    });
    assert.equal(b1Attempts, 2);
    assert.equal(b1PointerDeliverablesCount, 1, 'active pointer must be written with committed snapshot containing new deliverable');
    assert.equal(b1Res.committed, true);
    assert.equal(b1Res.activePointerUpdated, true);
    assert.equal(b1Res.warnings.length, 0);

    // Subcase B2: persistent pointer failure after snapshot commit does NOT fail execution
    const projB2 = makeFixtureProject({ screenPath, projectId: 'proj-s42-ptr-fail' });
    const snapshotB2 = path.join(dir, `${projB2.id}.json`);
    const diags = [];
    let b2Attempts = 0;
    const runRes = await executeOrchestratedRender({
      project: projB2,
      workspaceDir: dir,
      jobId: 'job-b2',
      binding: { edlVersion: 3, edlHash: 'abcdef0123456789' },
      renderRunner: async ({ deliverablesDir }) => ({
        id: 'deliv-b2',
        name: 'b2.mp4',
        status: 'ready',
        outputPath: path.join(deliverablesDir, 'b2.mp4'),
        logPath: path.join(deliverablesDir, 'b2.log'),
        durationSeconds: 2,
        renderElapsedSeconds: 0.1,
        verification: []
      }),
      outputValidator: async () => ({
        schemaVersion: EXECUTION_SCHEMA_VERSION,
        validatedAt: new Date().toISOString(),
        status: 'pass',
        checks: [],
        warnings: [],
        findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
        metrics: { durationSeconds: 2 },
        visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
      }),
      persistDeliverable: decoratedDeliverable =>
        commitDeliverableSnapshot({
          targetProjectId: projB2.id,
          decoratedDeliverable,
          jobId: 'job-b2',
          getActiveProject: () => projB2,
          saveSnapshot: async snap => {
            await fs.writeFile(snapshotB2, JSON.stringify(snap), 'utf8');
          },
          persistActivePointer: async () => {
            b2Attempts += 1;
            throw new Error('Persistent EACCES on project.json');
          },
          pointerMaxAttempts: 2,
          onWarning: diag => diags.push(diag)
        })
    });

    assert.equal(b2Attempts, 2, 'pointer retry must be bounded to pointerMaxAttempts');
    assert.equal(runRes.job.status, 'completed', 'durable snapshot commit must not be falsely marked failed');
    assert.equal(runRes.job.deliverableId, 'deliv-b2');
    assert.equal(projB2.deliverables.length, 1);
    assert.equal(projB2.deliverables[0].id, 'deliv-b2');

    const loadedSnap = JSON.parse(await fs.readFile(snapshotB2, 'utf8'));
    assert.equal(loadedSnap.deliverables.length, 1);
    assert.equal(loadedSnap.deliverables[0].id, 'deliv-b2');

    assert.equal(diags.length, 1);
    assert.equal(diags[0].code, 'ACTIVE_POINTER_UPDATE_FAILED');
    assert.equal(diags[0].projectId, projB2.id);
    assert.equal(diags[0].deliverableId, 'deliv-b2');
    assert.equal(diags[0].attempts, 2);
    assert.match(diags[0].error, /Persistent EACCES/);
    assert.ok(runRes.job.warnings.some(w => w.includes('active-project pointer update failed') && w.includes('Persistent EACCES')));

    const histB2 = await loadExecutionHistory(dir, projB2.id);
    assert.equal(histB2.jobs[0].status, 'completed');
    assert.equal(histB2.jobs[0].deliverableId, 'deliv-b2');
    assert.ok(histB2.jobs[0].warnings.some(w => w.includes('active-project pointer update failed')));

    const auditB2 = await readAuditEvents(dir, projB2.id);
    assert.equal(auditB2.chainValid, true);
    const completedEvents = auditB2.events.filter(e => e.eventType === 'execution.completed');
    assert.equal(completedEvents.length, 1);
    assert.match(completedEvents[0].reason, /active-project pointer update failed/);
    assert.equal(auditB2.events.some(e => e.eventType === 'execution.failed'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.2 C: rendered project no longer active (including mid-snapshot switch) saves only target snapshot without altering active project or pointer', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');
    const renderedProj = makeFixtureProject({ screenPath, projectId: 'proj-rendered' });
    const otherActive = makeFixtureProject({ screenPath, projectId: 'proj-other-active' });
    const renderedSnapFile = path.join(dir, 'proj-rendered.json');

    let currentActive = renderedProj;
    let pointerCalled = false;
    let releaseSave;
    let saveStarted;
    const saveStartedP = new Promise(resolve => { saveStarted = resolve; });
    const saveGate = new Promise(resolve => { releaseSave = resolve; });

    const commitP = commitDeliverableSnapshot({
      targetProjectId: renderedProj.id,
      decoratedDeliverable: { id: 'deliv-c1', executionJobId: 'job-c1', name: 'c1.mp4', status: 'ready' },
      jobId: 'job-c1',
      getActiveProject: () => currentActive,
      loadProjectById: async id => (id === renderedProj.id ? renderedProj : null),
      saveSnapshot: async snap => {
        saveStarted();
        await saveGate;
        await fs.writeFile(renderedSnapFile, JSON.stringify(snap), 'utf8');
      },
      persistActivePointer: async () => {
        pointerCalled = true;
      }
    });

    await saveStartedP;
    // Simulate user switching active project while snapshot save is in flight
    currentActive = otherActive;
    releaseSave();

    const res = await commitP;
    assert.equal(res.committed, true);
    assert.equal(res.activePointerUpdated, false);
    assert.equal(pointerCalled, false, 'active pointer must not be touched after active project switched away');
    assert.equal(otherActive.deliverables.length, 0, 'newly active project must not be mutated');
    const savedRendered = JSON.parse(await fs.readFile(renderedSnapFile, 'utf8'));
    assert.equal(savedRendered.deliverables.length, 1);
    assert.equal(savedRendered.deliverables[0].id, 'deliv-c1');

    // Also test when target project was already inactive before commit started
    let inactivePointerCalled = false;
    const res2 = await commitDeliverableSnapshot({
      targetProjectId: renderedProj.id,
      decoratedDeliverable: { id: 'deliv-c2', executionJobId: 'job-c2', name: 'c2.mp4', status: 'ready' },
      jobId: 'job-c2',
      getActiveProject: () => otherActive,
      loadProjectById: async id => (id === renderedProj.id ? savedRendered : null),
      saveSnapshot: async snap => {
        await fs.writeFile(renderedSnapFile, JSON.stringify(snap), 'utf8');
      },
      persistActivePointer: async () => {
        inactivePointerCalled = true;
      }
    });
    assert.equal(res2.committed, true);
    assert.equal(res2.activePointerUpdated, false);
    assert.equal(inactivePointerCalled, false);
    assert.equal(otherActive.deliverables.length, 0);
    const savedRendered2 = JSON.parse(await fs.readFile(renderedSnapFile, 'utf8'));
    assert.equal(savedRendered2.deliverables.length, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.2 D: replaying completion/commit deduplicates deliverables, execution records, and completion audit events', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');
    const project = makeFixtureProject({ screenPath, projectId: 'proj-s42-dedupe' });
    const snapshotFile = path.join(dir, `${project.id}.json`);
    let snapshotWrites = 0;

    const runOnce = () =>
      executeOrchestratedRender({
        project,
        workspaceDir: dir,
        jobId: 'job-replay-1',
        binding: { edlVersion: 3, edlHash: 'abcdef0123456789' },
        renderRunner: async ({ deliverablesDir }) => ({
          id: 'deliv-replay-1',
          name: 'replay.mp4',
          status: 'ready',
          outputPath: path.join(deliverablesDir, 'replay.mp4'),
          logPath: path.join(deliverablesDir, 'replay.log'),
          durationSeconds: 2,
          renderElapsedSeconds: 0.1,
          verification: []
        }),
        outputValidator: async () => ({
          schemaVersion: EXECUTION_SCHEMA_VERSION,
          validatedAt: new Date().toISOString(),
          status: 'pass',
          checks: [],
          warnings: [],
          findings: { blackRegions: [], frozenSections: [], audioSilences: [] },
          metrics: { durationSeconds: 2 },
          visualVerification: { verified: false, status: 'not_performed', note: 'Technical only' }
        }),
        persistDeliverable: decoratedDeliverable =>
          commitDeliverableSnapshot({
            targetProjectId: project.id,
            decoratedDeliverable,
            jobId: 'job-replay-1',
            getActiveProject: () => project,
            saveSnapshot: async snap => {
              snapshotWrites += 1;
              await fs.writeFile(snapshotFile, JSON.stringify(snap), 'utf8');
            },
            persistActivePointer: async () => {}
          })
      });

    await runOnce();
    await runOnce();

    assert.equal(snapshotWrites, 1, 'replaying an already-committed deliverable must not re-append or rewrite snapshot');
    assert.equal(project.deliverables.length, 1);
    const saved = JSON.parse(await fs.readFile(snapshotFile, 'utf8'));
    assert.equal(saved.deliverables.length, 1);

    const hist = await loadExecutionHistory(dir, project.id);
    assert.equal(hist.jobs.length, 1, 'execution history must stay deduplicated by jobId');
    assert.equal(hist.jobs[0].status, 'completed');

    const audit = await readAuditEvents(dir, project.id);
    assert.equal(audit.chainValid, true);
    const completedEvents = audit.events.filter(e => e.eventType === 'execution.completed');
    assert.equal(completedEvents.length, 1, 'execution.completed audit event must not duplicate on replay');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.3 D: real validation rejects missing, empty, and unreadable outputs and blocks deliverable commit', async () => {
  const dir = await createTempDir();
  try {
    const screenPath = path.join(dir, 'screen.mp4');
    await fs.writeFile(screenPath, 'dummy');
    const project = makeFixtureProject({ screenPath, projectId: 'proj-s43-bad-outputs' });
    const plan = buildExecutionPlan(project, {});

    const missingPath = path.join(dir, 'does-not-exist.mp4');
    const missingVal = await validateRenderedOutputQuality({ outputPath: missingPath, plan });
    assert.equal(missingVal.status, 'fail');
    assert.equal(missingVal.checks[0].id, 'file_exists');
    assert.equal(missingVal.checks[0].status, 'fail');

    const emptyPath = path.join(dir, 'empty.mp4');
    await fs.writeFile(emptyPath, '');
    const emptyVal = await validateRenderedOutputQuality({ outputPath: emptyPath, plan });
    assert.equal(emptyVal.status, 'fail');
    assert.equal(emptyVal.metrics.sizeBytes, 0);

    const corruptPath = path.join(dir, 'corrupt.mp4');
    await fs.writeFile(corruptPath, 'NOT_A_VALID_MP4_CONTAINER_BYTES_12345');
    const corruptVal = await validateRenderedOutputQuality({ outputPath: corruptPath, plan });
    assert.equal(corruptVal.status, 'fail');
    assert.ok(corruptVal.checks.some(c => c.id === 'ffprobe_readable' && c.status === 'fail'));

    // Full orchestrator path must block commit and leave deliverables empty
    let persistCalled = false;
    await assert.rejects(
      () =>
        executeOrchestratedRender({
          project,
          workspaceDir: dir,
          renderRunner: async () => ({
            id: 'deliv-corrupt',
            name: 'corrupt.mp4',
            status: 'ready',
            outputPath: corruptPath,
            logPath: path.join(dir, 'corrupt.log'),
            durationSeconds: 2,
            renderElapsedSeconds: 0.1
          }),
          persistDeliverable: async () => {
            persistCalled = true;
          }
        }),
      err => err instanceof ExecutionError && err.code === 'OUTPUT_VALIDATION_FAILED' && err.statusCode === 422
    );
    assert.equal(persistCalled, false);
    const hist = await loadExecutionHistory(dir, project.id);
    assert.equal(hist.jobs[0].status, 'failed');
    assert.equal(hist.jobs[0].deliverableId, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Stage 4.3 F: reconcileActiveProjectWithSnapshot recovers newer snapshot without resurrecting deleted deliverables', () => {
  const olderPointer = {
    id: 'p1',
    updatedAt: '2027-01-02T10:00:00.000Z',
    deliverables: []
  };
  const newerSnapshot = {
    id: 'p1',
    updatedAt: '2027-01-02T10:00:05.000Z',
    deliverables: [{ id: 'deliv-1', name: 'out.mp4', status: 'ready' }]
  };
  const recovered = reconcileActiveProjectWithSnapshot(olderPointer, newerSnapshot);
  assert.equal(recovered.reconciledFromSnapshot, true);
  assert.equal(recovered.shouldSaveSnapshot, false);
  assert.equal(recovered.project.deliverables.length, 1);
  assert.equal(recovered.project.deliverables[0].id, 'deliv-1');

  // If pointer is strictly newer (e.g. deliverable deleted later), pointer wins
  const newerPointerDeleted = {
    id: 'p1',
    updatedAt: '2027-01-02T10:01:00.000Z',
    deliverables: []
  };
  const keptPointer = reconcileActiveProjectWithSnapshot(newerPointerDeleted, newerSnapshot);
  assert.equal(keptPointer.reconciledFromSnapshot, false);
  assert.equal(keptPointer.shouldSaveSnapshot, true);
  assert.equal(keptPointer.project.deliverables.length, 0);

  // Same timestamp but snapshot has more deliverables -> recover snapshot
  const sameTsPointer = { id: 'p1', updatedAt: '2027-01-02T10:00:05.000Z', deliverables: [] };
  const sameTs = reconcileActiveProjectWithSnapshot(sameTsPointer, newerSnapshot);
  assert.equal(sameTs.reconciledFromSnapshot, true);
  assert.equal(sameTs.project.deliverables.length, 1);

  // Mismatched project id or missing snapshot -> keep active pointer
  const mismatch = reconcileActiveProjectWithSnapshot(olderPointer, { ...newerSnapshot, id: 'p2' });
  assert.equal(mismatch.reconciledFromSnapshot, false);
  assert.equal(mismatch.shouldSaveSnapshot, true);
  const missing = reconcileActiveProjectWithSnapshot(olderPointer, null);
  assert.equal(missing.reconciledFromSnapshot, false);
  assert.equal(missing.shouldSaveSnapshot, true);
});

test('Stage 4.3 F (restart simulation): server startup recovers committed deliverable when active pointer lags behind snapshot', async () => {
  const dir = await createTempDir();
  const wsDir = path.join(dir, 'workspace');
  const projectsDir = path.join(wsDir, 'projects');
  await fs.mkdir(projectsDir, { recursive: true });

  const projectId = 'proj-restart-lag';
  const stalePointer = {
    id: projectId,
    name: 'Restart Recovery Test',
    description: '',
    createdAt: '2027-01-02T10:00:00.000Z',
    updatedAt: '2027-01-02T10:00:00.000Z',
    media: [],
    deliverables: []
  };
  const committedSnapshot = {
    ...stalePointer,
    updatedAt: '2027-01-02T10:00:05.000Z',
    deliverables: [
      {
        id: 'deliv-restart-1',
        executionJobId: 'job-restart-1',
        name: 'restart-out.mp4',
        status: 'ready',
        createdAt: '2027-01-02T10:00:05.000Z',
        durationSeconds: 2,
        validationStatus: 'pass'
      }
    ]
  };
  const pointerFile = path.join(wsDir, 'project.json');
  const snapshotFile = path.join(projectsDir, `${projectId}.json`);
  await fs.writeFile(pointerFile, JSON.stringify(stalePointer, null, 2), 'utf8');
  await fs.writeFile(snapshotFile, JSON.stringify(committedSnapshot, null, 2), 'utf8');

  const testPort = 44291;
  const serverProc = spawn(process.execPath, [path.resolve('server/index.mjs')], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      PORT: String(testPort),
      FRAMEPILOT_TEST_MODE: '1',
      FRAMEPILOT_WORKSPACE_DIR: wsDir
    }
  });

  try {
    const deadline = Date.now() + 15000;
    let loaded = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${testPort}/api/project`);
        if (res.ok) {
          loaded = await res.json();
          break;
        }
      } catch {
        // retry until listening
      }
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(loaded, 'restarted server must become ready');
    assert.equal(loaded.id, projectId);
    assert.equal(loaded.deliverables.length, 1, 'committed deliverable must be recovered on restart');
    assert.equal(loaded.deliverables[0].id, 'deliv-restart-1');

    const snapshotAfter = JSON.parse(await fs.readFile(snapshotFile, 'utf8'));
    assert.equal(snapshotAfter.deliverables.length, 1, 'project snapshot must not be clobbered by lagging pointer');
    assert.equal(snapshotAfter.deliverables[0].id, 'deliv-restart-1');

    const pointerAfter = JSON.parse(await fs.readFile(pointerFile, 'utf8'));
    assert.equal(pointerAfter.deliverables.length, 1, 'lagging active pointer must be repaired on startup');
    assert.equal(pointerAfter.deliverables[0].id, 'deliv-restart-1');
  } finally {
    serverProc.kill();
    await new Promise(resolve => serverProc.once('close', resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
