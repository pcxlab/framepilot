import { spawn } from 'node:child_process';
import { resolveResourceLimits, runManagedProcess } from './process-utils.mjs';

const EXEC_LIMITS = resolveResourceLimits();
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  OUTPUT_FORMATS,
  buildRenderPlan,
  executeRenderJob,
  normalizeRenderOptions,
  resolvePresenterPipGeometry,
  validateOutputFormatForEdl,
  validateRenderReadiness
} from './render.mjs';
import { GRAPHIC_TYPES, validateGraphics } from './graphics.mjs';
import { resolveGraphicPixelCoords } from './graphics-author.mjs';
import { detectCaptionCollisions, validateCaptions } from './captions.mjs';
import { appendAuditEvent, readAuditEvents } from './audit.mjs';

export const EXECUTION_SCHEMA_VERSION = '1.0.0';
export const EXECUTION_STAGES = [
  'queued',
  'validating',
  'preparing',
  'rendering',
  'finalizing',
  'validating_output',
  'completed',
  'failed',
  'cancelled'
];
export const TERMINAL_EXECUTION_STAGES = new Set(['completed', 'failed', 'cancelled']);

export const SUPPORTED_TRANSITION_TYPES = new Set(['none', 'cut', 'crossfade']);
export const PIPELINE_STAGES = [
  'source_preparation',
  'audio_processing',
  'video_composition',
  'presenter_compositing',
  'motion_graphics',
  'captions_overlays',
  'av_sync',
  'encoding',
  'deliverable_generation',
  'output_validation'
];

const DEFAULT_VALIDATION_THRESHOLDS = {
  durationToleranceSeconds: 0.3,
  avSyncToleranceSeconds: 0.25,
  blackMinDurationSeconds: 0.5,
  blackPixelThreshold: 0.1,
  freezeNoiseThreshold: 0.003,
  freezeMinDurationSeconds: 2.0,
  silenceNoiseDb: -45,
  silenceMinDurationSeconds: 3.0
};

export class ExecutionError extends Error {
  constructor(message, statusCode = 400, code = 'EXECUTION_ERROR', details = null) {
    super(message);
    this.name = 'ExecutionError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}

function resolveExecutionsFile(workspaceDir, projectId) {
  return path.join(workspaceDir, projectId, 'executions.json');
}

/**
 * Loads persisted execution history for a project without modifying project.json.
 * Refuses to silently replace corrupt/malformed files with empty state.
 */
export async function loadExecutionHistory(workspaceDir, projectId) {
  const filePath = resolveExecutionsFile(workspaceDir, projectId);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      throw new ExecutionError(
        `Execution history file is corrupted JSON: ${parseErr.message}. Refusing to overwrite.`,
        500,
        'HISTORY_CORRUPT'
      );
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.jobs)) {
      throw new ExecutionError(
        'Execution history file has invalid structure (expected { jobs: [] }). Refusing to overwrite.',
        500,
        'HISTORY_CORRUPT'
      );
    }
    return {
      schemaVersion: parsed.schemaVersion || EXECUTION_SCHEMA_VERSION,
      projectId: parsed.projectId || projectId,
      jobs: parsed.jobs
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { schemaVersion: EXECUTION_SCHEMA_VERSION, projectId, jobs: [] };
    }
    if (err instanceof ExecutionError) throw err;
    throw new ExecutionError(`Failed to load execution history: ${err.message}`, 500, 'HISTORY_READ_FAILED');
  }
}

/**
 * Deterministically and idempotently reconciles persisted executions left in `queued`
 * or `running` states after an unclean shutdown/restart.
 * Never marks an execution completed and never modifies deliverables or EDL/sync data.
 */
export async function reconcileInterruptedExecutions(
  workspaceDir,
  projectId,
  { activeJobId = null, requestId = null, source = 'startup-recovery' } = {}
) {
  let history;
  try {
    history = await loadExecutionHistory(workspaceDir, projectId);
  } catch (err) {
    if (err?.code === 'HISTORY_CORRUPT') {
      await appendAuditEvent(workspaceDir, {
        eventType: 'recovery.state_corrupt',
        projectId,
        actor: { type: 'system', id: null },
        requestId,
        source,
        targetId: 'executions.json',
        outcome: 'failed',
        errorCode: 'HISTORY_CORRUPT',
        reason: err.message
      }).catch(() => {});
      return { reconciled: 0, interruptedIds: [], corrupt: true, diagnostic: err.message };
    }
    throw err;
  }

  if (history.jobs.length === 0) {
    return { reconciled: 0, interruptedIds: [], corrupt: false, diagnostic: null };
  }

  const interruptedIds = [];
  const now = new Date().toISOString();
  const nextJobs = history.jobs.map(job => {
    const stale = (job.status === 'queued' || job.status === 'running') && job.id !== activeJobId;
    if (!stale) return job;
    interruptedIds.push(job.id);
    return {
      ...job,
      previousStatusBeforeRecovery: job.status,
      status: 'interrupted',
      stage: 'interrupted',
      phase: 'interrupted',
      deliverableId: null,
      error: 'Execution interrupted by server restart or unclean shutdown; manual rerun required.',
      errors: ['Execution interrupted by server restart or unclean shutdown; manual rerun required.'],
      interruptedAt: now,
      updatedAt: now,
      finishedAt: now
    };
  });

  if (interruptedIds.length === 0) {
    return { reconciled: 0, interruptedIds: [], corrupt: false, diagnostic: null };
  }

  await saveExecutionHistory(workspaceDir, projectId, { ...history, jobs: nextJobs });

  for (const jobId of interruptedIds) {
    const job = nextJobs.find(j => j.id === jobId);
    await appendAuditEvent(workspaceDir, {
      eventType: 'recovery.execution_interrupted',
      projectId,
      actor: { type: 'system', id: null },
      requestId,
      source,
      targetId: jobId,
      edlVersion: job?.edlVersion ?? null,
      edlHash: job?.edlHash ?? null,
      previousState: job?.previousStatusBeforeRecovery ?? 'running',
      newState: 'interrupted',
      outcome: 'interrupted',
      reason: 'Reconciled stale in-progress execution after restart; deliverable not registered.'
    }).catch(() => {});
  }

  return {
    reconciled: interruptedIds.length,
    interruptedIds,
    corrupt: false,
    diagnostic: `Marked ${interruptedIds.length} interrupted execution(s) after restart.`
  };
}

/**
 * Atomically persists an execution history document for a project.
 */
export async function saveExecutionHistory(workspaceDir, projectId, history) {
  const dir = path.join(workspaceDir, projectId);
  await fs.mkdir(dir, { recursive: true });
  const filePath = resolveExecutionsFile(workspaceDir, projectId);
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  const payload = {
    schemaVersion: EXECUTION_SCHEMA_VERSION,
    projectId,
    updatedAt: new Date().toISOString(),
    jobs: Array.isArray(history?.jobs) ? history.jobs : []
  };
  await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
  return payload;
}

/**
 * Upserts a single execution job record in the project's execution history (newest first).
 */
