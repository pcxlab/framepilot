import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  INTELLIGENCE_SCHEMA_VERSION,
  extractStreamSyncMapping,
  intelligenceFilePath,
  saveProjectIntelligence
} from './intelligence-store.mjs';
import { resolveResourceLimits, terminateChildProcess } from './process-utils.mjs';
import {
  DEFAULT_LOCALIZED_ACTIVITY_PARAMS,
  LOCALIZED_ACTIVITY_FEATURE_ID,
  isLocalizedActivityEnabled,
  normalizeLocalizedActivityParams,
  runLocalizedActivityScan
} from './localized-activity.mjs';

export {
  DEFAULT_LOCALIZED_ACTIVITY_PARAMS,
  LOCALIZED_ACTIVITY_FEATURE_ID,
  isLocalizedActivityEnabled
};

const VISUAL_INTEL_LIMITS = resolveResourceLimits();

export const VISUAL_ANALYSIS_FEATURE_ID = 'visual-analysis';

/**
 * Backward-compatible project-level enablement check for optional visual analysis.
 * Missing `project.features` or missing key defaults to `true` (preserves legacy behavior).
 */
export function isVisualAnalysisEnabled(project) {
  if (!project || typeof project !== 'object') return true;
  if (project.features && typeof project.features === 'object' && typeof project.features[VISUAL_ANALYSIS_FEATURE_ID] === 'boolean') {
    return project.features[VISUAL_ANALYSIS_FEATURE_ID];
  }
  return true;
}

export const DEFAULT_VISUAL_PARAMS = {
  sceneThreshold: 12,
  freezeNoise: 0.003,
  freezeMinDuration: 2.0,
  blackMinDuration: 0.5,
  blackPicRatio: 0.98,
  blackPixelTh: 0.1,
  analysisWidth: 480,
  keyframeMaxCount: 24,
  keyframeMinSpacingSeconds: 1.5,
  keyframeWidth: 640,
  keyframeQuality: 5
};

export class VisualIntelError extends Error {
  constructor(message, statusCode = 400, code = 'VISUAL_INTEL_ERROR') {
    super(message);
    this.name = 'VisualIntelError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function normalizeVisualParams(raw = {}) {
  const num = (v, fallback, min, max) => {
    const n = v != null ? Number(v) : fallback;
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  return {
    sceneThreshold: num(raw.sceneThreshold, DEFAULT_VISUAL_PARAMS.sceneThreshold, 1, 100),
    freezeNoise: num(raw.freezeNoise, DEFAULT_VISUAL_PARAMS.freezeNoise, 0.0001, 0.5),
    freezeMinDuration: num(raw.freezeMinDuration, DEFAULT_VISUAL_PARAMS.freezeMinDuration, 0.25, 60),
    blackMinDuration: num(raw.blackMinDuration, DEFAULT_VISUAL_PARAMS.blackMinDuration, 0.1, 60),
    blackPicRatio: num(raw.blackPicRatio, DEFAULT_VISUAL_PARAMS.blackPicRatio, 0.5, 1),
    blackPixelTh: num(raw.blackPixelTh, DEFAULT_VISUAL_PARAMS.blackPixelTh, 0.01, 0.5),
    analysisWidth: Math.round(num(raw.analysisWidth, DEFAULT_VISUAL_PARAMS.analysisWidth, 160, 1280)),
    keyframeMaxCount: Math.round(num(raw.keyframeMaxCount, DEFAULT_VISUAL_PARAMS.keyframeMaxCount, 1, 100)),
    keyframeMinSpacingSeconds: num(raw.keyframeMinSpacingSeconds, DEFAULT_VISUAL_PARAMS.keyframeMinSpacingSeconds, 0.2, 60),
    keyframeWidth: Math.round(num(raw.keyframeWidth, DEFAULT_VISUAL_PARAMS.keyframeWidth, 160, 1920)),
    keyframeQuality: Math.round(num(raw.keyframeQuality, DEFAULT_VISUAL_PARAMS.keyframeQuality, 2, 31))
  };
}

/**
 * Selects enabled video streams for visual analysis:
 * 1. Primary Screen
 * 2. Primary Presenter
 * 3. Other enabled video sources (when `includeSecondary` is true or neither Primary Screen/Presenter exists)
 * Disabled sources are always skipped. Returns [] cleanly for audio-only projects.
 */
export function selectAnalysisVideoSources(project, { includeSecondary = false } = {}) {
  const enabled = [];
  for (const media of project?.media ?? []) {
    for (const stream of media.streams ?? []) {
      if (stream.enabled !== false && stream.type === 'video') {
        enabled.push({ media, stream });
      }
    }
  }
  if (enabled.length === 0) return [];

  const selected = [];
  const seen = new Set();
  const push = (item, selectionReason) => {
    if (!item || seen.has(item.stream.id)) return;
    seen.add(item.stream.id);
    selected.push({ ...item, selectionReason });
  };

  push(
    enabled.find(c => c.stream.category === 'screen' && c.stream.priority === 'primary'),
    'primary-screen'
  );
  push(
    enabled.find(c => c.stream.category === 'presenter' && c.stream.priority === 'primary'),
    'primary-presenter'
  );

  if (includeSecondary || selected.length === 0) {
    for (const item of enabled) {
      push(item, 'enabled-video-fallback');
    }
  }

  return selected;
}

export function computeVideoSourceFingerprint(media, stream) {
  const payload = {
    mediaId: media.id,
    mediaPath: media.path ?? null,
    sizeBytes: media.sizeBytes ?? null,
    streamId: stream.id,
    streamIndex: stream.streamIndex,
    durationSeconds: stream.durationSeconds ?? media.durationSeconds ?? null,
    width: stream.width ?? null,
    height: stream.height ?? null,
    enabled: stream.enabled !== false,
    category: stream.category ?? null,
    priority: stream.priority ?? null
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/**
 * Parses combined FFmpeg `scdet`, `freezedetect`, and `blackdetect` stderr output
 * into normalized deterministic visual events without inventing confidence scores.
 */
export function parseVisualFilterOutput(
  stderr,
  {
    sourceId,
    streamId,
    streamIndex,
    totalDurationSeconds = null,
    syncMapping = null,
    params = DEFAULT_VISUAL_PARAMS
  }
) {
  const offset = syncMapping?.aligned ? syncMapping.offsetSeconds : null;
  const events = [];
  let pendingFreezeStart = null;
  let counter = 0;
  const nextId = () => `vis-${String(++counter).padStart(4, '0')}`;

  for (const rawLine of String(stderr ?? '').split(/\r?\n/)) {
    const scdMatch = rawLine.match(/lavfi\.scd\.score:\s*(\d+(?:\.\d+)?),\s*lavfi\.scd\.time:\s*(\d+(?:\.\d+)?)/);
    if (scdMatch) {
      const score = Number(scdMatch[1]);
      const t = Math.max(0, Number(scdMatch[2]));
      events.push({
        id: nextId(),
        sourceId,
        streamId,
        streamIndex,
        type: 'scene_change',
        sourceStartSeconds: roundSec(t),
        sourceEndSeconds: roundSec(t),
        durationSeconds: 0,
        timelineStartSeconds: offset !== null ? roundSec(t + offset) : null,
        timelineEndSeconds: offset !== null ? roundSec(t + offset) : null,
        detectionMethod: 'ffmpeg-scdet',
        parameters: { sceneThreshold: params.sceneThreshold },
        score: Number.isFinite(score) ? roundSec(score) : null
      });
      continue;
    }

    const freezeStartMatch = rawLine.match(/lavfi\.freezedetect\.freeze_start:\s*(\d+(?:\.\d+)?)/);
    if (freezeStartMatch) {
      pendingFreezeStart = Math.max(0, Number(freezeStartMatch[1]));
      continue;
    }
    const freezeEndMatch = rawLine.match(/lavfi\.freezedetect\.freeze_end:\s*(\d+(?:\.\d+)?)/);
    if (freezeEndMatch) {
      const endSec = Math.max(0, Number(freezeEndMatch[1]));
      const startSec = pendingFreezeStart !== null ? pendingFreezeStart : endSec;
      pendingFreezeStart = null;
      const dur = Math.max(0, endSec - startSec);
      if (dur >= params.freezeMinDuration - 0.05) {
        events.push({
          id: nextId(),
          sourceId,
          streamId,
          streamIndex,
          type: 'freeze',
          sourceStartSeconds: roundSec(startSec),
          sourceEndSeconds: roundSec(endSec),
          durationSeconds: roundSec(dur),
          timelineStartSeconds: offset !== null ? roundSec(startSec + offset) : null,
          timelineEndSeconds: offset !== null ? roundSec(endSec + offset) : null,
          detectionMethod: 'ffmpeg-freezedetect',
          parameters: { freezeNoise: params.freezeNoise, freezeMinDuration: params.freezeMinDuration },
          score: null
        });
      }
      continue;
    }

    const blackMatch = rawLine.match(/black_start:(\d+(?:\.\d+)?)\s+black_end:(\d+(?:\.\d+)?)\s+black_duration:(\d+(?:\.\d+)?)/);
    if (blackMatch) {
      const startSec = Math.max(0, Number(blackMatch[1]));
      const endSec = Math.max(startSec, Number(blackMatch[2]));
      const dur = Math.max(0, Number(blackMatch[3]));
      events.push({
        id: nextId(),
        sourceId,
        streamId,
        streamIndex,
        type: 'black_frame',
        sourceStartSeconds: roundSec(startSec),
        sourceEndSeconds: roundSec(endSec),
        durationSeconds: roundSec(dur),
        timelineStartSeconds: offset !== null ? roundSec(startSec + offset) : null,
        timelineEndSeconds: offset !== null ? roundSec(endSec + offset) : null,
        detectionMethod: 'ffmpeg-blackdetect',
        parameters: {
          blackMinDuration: params.blackMinDuration,
          blackPicRatio: params.blackPicRatio,
          blackPixelTh: params.blackPixelTh
        },
        score: null
      });
    }
  }

  // Handle trailing open freeze through end of video
  if (pendingFreezeStart !== null && typeof totalDurationSeconds === 'number' && totalDurationSeconds > pendingFreezeStart) {
    const dur = totalDurationSeconds - pendingFreezeStart;
    if (dur >= params.freezeMinDuration - 0.05) {
      events.push({
        id: nextId(),
        sourceId,
        streamId,
        streamIndex,
        type: 'freeze',
        sourceStartSeconds: roundSec(pendingFreezeStart),
        sourceEndSeconds: roundSec(totalDurationSeconds),
        durationSeconds: roundSec(dur),
        timelineStartSeconds: offset !== null ? roundSec(pendingFreezeStart + offset) : null,
        timelineEndSeconds: offset !== null ? roundSec(totalDurationSeconds + offset) : null,
        detectionMethod: 'ffmpeg-freezedetect',
        parameters: { freezeNoise: params.freezeNoise, freezeMinDuration: params.freezeMinDuration },
        score: null
      });
    }
  }

  return events.sort((a, b) => a.sourceStartSeconds - b.sourceStartSeconds);
}

/**
 * Selects spaced, deduplicated keyframe timestamps prioritizing scene-change events.
 */
export function selectKeyframeTargets(events, totalDurationSeconds, params = DEFAULT_VISUAL_PARAMS) {
  const maxCount = params.keyframeMaxCount ?? DEFAULT_VISUAL_PARAMS.keyframeMaxCount;
  const minSpacing = params.keyframeMinSpacingSeconds ?? DEFAULT_VISUAL_PARAMS.keyframeMinSpacingSeconds;
  const maxTime =
    typeof totalDurationSeconds === 'number' && totalDurationSeconds > 0.1
      ? totalDurationSeconds - 0.08
      : Infinity;

  const targets = [];
  const add = (t, reason, score = null) => {
    if (targets.length >= maxCount) return;
    const clamped = roundSec(Math.max(0, Math.min(maxTime, t)));
    if (targets.some(existing => Math.abs(existing.sourceTimeSeconds - clamped) < minSpacing)) return;
    targets.push({ sourceTimeSeconds: clamped, reason, score });
  };

  // Prioritize stronger scene changes first when capping
  const sceneEvents = events
    .filter(e => e.type === 'scene_change')
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  for (const ev of sceneEvents) {
    // Capture slightly after the cut so transition settles
    add(ev.sourceStartSeconds + 0.1, 'scene_change', ev.score);
  }

  // Ensure at least an opening reference keyframe when no scene changes were detected
  if (targets.length === 0 && typeof totalDurationSeconds === 'number' && totalDurationSeconds > 0.1) {
    add(Math.min(0.2, totalDurationSeconds / 2), 'opening_reference', null);
  }

  return targets.sort((a, b) => a.sourceTimeSeconds - b.sourceTimeSeconds);
}

/**
 * Re-projects immutable visual event and keyframe source timestamps onto live sync offsets
 * WITHOUT re-running FFmpeg visual analysis.
 */
export function projectVisualAnalysisToTimeline(visualAnalysis, project) {
  if (!visualAnalysis || typeof visualAnalysis !== 'object') return visualAnalysis;
  const sources = Array.isArray(visualAnalysis.sources) ? visualAnalysis.sources : [];
  const mappingByStream = new Map();

  const updatedSources = sources.map(src => {
    const mapping = extractStreamSyncMapping(project, src.streamId);
    mappingByStream.set(src.streamId, mapping);
    return { ...src, syncMapping: mapping };
  });

  const projectEvent = ev => {
    const mapping = mappingByStream.get(ev.streamId) ?? extractStreamSyncMapping(project, ev.streamId);
    const offset = mapping?.aligned ? mapping.offsetSeconds : null;
    return {
      ...ev,
      timelineStartSeconds: offset !== null ? roundSec(ev.sourceStartSeconds + offset) : null,
      timelineEndSeconds: offset !== null ? roundSec(ev.sourceEndSeconds + offset) : null
    };
  };

  const projectKeyframe = kf => {
    const mapping = mappingByStream.get(kf.streamId) ?? extractStreamSyncMapping(project, kf.streamId);
    const offset = mapping?.aligned ? mapping.offsetSeconds : null;
    return {
      ...kf,
      timelineTimeSeconds: offset !== null ? roundSec(kf.sourceTimeSeconds + offset) : null
    };
  };

  const projectLocalizedActivity = la => {
    if (!la || typeof la !== 'object') return la;
    if (!Array.isArray(la.intervals)) return la;
    return {
      ...la,
      intervals: la.intervals.map(iv => {
        const mapping = mappingByStream.get(iv.streamId) ?? extractStreamSyncMapping(project, iv.streamId);
        const offset = mapping?.aligned ? mapping.offsetSeconds : null;
        return {
          ...iv,
          timelineStartSeconds: offset !== null ? roundSec(iv.sourceStartSeconds + offset) : null,
          timelineEndSeconds: offset !== null ? roundSec(iv.sourceEndSeconds + offset) : null
        };
      })
    };
  };

  const staleness = evaluateVisualStaleness(visualAnalysis, project);

  return {
    ...visualAnalysis,
    stale: staleness.stale,
    staleReason: staleness.reason,
    sources: updatedSources,
    events: (visualAnalysis.events ?? []).map(projectEvent),
    keyframes: (visualAnalysis.keyframes ?? []).map(projectKeyframe),
    ...(visualAnalysis.localizedActivity !== undefined
      ? { localizedActivity: projectLocalizedActivity(visualAnalysis.localizedActivity) }
      : {})
  };
}

export function evaluateVisualStaleness(visualAnalysis, project) {
  if (!visualAnalysis || !Array.isArray(visualAnalysis.sources)) {
    return { stale: false, reason: null };
  }
  if (visualAnalysis.status === 'no_video') {
    const current = selectAnalysisVideoSources(project);
    if (current.length > 0) {
      return { stale: true, reason: 'An enabled video source is now available; run visual intelligence.' };
    }
    return { stale: false, reason: null };
  }

  const currentMap = new Map();
  for (const media of project?.media ?? []) {
    for (const stream of media.streams ?? []) {
      if (stream.enabled !== false && stream.type === 'video') {
        currentMap.set(stream.id, { media, stream });
      }
    }
  }

  for (const src of visualAnalysis.sources) {
    const live = currentMap.get(src.streamId);
    if (!live) {
      return { stale: true, reason: `Previously analyzed video stream ${src.mediaName} #${src.streamIndex} is no longer enabled or present.` };
    }
    if (computeVideoSourceFingerprint(live.media, live.stream) !== src.fingerprint) {
      return { stale: true, reason: `Video source metadata or configuration changed for ${src.mediaName} #${src.streamIndex}.` };
    }
  }
  return { stale: false, reason: null };
}

/**
 * Runs deterministic FFmpeg visual analysis (`scdet`, `freezedetect`, `blackdetect`) and compact
 * keyframe extraction across selected enabled video sources.
 * Preserves existing `transcription`, `silence`, and audio fields in `workspace/<projectId>/intelligence.json`.
 */
export async function runVisualIntelligence({
  project,
  workspaceDir,
  includeSecondary = false,
  extractKeyframes = true,
  rawParams = {},
  localizedActivityEnabled = undefined,
  localizedActivityParams = {},
  signal = null,
  onProgress = null,
  ffmpegBin = 'ffmpeg'
}) {
  if (!project?.id) {
    throw new VisualIntelError('Project ID is required.', 400, 'NO_PROJECT');
  }
  if (!isVisualAnalysisEnabled(project)) {
    throw new VisualIntelError('Visual analysis is disabled for this project.', 403, 'FEATURE_DISABLED');
  }
  const params = normalizeVisualParams(rawParams);
  const runLocalized =
    typeof localizedActivityEnabled === 'boolean'
      ? localizedActivityEnabled
      : isLocalizedActivityEnabled(project);
  const locParams = normalizeLocalizedActivityParams(localizedActivityParams);
  const selected = selectAnalysisVideoSources(project, { includeSecondary });

  // Load existing sidecar first so audio intelligence is NEVER lost or truncated
  const existingPath = intelligenceFilePath(workspaceDir, project.id);
  let baseDoc = null;
  try {
    baseDoc = JSON.parse(await fs.readFile(existingPath, 'utf8'));
  } catch {
    baseDoc = {
      schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
      projectId: project.id,
      status: 'partial',
      analyzedAt: new Date().toISOString(),
      audioSource: null,
      syncMapping: null,
      model: null,
      transcription: null,
      silence: null,
      stale: false,
      staleReason: null
    };
  }

  if (selected.length === 0) {
    const visualAnalysis = {
      status: 'no_video',
      analyzedAt: new Date().toISOString(),
      parameters: params,
      includeSecondary: Boolean(includeSecondary),
      sources: [],
      events: [],
      keyframes: [],
      error: null,
      stale: false,
      staleReason: null
    };
    const merged = { ...baseDoc, visualAnalysis, updatedAt: new Date().toISOString() };
    await saveProjectIntelligence(workspaceDir, project.id, merged);
    return merged;
  }

  let activeChild = null;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    if (activeChild) {
      void terminateChildProcess(activeChild);
    }
  };
  if (signal) {
    if (signal.aborted) throw new VisualIntelError('Visual intelligence cancelled before start.', 499, 'ABORTED');
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const framesRoot = path.join(workspaceDir, project.id, 'intelligence-frames');
  const tempStagingDir = path.join(framesRoot, `.tmp-${randomUUID()}`);

  try {
    const analyzedSources = [];
    const allEvents = [];
    const allKeyframes = [];
    const perSourceErrors = [];
    const allLocalizedIntervals = [];
    const allLocalizedDiagnostics = [];
    const localizedErrors = [];
    let localizedSuccessCount = 0;

    for (let sIdx = 0; sIdx < selected.length; sIdx++) {
      if (aborted || signal?.aborted) throw new VisualIntelError('Visual intelligence cancelled by user.', 499, 'ABORTED');
      const { media, stream, selectionReason } = selected[sIdx];
      const totalDur = stream.durationSeconds ?? media.durationSeconds ?? null;
      const syncMapping = extractStreamSyncMapping(project, stream.id);
      const basePct = Math.round((sIdx / selected.length) * 100);
      const spanPct = Math.round(100 / selected.length);

      try {
        if (!media.path) throw new VisualIntelError(`Source file path missing for ${media.name}.`, 400, 'MISSING_MEDIA_PATH');
        const stat = await fs.stat(media.path);
        if (!stat.isFile() || stat.size <= 0) throw new Error('Source file is empty.');
      } catch (err) {
        perSourceErrors.push(`${media.name} #${stream.streamIndex}: ${err.message}`);
        continue;
      }

      analyzedSources.push({
        mediaId: media.id,
        mediaName: media.name,
        streamId: stream.id,
        streamIndex: stream.streamIndex,
        sourceLabel: stream.sourceLabel ?? null,
        category: stream.category ?? null,
        priority: stream.priority ?? null,
        selectionReason,
        durationSeconds: totalDur,
        width: stream.width ?? null,
        height: stream.height ?? null,
        syncMapping,
        fingerprint: computeVideoSourceFingerprint(media, stream)
      });

      const vf = [
        `scale=${params.analysisWidth}:-2`,
        `scdet=threshold=${params.sceneThreshold}`,
        `freezedetect=n=${params.freezeNoise}:d=${params.freezeMinDuration}`,
        `blackdetect=d=${params.blackMinDuration}:pic_th=${params.blackPicRatio}:pix_th=${params.blackPixelTh}`
      ].join(',');

      const hasValidDur = typeof totalDur === 'number' && Number.isFinite(totalDur) && totalDur > 0;
      const safeTotalDur = hasValidDur ? totalDur : null;

      onProgress?.({
        phase: 'analyzing',
        progressMode: 'indeterminate',
        percent: null,
        currentTimeSeconds: 0,
        totalDurationSeconds: safeTotalDur,
        sourceName: media.name
      });

      const scanRes = await runFfmpegCapture({
        ffmpegBin,
        args: ['-hide_banner', '-i', media.path, '-map', `0:${stream.streamIndex}`, '-an', '-vf', vf, '-f', 'null', '-'],
        onChild: c => { activeChild = c; },
        onStderrTime: sec => {
          if (hasValidDur && Number.isFinite(sec) && sec >= 0) {
            const pct = Math.min(99, Math.max(0, Math.round((sec / totalDur) * 100)));
            onProgress?.({
              phase: 'analyzing',
              progressMode: 'determinate',
              percent: pct,
              currentTimeSeconds: roundSec(sec),
              totalDurationSeconds: totalDur,
              sourceName: media.name
            });
          }
        }
      });

      if (aborted) throw new VisualIntelError('Visual intelligence cancelled by user.', 499, 'ABORTED');
      if (scanRes.exitCode !== 0) {
        perSourceErrors.push(`${media.name} #${stream.streamIndex}: FFmpeg visual scan exited with code ${scanRes.exitCode}.`);
        continue;
      }

      const rawEvents = parseVisualFilterOutput(scanRes.stderr, {
        sourceId: media.id,
        streamId: stream.id,
        streamIndex: stream.streamIndex,
        totalDurationSeconds: totalDur,
        syncMapping,
        params
      });
      // Give globally unique IDs across multiple video sources
      const streamEvents = rawEvents.map(ev => ({
        ...ev,
        id: `vis-${String(allEvents.length + rawEvents.indexOf(ev) + 1).padStart(4, '0')}`
      }));
      allEvents.push(...streamEvents);

      if (runLocalized) {
        try {
          const locRes = await runLocalizedActivityScan({
            media,
            stream,
            syncMapping,
            rawParams: locParams,
            signal,
            onChild: c => { activeChild = c; },
            ffmpegBin
          });
          if (aborted) throw new VisualIntelError('Visual intelligence cancelled by user.', 499, 'ABORTED');
          const offsetIdx = allLocalizedIntervals.length;
          allLocalizedIntervals.push(
            ...locRes.intervals.map((iv, idx) => ({
              ...iv,
              id: `lact-${String(offsetIdx + idx + 1).padStart(4, '0')}`
            }))
          );
          allLocalizedDiagnostics.push(locRes.diagnostics);
          localizedSuccessCount++;
        } catch (err) {
          if (aborted || err?.code === 'ABORTED') throw err;
          localizedErrors.push(`${media.name} #${stream.streamIndex}: ${err.message}`);
        }
      }

      if (extractKeyframes) {
        const targets = selectKeyframeTargets(streamEvents, totalDur, params);
        if (targets.length > 0) {
          const safeTag = `${media.id.slice(0, 8)}-s${stream.streamIndex}`;
          const sourceStageDir = path.join(tempStagingDir, safeTag);
          const sourceFinalDir = path.join(framesRoot, safeTag);
          await fs.mkdir(sourceStageDir, { recursive: true });
          const offset = syncMapping.aligned ? syncMapping.offsetSeconds : null;

          for (let k = 0; k < targets.length; k++) {
            if (aborted || signal?.aborted) throw new VisualIntelError('Visual intelligence cancelled by user.', 499, 'ABORTED');
            const target = targets[k];
            const fname = `kf-${String(k + 1).padStart(4, '0')}.jpg`;
            const stageFile = path.join(sourceStageDir, fname);
            const finalFile = path.join(sourceFinalDir, fname);

            if (k === 0) {
              onProgress?.({
                phase: 'keyframes',
                progressMode: 'indeterminate',
                percent: null,
                currentTimeSeconds: target.sourceTimeSeconds,
                totalDurationSeconds: safeTotalDur,
                sourceName: media.name
              });
            }

            const kfRes = await runFfmpegCapture({
              ffmpegBin,
              args: [
                '-y', '-hide_banner', '-loglevel', 'error',
                '-ss', String(target.sourceTimeSeconds),
                '-i', media.path,
                '-map', `0:${stream.streamIndex}`,
                '-frames:v', '1',
                '-vf', `scale=${params.keyframeWidth}:-2`,
                '-q:v', String(params.keyframeQuality),
                stageFile
              ],
              onChild: c => { activeChild = c; }
            });
            if (aborted) throw new VisualIntelError('Visual intelligence cancelled by user.', 499, 'ABORTED');
            if (kfRes.exitCode === 0) {
              const st = await fs.stat(stageFile).catch(() => null);
              if (st && st.size > 0) {
                allKeyframes.push({
                  id: `kf-${String(allKeyframes.length + 1).padStart(4, '0')}`,
                  sourceId: media.id,
                  streamId: stream.id,
                  streamIndex: stream.streamIndex,
                  path: finalFile,
                  relativePath: path.posix.join('intelligence-frames', safeTag, fname),
                  reason: target.reason,
                  sourceTimeSeconds: target.sourceTimeSeconds,
                  timelineTimeSeconds: offset !== null ? roundSec(target.sourceTimeSeconds + offset) : null,
                  width: params.keyframeWidth,
                  sizeBytes: st.size,
                  score: target.score
                });
              }
            }

            onProgress?.({
              phase: 'keyframes',
              progressMode: 'determinate',
              percent: Math.min(99, Math.round(((k + 1) / targets.length) * 100)),
              currentTimeSeconds: target.sourceTimeSeconds,
              totalDurationSeconds: safeTotalDur,
              sourceName: media.name
            });
          }

          // Replace previous frames for this stream atomically
          await fs.rm(sourceFinalDir, { recursive: true, force: true }).catch(() => {});
          await fs.mkdir(framesRoot, { recursive: true });
          await fs.rename(sourceStageDir, sourceFinalDir);
        }
      }
    }

    const overallStatus =
      analyzedSources.length === 0 || (perSourceErrors.length === selected.length)
        ? 'failed'
        : perSourceErrors.length > 0
          ? 'partial'
          : 'complete';

    const preservedLocalized = baseDoc?.visualAnalysis?.localizedActivity;
    const localizedActivity = runLocalized
      ? {
          status:
            analyzedSources.length === 0 || (localizedSuccessCount === 0 && localizedErrors.length > 0)
              ? 'failed'
              : localizedErrors.length > 0
                ? 'partial'
                : 'complete',
          parameters: locParams,
          intervals: allLocalizedIntervals,
          diagnostics: allLocalizedDiagnostics,
          error: localizedErrors.length > 0 ? localizedErrors.join(' | ') : null
        }
      : preservedLocalized && Array.isArray(preservedLocalized.intervals) && preservedLocalized.intervals.length > 0
        ? { ...preservedLocalized, preservedFromPriorRun: true }
        : {
            status: 'disabled',
            parameters: locParams,
            intervals: [],
            diagnostics: [],
            error: null
          };

    const visualAnalysis = {
      status: overallStatus,
      analyzedAt: new Date().toISOString(),
      parameters: params,
      includeSecondary: Boolean(includeSecondary),
      sources: analyzedSources,
      events: allEvents,
      keyframes: allKeyframes,
      localizedActivity,
      error: perSourceErrors.length > 0 ? perSourceErrors.join(' | ') : null,
      stale: false,
      staleReason: null
    };

    const merged = {
      ...baseDoc,
      schemaVersion: baseDoc.schemaVersion || INTELLIGENCE_SCHEMA_VERSION,
      projectId: project.id,
      visualAnalysis,
      updatedAt: new Date().toISOString()
    };

    await saveProjectIntelligence(workspaceDir, project.id, merged);
    if (overallStatus !== 'failed') {
      onProgress?.({
        phase: 'complete',
        progressMode: 'determinate',
        percent: 100,
        currentTimeSeconds: 0,
        totalDurationSeconds: null,
        sourceName: analyzedSources.length === 1 ? analyzedSources[0].mediaName : null
      });
    }
    return merged;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    activeChild = null;
    await fs.rm(tempStagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

function runFfmpegCapture({ ffmpegBin, args, onChild, onStderrTime, timeoutMs = VISUAL_INTEL_LIMITS.ffmpegValidationTimeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    onChild?.(child);
    let stderr = '';
    const MAX_STDERR = VISUAL_INTEL_LIMITS.maxStderrCaptureBytes;
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          void terminateChildProcess(child).finally(() =>
            reject(new VisualIntelError(`FFmpeg visual analysis timed out after ${Math.round(timeoutMs / 1000)}s.`, 504, 'FFMPEG_TIMEOUT'))
          );
        }, timeoutMs)
      : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < MAX_STDERR) stderr += chunk.slice(0, MAX_STDERR - stderr.length);
      if (onStderrTime) {
        const matches = chunk.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g);
        if (matches && matches.length > 0) {
          const last = matches[matches.length - 1];
          const m = last.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (m) {
            const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
            if (Number.isFinite(sec)) onStderrTime(sec);
          }
        }
      }
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new VisualIntelError(`Unable to start ffmpeg: ${err.message}`, 500, 'FFMPEG_SPAWN_ERROR'));
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code, stderr });
    });
  });
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}