export async function upsertExecutionRecord(workspaceDir, projectId, jobRecord, maxEntries = 100) {
  const history = await loadExecutionHistory(workspaceDir, projectId);
  const idx = history.jobs.findIndex(j => j.id === jobRecord.id);
  const nextJobs =
    idx >= 0
      ? history.jobs.map((j, i) => (i === idx ? structuredClone(jobRecord) : j))
      : [structuredClone(jobRecord), ...history.jobs];
  if (nextJobs.length > maxEntries) {
    nextJobs.length = maxEntries;
  }
  await saveExecutionHistory(workspaceDir, projectId, { ...history, jobs: nextJobs });
  return jobRecord;
}

/**
 * Checks whether an EDL contains operations that the execution pipeline does not yet support.
 */
export function findUnsupportedOperations(edl) {
  const unsupported = [];
  if (!edl) return unsupported;

  const segments = Array.isArray(edl.segments) ? edl.segments : [];
  for (const seg of segments) {
    const transType = seg.transitionIn?.type ?? 'none';
    if (!SUPPORTED_TRANSITION_TYPES.has(transType)) {
      unsupported.push({
        code: 'UNSUPPORTED_TRANSITION',
        target: seg.id,
        detail: `Transition type "${transType}" on segment "${seg.id}" is not supported by the FFmpeg renderer.`
      });
    }
  }

  if (Array.isArray(edl.graphics)) {
    for (const g of edl.graphics) {
      if (!GRAPHIC_TYPES.includes(g?.type)) {
        unsupported.push({
          code: 'UNSUPPORTED_GRAPHIC_TYPE',
          target: g?.id ?? 'unknown',
          detail: `Graphic type "${g?.type}" is not supported. Supported types: ${GRAPHIC_TYPES.join(', ')}.`
        });
      }
    }
  }

  if (edl.captions !== undefined) {
    const capCheck = validateCaptions(edl.captions, edl.totalDurationSeconds);
    if (!capCheck.valid) {
      unsupported.push({
        code: 'INVALID_CAPTIONS',
        target: 'captions',
        detail: `Invalid EDL captions: ${capCheck.errors.join('; ')}`
      });
    }
  }

  return unsupported;
}

function resolvePipPixelRect(placement, outW, outH) {
  return resolvePresenterPipGeometry(placement, outW, outH);
}

function rectsOverlap(a, b) {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/**
 * Pure deterministic execution planner. Converts an approved EDL into a structured,
 * reviewable execution specification without modifying the EDL or sync state.
 */
export function buildExecutionPlan(project, rawOptions = {}) {
  const edl = project?.edl;
  if (!edl) {
    throw new ExecutionError('No EDL exists for this project. Generate and approve an EDL first.', 400, 'NO_EDL');
  }
  const options = normalizeRenderOptions(rawOptions);
  const spec = OUTPUT_FORMATS[options.outputFormat];
  const isAudioOnly = spec.kind === 'audio';
  const mediaById = new Map((project.media ?? []).map(m => [m.id, m]));
  const syncResults = project.sync?.results ?? {};
  const orderedSegments = [...(edl.segments ?? [])].sort((a, b) => a.timelineIn - b.timelineIn);

  const outW = edl.output?.width || 1920;
  const outH = edl.output?.height || 1080;
  const fps = edl.output?.frameRate || 30;
  const audioRate = edl.output?.audioSampleRate || 48000;
  const audioCh = edl.output?.audioChannels || 1;
  const audioLayout = edl.output?.audioChannelLayout || (audioCh === 1 ? 'mono' : 'stereo');

  const unsupportedOperations = findUnsupportedOperations(edl);
  const missingMedia = [];
  const referencedMediaIds = new Set();
  const referencedStreamIds = new Set();

  const noteMedia = (mediaId, label) => {
    if (!mediaId) return;
    referencedMediaIds.add(mediaId);
    const m = mediaById.get(mediaId);
    if (!m || !m.path) {
      missingMedia.push({ mediaId, label });
    }
  };

  for (const seg of orderedSegments) {
    if (seg.video) {
      noteMedia(seg.video.mediaId, `video (${seg.id})`);
      if (seg.video.streamId) referencedStreamIds.add(seg.video.streamId);
    }
    if (seg.presenter?.visible) {
      noteMedia(seg.presenter.mediaId, `presenter (${seg.id})`);
      if (seg.presenter.streamId) referencedStreamIds.add(seg.presenter.streamId);
    }
    if (seg.audio && !seg.audio.muted && seg.audio.mediaId) {
      noteMedia(seg.audio.mediaId, `audio (${seg.id})`);
      if (seg.audio.streamId) referencedStreamIds.add(seg.audio.streamId);
    }
  }

  let compositionMode = 'continuous-base';
  let hasAudio = orderedSegments.some(s => s.audio && !s.audio.muted && s.audio.mediaId);
  if (missingMedia.length === 0 && orderedSegments.length > 0 && unsupportedOperations.length === 0) {
    try {
      const renderPlan = buildRenderPlan(project, options, {});
      compositionMode = renderPlan.compositionMode;
      hasAudio = renderPlan.hasAudio;
    } catch {
      // Surface validation errors cleanly through validateExecutionRequest rather than throwing here
    }
  }

  const graphics = Array.isArray(edl.graphics) ? edl.graphics : [];
  const hasGraphics = graphics.length > 0;
  const pipSegments = orderedSegments.filter(s => s.presenter?.visible);
  const hasPresenterPip = pipSegments.length > 0;

  const qualityChecks = [];

  // Detect spatial overlaps between graphics overlays and visible Presenter PiP rects
  for (const g of graphics) {
    let gCoords;
    try {
      gCoords = resolveGraphicPixelCoords(g, outW, outH);
    } catch {
      continue;
    }
    const gRect = { x: gCoords.x, y: gCoords.y, width: g.width, height: g.height };
    for (const seg of pipSegments) {
      const overlapsTime = g.timelineIn < seg.timelineOut && g.timelineOut > seg.timelineIn;
      if (!overlapsTime) continue;
      const pRect = resolvePipPixelRect(seg.presenter.placement, outW, outH);
      if (rectsOverlap(gRect, pRect)) {
        qualityChecks.push({
          code: 'GRAPHIC_PIP_OVERLAP',
          severity: 'warn',
          target: g.id,
          message: `Graphic "${g.id}" (${g.timelineIn}–${g.timelineOut}s) overlaps Presenter PiP in segment "${seg.id}" (${seg.timelineIn}–${seg.timelineOut}s).`
        });
      }
    }
  }

  if (hasPresenterPip) {
    const firstRadius = pipSegments[0].presenter.placement?.borderRadiusPx ?? 12;
    qualityChecks.push({
      code: 'PIP_SHAPE_NOTE',
      severity: 'info',
      target: 'presenter-pip',
      message: `Presenter PiP renders as a rounded rectangle (borderRadiusPx: ${firstRadius}), not a circular mask.`
    });
  }

  // Flag cross-fade dips on continuous PiP in multi-segment mode
  if (compositionMode === 'multi-segment' && hasPresenterPip) {
    const crossfadePipSeg = pipSegments.find(
      s => s.transitionIn?.type === 'crossfade' && s.transitionIn.durationSeconds > 0
    );
    if (crossfadePipSeg) {
      qualityChecks.push({
        code: 'PIP_CROSSFADE_BOUNDARY',
        severity: 'info',
        target: crossfadePipSeg.id,
        message: `Segment "${crossfadePipSeg.id}" applies a ${crossfadePipSeg.transitionIn.durationSeconds}s crossfade on Presenter PiP; inspect the boundary for brief opacity dips.`
      });
    }
  }

  // Check sync provenance for actually used streams
  const syncOffsets = [];
  for (const streamId of referencedStreamIds) {
    const res = syncResults[streamId];
    if (!res) continue;
    syncOffsets.push({
      streamId,
      mediaId: res.mediaId,
      mediaName: res.mediaName,
      streamIndex: res.streamIndex,
      offsetSeconds: res.offsetSeconds ?? null,
      status: res.status,
      verificationState: res.verificationState ?? (res.manual ? 'manual_unverified' : 'unaligned'),
      manual: Boolean(res.manual),
      confidence: res.confidence ?? 0
    });
    if (res.verificationState === 'manual_unverified' || res.verificationState === 'needs_review' || res.verificationState === 'unaligned') {
      qualityChecks.push({
        code: 'SYNC_UNCERTAINTY_USED_STREAM',
        severity: 'warn',
        target: streamId,
        message: `Used stream "${res.mediaName}" (#${res.streamIndex}) has sync state "${res.verificationState}" (offset ${res.offsetSeconds ?? 'null'}s).`
      });
    }
  }

  if (options.normalizeAudio && hasAudio) {
    qualityChecks.push({
      code: 'LOUDNORM_SINGLE_PASS',
      severity: 'info',
      target: 'audio',
      message: `Single-pass loudnorm targets ${options.targetLufs} LUFS / ${options.targetTruePeak} dBTP; dynamic speech may land ~1–2 dB away from target.`
    });
  }

  // Detect caption collisions against presenter PiP, graphics, and frame bounds
  if (Array.isArray(edl.captions) && edl.captions.length > 0) {
    const capCollisions = detectCaptionCollisions(edl.captions, edl, edl.overrides?.captionStyle);
    for (const col of capCollisions) {
      qualityChecks.push({
        code: `CAPTION_${col.type.toUpperCase()}`,
        severity: col.type === 'frame_overflow' ? 'error' : 'warn',
        target: col.captionId,
        message: col.message
      });
    }
  }

  const transitions = orderedSegments
    .filter(s => s.transitionIn && s.transitionIn.type && s.transitionIn.type !== 'none' && s.transitionIn.type !== 'cut')
    .map(s => ({
      segmentId: s.id,
      atSeconds: s.timelineIn,
      type: s.transitionIn.type,
      durationSeconds: s.transitionIn.durationSeconds ?? 0
    }));

  const mediaList = [...referencedMediaIds].map(id => {
    const m = mediaById.get(id);
    return {
      id,
      name: m?.name ?? 'Unknown',
      path: m?.path ?? null,
      durationSeconds: m?.durationSeconds ?? null,
      sizeBytes: m?.sizeBytes ?? null
    };
  });

  const plannedGraphics = graphics.map(g => {
    let coords = null;
    try {
      coords = resolveGraphicPixelCoords(g, outW, outH);
    } catch {
      coords = null;
    }
    return {
      id: g.id,
      type: g.type,
      timelineIn: g.timelineIn,
      timelineOut: g.timelineOut,
      width: g.width,
      height: g.height,
      position: g.position,
      coords
    };
  });

  return {
    schemaVersion: EXECUTION_SCHEMA_VERSION,
    projectId: project.id,
    projectName: project.name,
    edlVersion: edl.version,
    edlHash: edl.edlHash,
    compositionMode,
    generatedAt: new Date().toISOString(),
    totalDurationSeconds: edl.totalDurationSeconds,
    hasAudio,
    hasVideo: !isAudioOnly,
    hasGraphics: !isAudioOnly && hasGraphics,
    hasPresenterPip: !isAudioOnly && hasPresenterPip,
    outputFormat: spec.id,
    mimeType: spec.mimeType,
    output: {
      width: isAudioOnly ? null : outW,
      height: isAudioOnly ? null : outH,
      aspectRatio: isAudioOnly ? null : (edl.output?.aspectRatio ?? `${outW}:${outH}`),
      frameRate: isAudioOnly ? null : fps,
      container: spec.id,
      mimeType: spec.mimeType,
      videoCodec: isAudioOnly ? null : (edl.output?.videoCodec ?? 'libx264'),
      audioCodec: isAudioOnly
        ? (spec.id === 'wav' ? (options.audioBitDepth === 24 ? 'pcm_s24le' : 'pcm_s16le') : 'aac')
        : (edl.output?.audioCodec ?? 'aac'),
      audioSampleRate: audioRate,
      audioChannels: audioCh,
      audioChannelLayout: audioLayout,
      audioBitDepth: isAudioOnly && spec.id === 'wav' ? options.audioBitDepth : null,
      audioBitrate: isAudioOnly && spec.id === 'm4a' ? options.audioBitrate : null,
      pixelFormat: isAudioOnly ? null : 'yuv420p',
      colorSpace: isAudioOnly ? null : 'bt709',
      colorRange: isAudioOnly ? null : 'tv'
    },
    audioProcessing: {
      normalizeAudio: options.normalizeAudio,
      targetLufs: options.targetLufs,
      targetTruePeak: options.targetTruePeak,
      targetLra: options.targetLra,
      audioBitrate: options.audioBitrate
    },
    sources: {
      media: mediaList,
      screen: edl.sources?.screen ?? null,
      presenterPrimary: edl.sources?.presenterPrimary ?? null,
      presenterSecondary: edl.sources?.presenterSecondary ?? [],
      audioPrimary: edl.sources?.audioPrimary ?? null,
      audioSecondary: edl.sources?.audioSecondary ?? []
    },
    segments: orderedSegments.map(s => ({
      id: s.id,
      index: s.index,
      timelineIn: s.timelineIn,
      timelineOut: s.timelineOut,
      durationSeconds: roundSec(s.timelineOut - s.timelineIn),
      layout: s.layout,
      hasVideo: Boolean(s.video),
      hasPresenterPip: Boolean(s.presenter?.visible),
      hasAudio: Boolean(s.audio && !s.audio.muted && s.audio.mediaId),
      transitionIn: s.transitionIn ?? { type: 'none', durationSeconds: 0 }
    })),
    syncOffsets,
    transitions,
    graphics: plannedGraphics,
    captions: Array.isArray(edl.captions) ? edl.captions : [],
    stages: PIPELINE_STAGES,
    unsupportedOperations,
    missingMedia,
    qualityChecks
  };
}

/**
 * Validates that a project's approved EDL is safe to execute and matches any requested
 * version/hash binding. Never mutates the EDL or sync state.
 */
export async function validateExecutionRequest(project, binding = {}, rawOptions = {}) {
  const { edl, mediaById } = await validateRenderReadiness(project);
  validateOutputFormatForEdl(edl, rawOptions);

  if (binding.edlVersion !== undefined && binding.edlVersion !== null && Number(binding.edlVersion) !== edl.version) {
    throw new ExecutionError(
      `Requested EDL v${binding.edlVersion} does not match current project EDL v${edl.version}.`,
      409,
      'EDL_VERSION_MISMATCH'
    );
  }
  if (
    binding.edlHash !== undefined &&
    binding.edlHash !== null &&
    String(binding.edlHash).trim() !== '' &&
    String(binding.edlHash).trim() !== edl.edlHash
  ) {
    throw new ExecutionError(
      `Requested EDL hash #${binding.edlHash} does not match current approved EDL #${edl.edlHash}.`,
      409,
      'EDL_HASH_MISMATCH'
    );
  }

  const unsupported = findUnsupportedOperations(edl);
  if (unsupported.length > 0) {
    throw new ExecutionError(
      `Execution blocked due to unsupported operation(s): ${unsupported.map(u => u.detail).join(' ')}`,
      400,
      'UNSUPPORTED_OPERATION',
      { unsupportedOperations: unsupported }
    );
  }

  if (edl.graphics !== undefined) {
    const gfxCheck = validateGraphics(edl.graphics, edl.totalDurationSeconds);
    if (!gfxCheck.valid) {
      throw new ExecutionError(`Invalid EDL graphics: ${gfxCheck.errors.join('; ')}`, 400, 'INVALID_GRAPHICS');
    }
  }

  return { edl, mediaById };
}

function parseFrameRate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  if (raw.includes('/')) {
    const [num, den] = raw.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return num / den;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function runCommand(bin, args, { signal = null, timeoutMs = EXEC_LIMITS.ffmpegValidationTimeoutMs } = {}) {
  try {
    const res = await runManagedProcess(bin, args, {
      signal,
      timeoutMs,
      maxStdoutBytes: EXEC_LIMITS.maxStdoutCaptureBytes,
      maxStderrBytes: EXEC_LIMITS.maxStderrCaptureBytes
    });
    return { code: res.code, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    if (err?.code === 'ABORTED') {
      throw new ExecutionError('Validation cancelled.', 499, 'ABORTED');
    }
    if (err?.code === 'TIMEOUT') {
      throw new ExecutionError(`Tool "${bin}" timed out after ${Math.round(timeoutMs / 1000)}s.`, 504, 'TOOL_TIMEOUT');
    }
    throw new ExecutionError(`Failed to run ${bin}: ${err.message}`, 500, 'TOOL_SPAWN_ERROR');
  }
}

function parseBlackDetect(stderr) {
  const regions = [];
  const re = /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    regions.push({
      startSeconds: roundSec(Number(m[1])),
      endSeconds: roundSec(Number(m[2])),
      durationSeconds: roundSec(Number(m[3]))
    });
  }
  return regions;
}

function parseFreezeDetect(stderr, totalDurationSeconds = null) {
  const sections = [];
  let pendingStart = null;
  const lines = stderr.split(/\r?\n/);
  for (const line of lines) {
    const startMatch = line.match(/freeze_start:\s*([\d.]+)/);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/freeze_end:\s*([\d.]+)/);
    const durMatch = line.match(/freeze_duration:\s*([\d.]+)/);
    if (endMatch && pendingStart !== null) {
      const end = Number(endMatch[1]);
      const dur = durMatch ? Number(durMatch[1]) : end - pendingStart;
      sections.push({
        startSeconds: roundSec(pendingStart),
        endSeconds: roundSec(end),
        durationSeconds: roundSec(Math.max(0, dur))
      });
      pendingStart = null;
    }
  }
  if (pendingStart !== null && Number.isFinite(totalDurationSeconds) && totalDurationSeconds > pendingStart) {
    sections.push({
      startSeconds: roundSec(pendingStart),
      endSeconds: roundSec(totalDurationSeconds),
      durationSeconds: roundSec(totalDurationSeconds - pendingStart)
    });
  }
  return sections;
}

function parseSilenceDetect(stderr, totalDurationSeconds = null) {
  const silences = [];
  let pendingStart = null;
  const lines = stderr.split(/\r?\n/);
  for (const line of lines) {
    const startMatch = line.match(/silence_start:\s*([\d.]+)/);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([\d.]+)(?:\s*\|\s*silence_duration:\s*([\d.]+))?/);
    if (endMatch && pendingStart !== null) {
      const end = Number(endMatch[1]);
      const dur = endMatch[2] ? Number(endMatch[2]) : end - pendingStart;
      silences.push({
        startSeconds: roundSec(pendingStart),
        endSeconds: roundSec(end),
        durationSeconds: roundSec(Math.max(0, dur))
      });
      pendingStart = null;
    }
  }
  if (pendingStart !== null && Number.isFinite(totalDurationSeconds) && totalDurationSeconds > pendingStart) {
    silences.push({
      startSeconds: roundSec(pendingStart),
      endSeconds: roundSec(totalDurationSeconds),
      durationSeconds: roundSec(totalDurationSeconds - pendingStart)
    });
  }
  return silences;
}

/**
 * Independent post-render technical validator.
 * Checks container, codecs, resolution, fps, duration, A/V sync delta, black regions,
 * frozen sections, and unexpected long audio silences.
 * Never claims visual inspection was performed.
 */
export async function validateRenderedOutputQuality({
  outputPath,
  plan,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe',
  signal = null,
  thresholds = {}
}) {
  const cfg = { ...DEFAULT_VALIDATION_THRESHOLDS, ...thresholds };
  const checks = [];
  const warnings = [];
  const findings = {
    blackRegions: [],
    frozenSections: [],
    audioSilences: []
  };

  let sizeBytes = 0;
  try {
    const stat = await fs.stat(outputPath);
    if (!stat.isFile() || stat.size <= 0) {
      checks.push({
        id: 'file_exists',
        label: 'Output file exists and is non-empty',
        status: 'fail',
        detail: `Output file is empty or not a regular file: ${outputPath}`
      });
      return finalizeValidation({ checks, warnings, findings, metrics: { sizeBytes: 0 } });
    }
    sizeBytes = stat.size;
  } catch (err) {
    checks.push({
      id: 'file_exists',
      label: 'Output file exists and is non-empty',
      status: 'fail',
      detail: `Output file missing: ${err.message}`
    });
    return finalizeValidation({ checks, warnings, findings, metrics: { sizeBytes: 0 } });
  }

  checks.push({
    id: 'file_exists',
    label: 'Output file exists and is non-empty',
    status: 'pass',
    detail: `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
  });

  const probeRes = await runCommand(
    ffprobeBin,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', outputPath],
    { signal }
  );
  if (probeRes.code !== 0) {
    checks.push({
      id: 'ffprobe_readable',
      label: 'Container readable via FFprobe',
      status: 'fail',
      detail: probeRes.stderr.trim() || `ffprobe exited with code ${probeRes.code}`
    });
    return finalizeValidation({ checks, warnings, findings, metrics: { sizeBytes } });
  }

  let probe;
  try {
    probe = JSON.parse(probeRes.stdout);
  } catch (err) {
    checks.push({
      id: 'ffprobe_readable',
      label: 'Container readable via FFprobe',
      status: 'fail',
      detail: `Invalid FFprobe JSON: ${err.message}`
    });
    return finalizeValidation({ checks, warnings, findings, metrics: { sizeBytes } });
  }

  const vStream = (probe.streams ?? []).find(s => s.codec_type === 'video');
  const aStream = (probe.streams ?? []).find(s => s.codec_type === 'audio');
  const durationSeconds = Number(probe.format?.duration ?? 0);
  const videoDurationSeconds = vStream?.duration != null ? Number(vStream.duration) : durationSeconds;
  const audioDurationSeconds = aStream?.duration != null ? Number(aStream.duration) : null;
  const avDurationDeltaSeconds =
    audioDurationSeconds != null && Number.isFinite(videoDurationSeconds)
      ? roundSec(Math.abs(videoDurationSeconds - audioDurationSeconds))
      : null;
  const measuredFps = parseFrameRate(vStream?.r_frame_rate);
  const expectedOut = plan?.output ?? {};

  // Video stream check (or strict no-video check for audio-only deliverables)
  if (plan?.hasVideo === false) {
    checks.push({
      id: 'no_video_stream',
      label: 'No video stream in audio-only export',
      status: !vStream ? 'pass' : 'fail',
      detail: !vStream
        ? 'Confirmed 0 video streams.'
        : `Unexpected video stream present (${vStream.codec_name}).`
    });
  } else if (!vStream) {
    checks.push({
      id: 'video_stream',
      label: 'Video stream codec, resolution & pixel format',
      status: 'fail',
      detail: 'No video stream found in rendered output.'
    });
  } else {
    const codecOk = !expectedOut.videoCodec || vStream.codec_name === 'h264' || vStream.codec_name === expectedOut.videoCodec;
    const sizeOk =
      (!expectedOut.width || vStream.width === expectedOut.width) &&
      (!expectedOut.height || vStream.height === expectedOut.height);
    const pixOk = vStream.pix_fmt === 'yuv420p';
    const status = codecOk && sizeOk && pixOk ? 'pass' : codecOk && sizeOk ? 'warn' : 'fail';
    if (status === 'warn') warnings.push(`Pixel format is ${vStream.pix_fmt} (expected yuv420p).`);
    checks.push({
      id: 'video_stream',
      label: 'Video stream codec, resolution & pixel format',
      status,
      detail: `${vStream.codec_name} ${vStream.width}×${vStream.height} ${vStream.pix_fmt} (${vStream.color_range ?? 'auto'}, ${vStream.r_frame_rate ?? '?'})`
    });
  }

  // Frame rate check (video only)
  if (plan?.hasVideo !== false && expectedOut.frameRate && measuredFps !== null) {
    const fpsDelta = Math.abs(measuredFps - expectedOut.frameRate);
    const fpsStatus = fpsDelta <= 0.1 ? 'pass' : 'warn';
    if (fpsStatus === 'warn') warnings.push(`Output frame rate ${measuredFps.toFixed(2)} differs from planned ${expectedOut.frameRate}.`);
    checks.push({
      id: 'frame_rate',
      label: 'Frame rate consistency',
      status: fpsStatus,
      detail: `actual ${measuredFps.toFixed(2)} fps vs planned ${expectedOut.frameRate} fps`
    });
  }

  // Timeline duration check
  const plannedDur = Number(plan?.totalDurationSeconds ?? 0);
  if (plannedDur > 0) {
    const durDelta = Math.abs(durationSeconds - plannedDur);
    const durStatus = durDelta <= cfg.durationToleranceSeconds ? 'pass' : durDelta <= 1.0 ? 'warn' : 'fail';
    if (durStatus === 'warn') warnings.push(`Duration delta is ${durDelta.toFixed(3)}s (tolerance ${cfg.durationToleranceSeconds}s).`);
    checks.push({
      id: 'timeline_duration',
      label: 'Timeline duration match',
      status: durStatus,
      detail: `actual ${durationSeconds.toFixed(3)}s vs planned ${plannedDur.toFixed(3)}s (delta ${durDelta.toFixed(3)}s)`
    });
  }

  // Audio stream & A/V consistency check
  if (plan?.hasAudio) {
    if (!aStream) {
      checks.push({
        id: 'audio_stream',
        label: 'Audio stream present & format valid',
        status: 'fail',
        detail: 'Expected audio stream is missing from rendered output.'
      });
    } else {
      const expectedCodec = expectedOut.audioCodec || 'aac';
      const codecOk = aStream.codec_name === expectedCodec;
      const rateOk = !expectedOut.audioSampleRate || Number(aStream.sample_rate) === expectedOut.audioSampleRate;
      const chOk = !expectedOut.audioChannels || Number(aStream.channels) === expectedOut.audioChannels;
      const status = codecOk && rateOk && chOk ? 'pass' : 'fail';
      checks.push({
        id: 'audio_stream',
        label: 'Audio stream present & format valid',
        status,
        detail: `${aStream.codec_name} ${aStream.sample_rate} Hz ${aStream.channels} ch (${aStream.channel_layout ?? '?'})`
      });
    }

    if (plan?.hasVideo !== false && avDurationDeltaSeconds !== null) {
      const avStatus =
        avDurationDeltaSeconds <= cfg.avSyncToleranceSeconds
          ? 'pass'
          : avDurationDeltaSeconds <= 1.0
            ? 'warn'
            : 'fail';
      if (avStatus === 'warn') warnings.push(`A/V duration mismatch is ${avDurationDeltaSeconds.toFixed(3)}s.`);
      checks.push({
        id: 'av_duration_sync',
        label: 'A/V stream duration consistency',
        status: avStatus,
        detail: `video ${videoDurationSeconds.toFixed(3)}s vs audio ${audioDurationSeconds.toFixed(3)}s (delta ${avDurationDeltaSeconds.toFixed(3)}s)`
      });
    }
  }

  // Audio-only silence scan (skip video-only blackdetect/freezedetect)
  if (!vStream && aStream && plan?.hasAudio) {
    const scanRes = await runCommand(
      ffmpegBin,
      ['-hide_banner', '-nostats', '-i', outputPath, '-af', `silencedetect=noise=${cfg.silenceNoiseDb}dB:d=${cfg.silenceMinDurationSeconds}`, '-f', 'null', '-'],
      { signal }
    );
    if (scanRes.code === 0) {
      findings.audioSilences = parseSilenceDetect(scanRes.stderr, durationSeconds);
      const silStatus = findings.audioSilences.length === 0 ? 'pass' : 'warn';
      if (findings.audioSilences.length > 0) {
        warnings.push(`Detected ${findings.audioSilences.length} extended audio silence interval(s) (>= ${cfg.silenceMinDurationSeconds}s).`);
      }
      checks.push({
        id: 'audio_discontinuities',
        label: 'Audio continuity / silence scan',
        status: silStatus,
        detail:
          findings.audioSilences.length === 0
            ? 'No extended silence gaps detected.'
            : `${findings.audioSilences.length} silence interval(s) detected.`
      });
    }
  } else if (vStream) {
    const scanArgs = [
      '-hide_banner',
      '-nostats',
      '-i', outputPath,
      '-vf', `blackdetect=d=${cfg.blackMinDurationSeconds}:pix_th=${cfg.blackPixelThreshold},freezedetect=n=${cfg.freezeNoiseThreshold}:d=${cfg.freezeMinDurationSeconds}`
    ];
    if (aStream && plan?.hasAudio) {
      scanArgs.push('-af', `silencedetect=noise=${cfg.silenceNoiseDb}dB:d=${cfg.silenceMinDurationSeconds}`);
    } else {
      scanArgs.push('-an');
    }
    scanArgs.push('-f', 'null', '-');

    const scanRes = await runCommand(ffmpegBin, scanArgs, { signal });
    if (scanRes.code === 0) {
      findings.blackRegions = parseBlackDetect(scanRes.stderr);
      findings.frozenSections = parseFreezeDetect(scanRes.stderr, durationSeconds);
      findings.audioSilences = aStream && plan?.hasAudio ? parseSilenceDetect(scanRes.stderr, durationSeconds) : [];

      const blackStatus = findings.blackRegions.length === 0 ? 'pass' : 'warn';
      if (findings.blackRegions.length > 0) {
        warnings.push(`Detected ${findings.blackRegions.length} black region(s) (>= ${cfg.blackMinDurationSeconds}s).`);
      }
      checks.push({
        id: 'black_regions',
        label: 'Black region scan',
        status: blackStatus,
        detail:
          findings.blackRegions.length === 0
            ? 'No black regions detected.'
            : `${findings.blackRegions.length} region(s) detected: ${findings.blackRegions.slice(0, 3).map(r => `${r.startSeconds}–${r.endSeconds}s`).join(', ')}`
      });

      const freezeStatus = findings.frozenSections.length === 0 ? 'pass' : 'warn';
      if (findings.frozenSections.length > 0) {
        warnings.push(`Detected ${findings.frozenSections.length} frozen section(s) (>= ${cfg.freezeMinDurationSeconds}s).`);
      }
      checks.push({
        id: 'frozen_sections',
        label: 'Frozen video scan',
        status: freezeStatus,
        detail:
          findings.frozenSections.length === 0
            ? 'No prolonged frozen sections detected.'
            : `${findings.frozenSections.length} section(s) detected: ${findings.frozenSections.slice(0, 3).map(r => `${r.startSeconds}–${r.endSeconds}s`).join(', ')}`
      });

      if (aStream && plan?.hasAudio) {
        const silStatus = findings.audioSilences.length === 0 ? 'pass' : 'warn';
        if (findings.audioSilences.length > 0) {
          warnings.push(`Detected ${findings.audioSilences.length} extended audio silence/discontinuity interval(s) (>= ${cfg.silenceMinDurationSeconds}s).`);
        }
        checks.push({
          id: 'audio_discontinuities',
          label: 'Audio continuity / silence scan',
          status: silStatus,
          detail:
            findings.audioSilences.length === 0
              ? 'No extended silence gaps detected.'
              : `${findings.audioSilences.length} silence interval(s) detected: ${findings.audioSilences.slice(0, 3).map(r => `${r.startSeconds}–${r.endSeconds}s`).join(', ')}`
        });
      }
    } else {
      warnings.push('Defect scan (black/freeze/silence) could not complete.');
      checks.push({
        id: 'defect_scan',
        label: 'Automated defect scan',
        status: 'warn',
        detail: scanRes.stderr.trim().slice(0, 200) || `ffmpeg exited with code ${scanRes.code}`
      });
    }
  }

  return finalizeValidation({
    checks,
    warnings,
    findings,
    metrics: {
      sizeBytes,
      durationSeconds: roundSec(durationSeconds),
      videoDurationSeconds: roundSec(videoDurationSeconds),
      audioDurationSeconds: audioDurationSeconds != null ? roundSec(audioDurationSeconds) : null,
      avDurationDeltaSeconds,
      width: vStream?.width ?? null,
      height: vStream?.height ?? null,
      pixelFormat: vStream?.pix_fmt ?? null,
      videoCodec: vStream?.codec_name ?? null,
      audioCodec: aStream?.codec_name ?? null,
      fps: measuredFps != null ? Number(measuredFps.toFixed(3)) : null
    }
  });
}

function finalizeValidation({ checks, warnings, findings, metrics }) {
  const hasFail = checks.some(c => c.status === 'fail');
  const hasWarn = checks.some(c => c.status === 'warn');
  const status = hasFail ? 'fail' : hasWarn ? 'warn' : 'pass';
  return {
    schemaVersion: EXECUTION_SCHEMA_VERSION,
    validatedAt: new Date().toISOString(),
    status,
    checks,
    warnings,
    findings,
    metrics,
    visualVerification: {
      verified: false,
      status: 'not_performed',
      note: 'Automated technical checks only; frame-level visual inspection was not performed.'
    }
  };
}

/**
 * Reconciles a loaded active-pointer project against its project-specific snapshot.
 * Prevents a lagging active pointer (e.g. after ACTIVE_POINTER_UPDATE_FAILED + restart)
 * from clobbering a newer durably committed project snapshot.
 */
export function reconcileActiveProjectWithSnapshot(activeProject, snapshot) {
  if (!activeProject || !snapshot || snapshot.id !== activeProject.id) {
    return { project: activeProject, reconciledFromSnapshot: false, shouldSaveSnapshot: true };
  }
  const activeTs = Date.parse(activeProject.updatedAt || activeProject.createdAt || '');
  const snapTs = Date.parse(snapshot.updatedAt || snapshot.createdAt || '');
  const activeDelivs = Array.isArray(activeProject.deliverables) ? activeProject.deliverables.length : 0;
  const snapDelivs = Array.isArray(snapshot.deliverables) ? snapshot.deliverables.length : 0;
  const snapshotIsNewer =
    Number.isFinite(snapTs) && (!Number.isFinite(activeTs) || snapTs > activeTs);
  const sameTsWithMoreDeliverables =
    Number.isFinite(snapTs) && Number.isFinite(activeTs) && snapTs === activeTs && snapDelivs > activeDelivs;

  if (snapshotIsNewer || sameTsWithMoreDeliverables) {
    return { project: snapshot, reconciledFromSnapshot: true, shouldSaveSnapshot: false };
  }
  return { project: activeProject, reconciledFromSnapshot: false, shouldSaveSnapshot: true };
}

/**
 * Durable commit boundary for a rendered deliverable.
 * - Deduplicates by deliverable id / executionJobId so retries cannot create duplicates.
 * - Commits the target project snapshot FIRST; failures throw BEFORE mutating in-memory state.
 * - Only after snapshot commit, and only if the target project is still active, updates in-memory
 *   state and performs bounded active-pointer maintenance using the committed snapshot.
 * - Active-pointer failures emit a diagnostic warning rather than failing a committed deliverable.
 */
export async function commitDeliverableSnapshot({
  targetProjectId,
  decoratedDeliverable,
  jobId = null,
  getActiveProject = null,
  loadProjectById = null,
  saveSnapshot,
  persistActivePointer = null,
  pointerMaxAttempts = 2,
  onWarning = null
}) {
  if (!targetProjectId) {
    throw new Error('Target project ID is required to commit a deliverable.');
  }
  if (typeof saveSnapshot !== 'function') {
    throw new Error('saveSnapshot function is required to commit a deliverable.');
  }

  const activeBefore = typeof getActiveProject === 'function' ? getActiveProject() : null;
  const target =
    activeBefore && activeBefore.id === targetProjectId
      ? activeBefore
      : typeof loadProjectById === 'function'
        ? await loadProjectById(targetProjectId)
        : null;
  if (!target) {
    throw new Error(`Target project "${targetProjectId}" not found while persisting deliverable.`);
  }

  const existingDeliverables = Array.isArray(target.deliverables) ? target.deliverables : [];
  const alreadyCommitted = existingDeliverables.some(
    d =>
      d &&
      ((decoratedDeliverable?.id && d.id === decoratedDeliverable.id) ||
        (decoratedDeliverable?.executionJobId && d.executionJobId === decoratedDeliverable.executionJobId))
  );
  const nextDeliverables = alreadyCommitted ? existingDeliverables : [decoratedDeliverable, ...existingDeliverables];
  const nextUpdatedAt = alreadyCommitted ? (target.updatedAt ?? new Date().toISOString()) : new Date().toISOString();
  const nextSnapshot = alreadyCommitted
    ? { ...target, deliverables: nextDeliverables }
    : { ...target, deliverables: nextDeliverables, updatedAt: nextUpdatedAt };

  if (!alreadyCommitted) {
    // COMMIT BOUNDARY: throws before mutating in-memory state if snapshot write fails.
    await saveSnapshot(nextSnapshot);
  }

  const warnings = [];
  let activePointerUpdated = false;
  const activeAfter = typeof getActiveProject === 'function' ? getActiveProject() : null;
  if (activeAfter && activeAfter.id === targetProjectId) {
    // Reflect the durably committed deliverable in memory before secondary active-pointer maintenance.
    activeAfter.deliverables = nextDeliverables;
    activeAfter.updatedAt = nextUpdatedAt;

    if (typeof persistActivePointer === 'function') {
      const maxAttempts = Math.max(1, Math.min(3, Number(pointerMaxAttempts) || 2));
      let lastErr = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await persistActivePointer(nextSnapshot, { attempt, maxAttempts });
          activePointerUpdated = true;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) {
        const diag = {
          code: 'ACTIVE_POINTER_UPDATE_FAILED',
          projectId: targetProjectId,
          deliverableId: decoratedDeliverable?.id ?? null,
          jobId,
          attempts: maxAttempts,
          error: lastErr?.message ?? String(lastErr)
        };
        const msg = `Deliverable snapshot committed for project ${targetProjectId}, but active-project pointer update failed after ${maxAttempts} attempt(s): ${diag.error}`;
        warnings.push(msg);
        onWarning?.(diag, msg);
      }
    }
  }

  return {
    committed: true,
    deduplicated: alreadyCommitted,
    activePointerUpdated,
    warnings,
    snapshot: nextSnapshot
  };
}

/**
 * Coordinates the full execution lifecycle for an explicitly approved, validated EDL.
 * Never modifies project.edl or project.sync. Never auto-approves.
 * Failed post-render validation marks the execution job failed and does NOT register a ready deliverable.
 */
export async function executeOrchestratedRender({
  project,
  workspaceDir,
  rawOptions = {},
  binding = {},
  jobId = randomUUID(),
  requestId = null,
  source = 'execution-orchestrator',
  signal = null,
  onUpdate = null,
  renderRunner = executeRenderJob,
  outputValidator = validateRenderedOutputQuality,
  persistDeliverable = null,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe',
  validationThresholds = {}
}) {
  const options = normalizeRenderOptions(rawOptions);
  const targetProjectId = project?.id;
  if (!targetProjectId) {
    throw new ExecutionError('Project ID is required for execution.', 400, 'INVALID_PROJECT');
  }

  const startedAt = new Date().toISOString();
  const baseJob = {
    id: jobId,
    schemaVersion: EXECUTION_SCHEMA_VERSION,
    projectId: targetProjectId,
    edlVersion: project?.edl?.version ?? null,
    edlHash: project?.edl?.edlHash ?? null,
    status: 'queued',
    stage: 'queued',
    phase: 'queued',
    percent: 0,
    currentTimeSeconds: 0,
    totalDurationSeconds: project?.edl?.totalDurationSeconds ?? 0,
    speed: null,
    frame: 0,
    elapsedSeconds: 0,
    error: null,
    errors: [],
    warnings: [],
    options,
    planSummary: null,
    outputPath: null,
    logPath: null,
    deliverableId: null,
    validation: null,
    startedAt,
    updatedAt: startedAt,
    completedAt: null,
    finishedAt: null
  };

  let currentJob = { ...baseJob };
  let lastPersistAt = 0;

  const emit = async (patch, { forcePersist = false } = {}) => {
    currentJob = {
      ...currentJob,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    const now = Date.now();
    if (forcePersist || now - lastPersistAt >= 1500) {
      lastPersistAt = now;
      await upsertExecutionRecord(workspaceDir, targetProjectId, currentJob).catch(() => {});
    }
    onUpdate?.(structuredClone(currentJob));
  };

  await emit({}, { forcePersist: true });
  await appendAuditEvent(workspaceDir, {
    eventType: 'execution.queued',
    projectId: targetProjectId,
    actor: { type: 'system', id: null },
    requestId,
    source,
    targetId: jobId,
    edlVersion: baseJob.edlVersion,
    edlHash: baseJob.edlHash,
    previousState: null,
    newState: 'queued',
    outcome: 'accepted',
    reason: 'Execution job queued.'
  }).catch(() => {});

  try {
    if (signal?.aborted) {
      throw new ExecutionError('Execution cancelled before validation.', 499, 'ABORTED');
    }

    await emit({ status: 'running', stage: 'validating', phase: 'validating', percent: 0 }, { forcePersist: true });
    await appendAuditEvent(workspaceDir, {
      eventType: 'execution.started',
      projectId: targetProjectId,
      actor: { type: 'system', id: null },
      requestId,
      source,
      targetId: jobId,
      edlVersion: currentJob.edlVersion,
      edlHash: currentJob.edlHash,
      previousState: 'queued',
      newState: 'running',
      outcome: 'accepted',
      reason: 'Execution validation and rendering started.'
    }).catch(() => {});
    await validateExecutionRequest(project, binding, options);

    const plan = buildExecutionPlan(project, options);
    const planWarnings = plan.qualityChecks.map(q => q.message);
    await emit(
      {
        edlVersion: plan.edlVersion,
        edlHash: plan.edlHash,
        totalDurationSeconds: plan.totalDurationSeconds,
        warnings: planWarnings,
        planSummary: {
          compositionMode: plan.compositionMode,
          segmentCount: plan.segments.length,
          hasAudio: plan.hasAudio,
          hasGraphics: plan.hasGraphics,
          hasPresenterPip: plan.hasPresenterPip,
          output: plan.output,
          audioProcessing: plan.audioProcessing,
          qualityChecks: plan.qualityChecks,
          stages: plan.stages
        }
      },
      { forcePersist: true }
    );

    if (signal?.aborted) {
      throw new ExecutionError('Execution cancelled before rendering.', 499, 'ABORTED');
    }

    await emit({ stage: 'preparing', phase: 'preparing', percent: 2 }, { forcePersist: true });

    const deliverablesDir = path.join(workspaceDir, targetProjectId, 'deliverables');
    const workingProject = structuredClone(project);

    const deliverable = await renderRunner({
      project: workingProject,
      deliverablesDir,
      rawOptions: options,
      signal,
      ffmpegBin,
      ffprobeBin,
      onProgress: prog => {
        const mappedStage = prog.phase === 'verifying' ? 'finalizing' : 'rendering';
        const scaledPct =
          mappedStage === 'finalizing'
            ? 92
            : Math.min(90, Math.max(2, Math.round(2 + (prog.percent ?? 0) * 0.88)));
        void emit({
          stage: mappedStage,
          phase: prog.phase || mappedStage,
          percent: scaledPct,
          currentTimeSeconds: prog.currentTimeSeconds ?? currentJob.currentTimeSeconds,
          totalDurationSeconds: prog.totalDurationSeconds ?? currentJob.totalDurationSeconds,
          speed: prog.speed ?? null,
          frame: prog.frame ?? 0,
          elapsedSeconds: prog.elapsedSeconds ?? currentJob.elapsedSeconds
        });
      }
    });

    if (signal?.aborted) {
      throw new ExecutionError('Execution cancelled before output validation.', 499, 'ABORTED');
    }

    await emit(
      {
        stage: 'finalizing',
        phase: 'finalizing',
        percent: 92,
        outputPath: deliverable.outputPath ?? null,
        logPath: deliverable.logPath ?? null,
        compositionMetadata: deliverable.compositionMetadata ?? null,
        elapsedSeconds: deliverable.renderElapsedSeconds ?? currentJob.elapsedSeconds
      },
      { forcePersist: true }
    );

    await emit({ stage: 'validating_output', phase: 'validating_output', percent: 95 }, { forcePersist: true });

    const validation = await outputValidator({
      outputPath: deliverable.outputPath,
      plan,
      ffmpegBin,
      ffprobeBin,
      signal,
      thresholds: validationThresholds
    });

    const combinedWarnings = [...new Set([...planWarnings, ...(validation.warnings ?? [])])];

    if (validation.status === 'fail') {
      const failReasons = validation.checks
        .filter(c => c.status === 'fail')
        .map(c => `${c.label}: ${c.detail}`);
      const message = `Output validation failed — deliverable was not registered as ready. ${failReasons.join('; ')}`;
      const finishedAt = new Date().toISOString();
      await emit(
        {
          status: 'failed',
          stage: 'failed',
          phase: 'failed',
          percent: currentJob.percent,
          error: message,
          errors: failReasons,
          warnings: combinedWarnings,
          validation,
          deliverableId: null,
          completedAt: finishedAt,
          finishedAt
        },
        { forcePersist: true }
      );
      await appendAuditEvent(workspaceDir, {
        eventType: 'execution.failed',
        projectId: targetProjectId,
        actor: { type: 'system', id: null },
        requestId,
        source,
        targetId: jobId,
        edlVersion: currentJob.edlVersion,
        edlHash: currentJob.edlHash,
        previousState: 'running',
        newState: 'failed',
        outcome: 'failed',
        errorCode: 'OUTPUT_VALIDATION_FAILED',
        reason: message
      }).catch(() => {});
      throw new ExecutionError(message, 422, 'OUTPUT_VALIDATION_FAILED', { validation, job: currentJob });
    }

    const finishedAt = new Date().toISOString();
    const decoratedDeliverable = {
      ...deliverable,
      executionJobId: jobId,
      validationStatus: validation.status,
      validationSummary: {
        status: validation.status,
        warningCount: combinedWarnings.length,
        visualVerified: false,
        validatedAt: validation.validatedAt
      },
      verification: [
        ...(deliverable.verification ?? []),
        ...validation.checks
          .filter(c => ['av_duration_sync', 'black_regions', 'frozen_sections', 'audio_discontinuities'].includes(c.id))
          .map(c => ({ label: c.label, status: c.status, detail: c.detail }))
      ]
    };

    if (signal?.aborted) {
      throw new ExecutionError('Execution cancelled before persisting deliverable.', 499, 'ABORTED');
    }

    let persistWarnings = [];
    if (typeof persistDeliverable === 'function') {
      try {
        const persistResult = await persistDeliverable(structuredClone(decoratedDeliverable), {
          job: structuredClone(currentJob),
          plan,
          validation
        });
        if (Array.isArray(persistResult?.warnings) && persistResult.warnings.length > 0) {
          persistWarnings = persistResult.warnings.filter(w => typeof w === 'string' && w.trim());
        }
      } catch (persistErr) {
        throw new ExecutionError(
          `Deliverable rendered and validated, but failed to persist to project: ${persistErr?.message ?? persistErr}`,
          500,
          'DELIVERABLE_PERSIST_FAILED',
          {
            outputPath: deliverable.outputPath ?? null,
            logPath: deliverable.logPath ?? null,
            deliverableId: decoratedDeliverable.id ?? null,
            validation,
            cause: persistErr?.message ?? String(persistErr)
          }
        );
      }
    }

    const finalWarnings = [...new Set([...combinedWarnings, ...persistWarnings])];

    await emit(
      {
        status: 'completed',
        stage: 'completed',
        phase: 'complete',
        percent: 100,
        currentTimeSeconds: deliverable.durationSeconds ?? currentJob.totalDurationSeconds,
        elapsedSeconds: deliverable.renderElapsedSeconds ?? currentJob.elapsedSeconds,
        deliverableId: decoratedDeliverable.id,
        warnings: finalWarnings,
        validation,
        error: null,
        errors: [],
        completedAt: finishedAt,
        finishedAt
      },
      { forcePersist: true }
    );
    const existingCompleted = await readAuditEvents(workspaceDir, targetProjectId, {
      limit: 1,
      eventType: 'execution.completed',
      targetId: jobId
    }).catch(() => null);
    if (!existingCompleted || existingCompleted.events.length === 0) {
      await appendAuditEvent(workspaceDir, {
        eventType: 'execution.completed',
        projectId: targetProjectId,
        actor: { type: 'system', id: null },
        requestId,
        source,
        targetId: jobId,
        edlVersion: currentJob.edlVersion,
        edlHash: currentJob.edlHash,
        previousState: 'running',
        newState: 'completed',
        outcome: 'completed',
        reason: `Deliverable ${decoratedDeliverable.id} rendered (validation: ${validation.status}; quality approval still pending).${persistWarnings.length ? ` Warning: ${persistWarnings.join('; ')}` : ''}`
      }).catch(() => {});
    }

    return {
      job: structuredClone(currentJob),
      deliverable: decoratedDeliverable,
      plan,
      validation
    };
  } catch (err) {
    if (err?.code === 'OUTPUT_VALIDATION_FAILED') {
      throw err;
    }
    const cancelled =
      err?.code !== 'DELIVERABLE_PERSIST_FAILED' && (err?.code === 'ABORTED' || signal?.aborted);
    const finishedAt = new Date().toISOString();
    const message = err?.message ?? (cancelled ? 'Execution cancelled.' : 'Execution failed.');
    await emit(
      {
        status: cancelled ? 'cancelled' : 'failed',
        stage: cancelled ? 'cancelled' : 'failed',
        phase: cancelled ? 'cancelled' : 'failed',
        error: message,
        errors: [message],
        ...(err?.details?.validation ? { validation: err.details.validation } : {}),
        ...(err?.code === 'DELIVERABLE_PERSIST_FAILED' ? { deliverableId: null } : {}),
        completedAt: finishedAt,
        finishedAt
      },
      { forcePersist: true }
    );
    await appendAuditEvent(workspaceDir, {
      eventType: cancelled ? 'execution.cancelled' : 'execution.failed',
      projectId: targetProjectId,
      actor: { type: 'system', id: null },
      requestId,
      source,
      targetId: jobId,
      edlVersion: currentJob.edlVersion,
      edlHash: currentJob.edlHash,
      previousState: 'running',
      newState: cancelled ? 'cancelled' : 'failed',
      outcome: cancelled ? 'cancelled' : 'failed',
      errorCode: err?.code ?? null,
      reason: message
    }).catch(() => {});
    throw err;
  }
}
