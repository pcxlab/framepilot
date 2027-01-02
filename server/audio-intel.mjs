import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveResourceLimits, terminateChildProcess } from './process-utils.mjs';
import {
  INTELLIGENCE_SCHEMA_VERSION,
  extractStreamSyncMapping,
  intelligenceFilePath,
  saveProjectIntelligence
} from './intelligence-store.mjs';

export {
  INTELLIGENCE_SCHEMA_VERSION,
  extractStreamSyncMapping,
  intelligenceFilePath,
  saveProjectIntelligence
};

const AUDIO_INTEL_LIMITS = resolveResourceLimits();

export const DEFAULT_WHISPER_MODEL_FILE = 'ggml-base.en.bin';
export const SILENCE_DETECTION_FEATURE_ID = 'silence-detection';
export const WHISPER_TRANSCRIPTION_FEATURE_ID = 'whisper-transcription';

/**
 * Evaluates whether a configured local Whisper model file and language setting
 * are compatible. Automatic spoken-language detection is not currently supported.
 */
export function assessWhisperLanguageCompatibility({ modelFile = null, language = 'en' } = {}) {
  const baseName = typeof modelFile === 'string' && modelFile.trim() ? path.basename(modelFile.trim()) : null;
  const normalizedLang = typeof language === 'string' && language.trim() ? language.trim().toLowerCase() : 'en';
  if (!baseName) {
    return {
      status: 'unknown',
      englishOnlyModel: null,
      configuredLanguage: normalizedLang,
      modelFile: null,
      autoLanguageDetectionSupported: false,
      reliableForSemanticEvidence: false,
      warning: 'Whisper model/language compatibility metadata is unavailable.'
    };
  }
  const englishOnlyModel = /\.en(?:\.[^.]+)*$/i.test(baseName);
  const isEnglishRequested = normalizedLang === 'en' || normalizedLang === 'english';

  if (englishOnlyModel && !isEnglishRequested) {
    return {
      status: 'mismatch',
      englishOnlyModel: true,
      configuredLanguage: normalizedLang,
      modelFile: baseName,
      autoLanguageDetectionSupported: false,
      reliableForSemanticEvidence: false,
      warning: `Model "${baseName}" is English-only and cannot reliably transcribe language "${normalizedLang}". Use a multilingual local Whisper model (e.g., ggml-base.bin) or switch language to "en" for English recordings.`
    };
  }

  if (englishOnlyModel) {
    return {
      status: 'english_only_unverified',
      englishOnlyModel: true,
      configuredLanguage: normalizedLang,
      modelFile: baseName,
      autoLanguageDetectionSupported: false,
      reliableForSemanticEvidence: false,
      warning: `English-only model (${baseName}) is configured with language="${normalizedLang}". Automatic language detection is unavailable; non-English or mixed-language (e.g., Hinglish) speech may produce unreliable English hallucinations.`
    };
  }

  return {
    status: 'multilingual_configured',
    englishOnlyModel: false,
    configuredLanguage: normalizedLang,
    modelFile: baseName,
    autoLanguageDetectionSupported: false,
    reliableForSemanticEvidence: true,
    warning: null
  };
}

/**
 * Backward-compatible project-level enablement check for optional editorial silence detection.
 * Missing `project.features` or missing key defaults to `true` (preserves legacy behavior).
 * Does NOT affect the core post-render FFmpeg silence-integrity scan in `execution-orchestrator.mjs`.
 */
export function isSilenceDetectionEnabled(project) {
  if (!project || typeof project !== 'object') return true;
  if (project.features && typeof project.features === 'object' && typeof project.features[SILENCE_DETECTION_FEATURE_ID] === 'boolean') {
    return project.features[SILENCE_DETECTION_FEATURE_ID];
  }
  return true;
}

/**
 * Backward-compatible project-level enablement check for optional local Whisper transcription.
 * Missing `project.features` or missing key defaults to `true` (preserves legacy behavior).
 */
export function isWhisperTranscriptionEnabled(project) {
  if (!project || typeof project !== 'object') return true;
  if (project.features && typeof project.features === 'object' && typeof project.features[WHISPER_TRANSCRIPTION_FEATURE_ID] === 'boolean') {
    return project.features[WHISPER_TRANSCRIPTION_FEATURE_ID];
  }
  return true;
}

export class AudioIntelError extends Error {
  constructor(message, statusCode = 400, code = 'AUDIO_INTEL_ERROR') {
    super(message);
    this.name = 'AudioIntelError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function resolveDefaultModelsDir() {
  if (process.env.FRAMEPILOT_MODELS_DIR) {
    return path.resolve(process.env.FRAMEPILOT_MODELS_DIR);
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'FramePilot', 'models');
  }
  return path.join(os.homedir(), '.local', 'share', 'FramePilot', 'models');
}

export function resolveWhisperModelPath(customPath = null) {
  if (typeof customPath === 'string' && customPath.trim()) {
    return path.resolve(customPath.trim());
  }
  if (typeof process.env.WHISPER_MODEL_PATH === 'string' && process.env.WHISPER_MODEL_PATH.trim()) {
    return path.resolve(process.env.WHISPER_MODEL_PATH.trim());
  }
  return path.join(resolveDefaultModelsDir(), DEFAULT_WHISPER_MODEL_FILE);
}

/**
 * Selects the best enabled audio stream for transcription/silence analysis:
 * 1. Explicit sync reference, if enabled and audio.
 * 2. Primary enabled Audio source.
 * 3. Any other enabled audio stream (preferring category === 'audio').
 * Returns null cleanly for video-only projects.
 */
export function selectAnalysisAudioSource(project) {
  const candidates = [];
  for (const media of project?.media ?? []) {
    for (const stream of media.streams ?? []) {
      if (stream.enabled !== false && stream.type === 'audio') {
        candidates.push({ media, stream });
      }
    }
  }
  if (candidates.length === 0) return null;

  const explicitRef = candidates.find(c => c.stream.syncReference === true);
  if (explicitRef) return { ...explicitRef, selectionReason: 'explicit-sync-reference' };

  const primaryAudio = candidates.find(c => c.stream.category === 'audio' && c.stream.priority === 'primary');
  if (primaryAudio) return { ...primaryAudio, selectionReason: 'primary-audio' };

  const categorizedAudio = candidates.find(c => c.stream.category === 'audio');
  if (categorizedAudio) return { ...categorizedAudio, selectionReason: 'categorized-audio-fallback' };

  return { ...candidates[0], selectionReason: 'first-enabled-audio-fallback' };
}

export function computeAudioSourceFingerprint(media, stream) {
  const payload = {
    mediaId: media.id,
    mediaPath: media.path ?? null,
    sizeBytes: media.sizeBytes ?? null,
    streamId: stream.id,
    streamIndex: stream.streamIndex,
    durationSeconds: stream.durationSeconds ?? media.durationSeconds ?? null,
    enabled: stream.enabled !== false,
    category: stream.category ?? null,
    priority: stream.priority ?? null,
    syncReference: Boolean(stream.syncReference)
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/**
 * Parses FFmpeg 9.0.2 whisper filter NDJSON output (one JSON object per line with `start`/`end` in ms).
 * Preserves immutable source timestamps and projects timeline timestamps using syncMapping.
 * Note: FFmpeg 9.0.2 whisper filter emits segment-level timestamps only (word-level arrays are not produced).
 */
export function parseWhisperNdjson(rawText, { sourceId, streamId, syncMapping = null, maxDurationSeconds = null } = {}) {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    return { segments: [], wordTimestampsSupported: false };
  }

  let rawEntries = [];
  const trimmed = rawText.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) rawEntries = parsed;
    } catch {
      rawEntries = [];
    }
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean) continue;
      try {
        const obj = JSON.parse(clean);
        if (obj && typeof obj === 'object') rawEntries.push(obj);
      } catch {
        // Ignore malformed partial line safely
      }
    }
  }

  const offset = syncMapping?.aligned ? syncMapping.offsetSeconds : null;
  const hasWordArray = rawEntries.some(e => Array.isArray(e.words) && e.words.length > 0);
  const segments = [];

  for (const entry of rawEntries) {
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!text) continue;
    if (
      entry.start == null || entry.end == null ||
      typeof entry.start === 'boolean' || typeof entry.end === 'boolean' ||
      String(entry.start).trim() === '' || String(entry.end).trim() === ''
    ) {
      continue;
    }
    const startMs = Number(entry.start);
    const endMs = Number(entry.end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;

    let srcStart = roundSec(Math.max(0, startMs / 1000));
    let srcEnd = roundSec(Math.max(srcStart, endMs / 1000));
    if (typeof maxDurationSeconds === 'number' && maxDurationSeconds > 0) {
      const clampedMax = roundSec(maxDurationSeconds);
      if (srcStart >= clampedMax) continue;
      srcEnd = Math.min(srcEnd, clampedMax);
    }
    if (srcEnd <= srcStart) continue;

    const seg = {
      id: `tr-${String(segments.length + 1).padStart(4, '0')}`,
      sourceId,
      streamId,
      text,
      sourceStartSeconds: srcStart,
      sourceEndSeconds: srcEnd,
      durationSeconds: roundSec(Math.max(0, srcEnd - srcStart)),
      timelineStartSeconds: offset !== null ? roundSec(srcStart + offset) : null,
      timelineEndSeconds: offset !== null ? roundSec(srcEnd + offset) : null
    };
    if (Array.isArray(entry.words) && entry.words.length > 0) {
      seg.words = entry.words
        .map(w => {
          if (
            w?.start == null || w?.end == null ||
            typeof w.start === 'boolean' || typeof w.end === 'boolean' ||
            String(w.start).trim() === '' || String(w.end).trim() === ''
          ) {
            return null;
          }
          const wStart = Number(w.start);
          const wEnd = Number(w.end);
          if (!Number.isFinite(wStart) || !Number.isFinite(wEnd) || wEnd < wStart) return null;
          const ws = roundSec(Math.max(0, wStart / 1000));
          const we = roundSec(Math.max(ws, wEnd / 1000));
          return {
            text: String(w.text ?? w.word ?? '').trim(),
            sourceStartSeconds: ws,
            sourceEndSeconds: we,
            timelineStartSeconds: offset !== null ? roundSec(ws + offset) : null,
            timelineEndSeconds: offset !== null ? roundSec(we + offset) : null
          };
        })
        .filter(Boolean);
    }
    segments.push(seg);
  }

  const timestampIssues = [];
  let prevEnd = -1;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (i > 0 && s.sourceStartSeconds < prevEnd - 0.001) {
      timestampIssues.push({
        segmentId: s.id,
        type: 'overlap',
        startSeconds: s.sourceStartSeconds,
        previousEndSeconds: prevEnd,
        overlapSeconds: roundSec(prevEnd - s.sourceStartSeconds)
      });
    }
    prevEnd = Math.max(prevEnd, s.sourceEndSeconds);
  }

  return { segments, wordTimestampsSupported: hasWordArray, timestampIssues };
}

/**
 * Parses FFmpeg `silencedetect` stderr output into normalized pause and complementary speech intervals.
 */
export function parseSilenceDetectOutput(
  stderr,
  { sourceId, streamId, totalDurationSeconds = null, syncMapping = null, minPauseSeconds = 0.25 } = {}
) {
  const offset = syncMapping?.aligned ? syncMapping.offsetSeconds : null;
  const pauses = [];
  let pendingStart = null;

  for (const rawLine of String(stderr ?? '').split(/\r?\n/)) {
    const startMatch = rawLine.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (startMatch) {
      pendingStart = Math.max(0, Number(startMatch[1]));
      continue;
    }
    const endMatch = rawLine.match(/silence_end:\s*(-?\d+(?:\.\d+)?)/);
    if (endMatch) {
      const endSec = Math.max(0, Number(endMatch[1]));
      const startSec = pendingStart !== null ? pendingStart : Math.max(0, endSec - 0);
      pendingStart = null;
      const dur = roundSec(Math.max(0, endSec - startSec));
      if (dur >= minPauseSeconds) {
        pauses.push({
          id: `pause-${String(pauses.length + 1).padStart(4, '0')}`,
          sourceId,
          streamId,
          sourceStartSeconds: roundSec(startSec),
          sourceEndSeconds: roundSec(endSec),
          durationSeconds: dur,
          timelineStartSeconds: offset !== null ? roundSec(startSec + offset) : null,
          timelineEndSeconds: offset !== null ? roundSec(endSec + offset) : null
        });
      }
    }
  }

  // Handle trailing silence running through end of recording
  if (pendingStart !== null && typeof totalDurationSeconds === 'number' && totalDurationSeconds > pendingStart) {
    const dur = roundSec(totalDurationSeconds - pendingStart);
    if (dur >= minPauseSeconds) {
      pauses.push({
        id: `pause-${String(pauses.length + 1).padStart(4, '0')}`,
        sourceId,
        streamId,
        sourceStartSeconds: roundSec(pendingStart),
        sourceEndSeconds: roundSec(totalDurationSeconds),
        durationSeconds: dur,
        timelineStartSeconds: offset !== null ? roundSec(pendingStart + offset) : null,
        timelineEndSeconds: offset !== null ? roundSec(totalDurationSeconds + offset) : null
      });
    }
  }

  // Derive complementary speech intervals inside [0, totalDurationSeconds]
  const speechIntervals = [];
  if (typeof totalDurationSeconds === 'number' && totalDurationSeconds > 0) {
    let cursor = 0;
    for (const p of pauses) {
      if (p.sourceStartSeconds > cursor + 0.05) {
        const sStart = roundSec(cursor);
        const sEnd = roundSec(p.sourceStartSeconds);
        speechIntervals.push({
          id: `speech-${String(speechIntervals.length + 1).padStart(4, '0')}`,
          sourceId,
          streamId,
          sourceStartSeconds: sStart,
          sourceEndSeconds: sEnd,
          durationSeconds: roundSec(sEnd - sStart),
          timelineStartSeconds: offset !== null ? roundSec(sStart + offset) : null,
          timelineEndSeconds: offset !== null ? roundSec(sEnd + offset) : null
        });
      }
      cursor = Math.max(cursor, p.sourceEndSeconds);
    }
    if (cursor < totalDurationSeconds - 0.05) {
      const sStart = roundSec(cursor);
      const sEnd = roundSec(totalDurationSeconds);
      speechIntervals.push({
        id: `speech-${String(speechIntervals.length + 1).padStart(4, '0')}`,
        sourceId,
        streamId,
        sourceStartSeconds: sStart,
        sourceEndSeconds: sEnd,
        durationSeconds: roundSec(sEnd - sStart),
        timelineStartSeconds: offset !== null ? roundSec(sStart + offset) : null,
        timelineEndSeconds: offset !== null ? roundSec(sEnd + offset) : null
      });
    }
  }

  return { pauses, speechIntervals };
}

/**
 * Re-projects immutable source timestamps onto the current project timeline using live sync offsets
 * WITHOUT re-running transcription. Never mutates sourceStartSeconds/sourceEndSeconds.
 */
export function projectIntelligenceToTimeline(intelligence, project) {
  if (!intelligence || typeof intelligence !== 'object') return intelligence;
  const streamId = intelligence.audioSource?.streamId ?? null;
  if (!streamId) return intelligence;

  const mediaId = intelligence.audioSource?.mediaId ?? null;
  const mapping = extractStreamSyncMapping(project, streamId);
  const offset = mapping.aligned ? mapping.offsetSeconds : null;

  const projectInterval = item => {
    const streamMismatch = Boolean(item?.streamId && item.streamId !== streamId);
    const sourceMismatch = Boolean(mediaId && item?.sourceId && item.sourceId !== mediaId);
    const effectiveOffset = streamMismatch || sourceMismatch ? null : offset;
    return {
      ...item,
      timelineStartSeconds: effectiveOffset !== null ? roundSec(item.sourceStartSeconds + effectiveOffset) : null,
      timelineEndSeconds: effectiveOffset !== null ? roundSec(item.sourceEndSeconds + effectiveOffset) : null,
      ...(Array.isArray(item.words)
        ? {
            words: item.words.map(w => ({
              ...w,
              timelineStartSeconds: effectiveOffset !== null ? roundSec(w.sourceStartSeconds + effectiveOffset) : null,
              timelineEndSeconds: effectiveOffset !== null ? roundSec(w.sourceEndSeconds + effectiveOffset) : null
            }))
          }
        : {})
    };
  };

  const staleness = evaluateIntelligenceStaleness(intelligence, project);

  return {
    ...intelligence,
    syncMapping: mapping,
    stale: staleness.stale,
    staleReason: staleness.reason,
    transcription: intelligence.transcription
      ? {
          ...intelligence.transcription,
          segments: (intelligence.transcription.segments ?? []).map(projectInterval)
        }
      : null,
    silence: intelligence.silence
      ? {
          ...intelligence.silence,
          pauses: (intelligence.silence.pauses ?? []).map(projectInterval),
          speechIntervals: (intelligence.silence.speechIntervals ?? []).map(projectInterval)
        }
      : null
  };
}

/**
 * Detects whether the underlying audio source or relevant stream configuration changed.
 * Changing sync offsets does NOT mark transcription stale (timeline projection updates live).
 */
export function evaluateIntelligenceStaleness(intelligence, project) {
  if (!intelligence || !intelligence.audioSource) {
    return { stale: false, reason: null };
  }
  if (intelligence.status === 'no_audio') {
    const current = selectAnalysisAudioSource(project);
    if (current) {
      return { stale: true, reason: 'An enabled audio source is now available; run audio intelligence.' };
    }
    return { stale: false, reason: null };
  }
  const current = selectAnalysisAudioSource(project);
  if (!current) {
    return { stale: true, reason: 'Previously analyzed audio source is no longer enabled or present.' };
  }
  const currentFp = computeAudioSourceFingerprint(current.media, current.stream);
  if (currentFp !== intelligence.audioSource.fingerprint) {
    return {
      stale: true,
      reason:
        current.stream.id !== intelligence.audioSource.streamId
          ? `Preferred audio source changed from ${intelligence.audioSource.mediaName} #${intelligence.audioSource.streamIndex} to ${current.media.name} #${current.stream.streamIndex}.`
          : 'Underlying audio source metadata or configuration changed.'
    };
  }
  return { stale: false, reason: null };
}

export async function loadProjectIntelligence(workspaceDir, project) {
  if (!project?.id) return null;
  const fp = intelligenceFilePath(workspaceDir, project.id);
  try {
    const raw = await fs.readFile(fp, 'utf8');
    const parsed = JSON.parse(raw);
    return projectIntelligenceToTimeline(parsed, project);
  } catch {
    return null;
  }
}

/**
 * Runs local FFmpeg silence detection and built-in whisper.cpp transcription independently,
 * storing results in `workspace/<projectId>/intelligence.json` without touching `project.json`, `edl`, or `sync`.
 */
export async function runAudioIntelligence({
  project,
  workspaceDir,
  modelPath = null,
  language = 'en',
  useGpu = false,
  queueSeconds = 15,
  maxLen = 0,
  silenceNoiseDb = -35,
  silenceMinDuration = 0.35,
  signal = null,
  onProgress = null,
  ffmpegBin = 'ffmpeg',
  skipTranscription = false,
  skipSilence = false
}) {
  if (!project?.id) {
    throw new AudioIntelError('Project ID is required.', 400, 'NO_PROJECT');
  }

  const silenceEnabled = isSilenceDetectionEnabled(project);
  const whisperEnabled = isWhisperTranscriptionEnabled(project);
  const explicitSkipTranscription = Boolean(skipTranscription);
  const explicitSkipSilence = Boolean(skipSilence);
  const shouldSkipSilence = explicitSkipSilence || !silenceEnabled;
  const shouldSkipTranscription = explicitSkipTranscription || !whisperEnabled;

  // Enforce disabled state at the backend/service boundary.
  if (!silenceEnabled && !whisperEnabled) {
    throw new AudioIntelError(
      'Both silence detection and Whisper transcription are disabled for this project.',
      403,
      'FEATURE_DISABLED'
    );
  }
  if (!silenceEnabled && explicitSkipTranscription) {
    throw new AudioIntelError(
      'Silence detection is disabled for this project.',
      403,
      'FEATURE_DISABLED'
    );
  }
  if (!whisperEnabled && explicitSkipSilence) {
    throw new AudioIntelError(
      'Whisper transcription is disabled for this project.',
      403,
      'FEATURE_DISABLED'
    );
  }

  const startedAt = new Date().toISOString();
  const selection = selectAnalysisAudioSource(project);
  const existingIntel = workspaceDir ? await loadProjectIntelligence(workspaceDir, project) : null;
  const preservedSilence =
    shouldSkipSilence && existingIntel?.silence && Array.isArray(existingIntel.silence.pauses) && existingIntel.silence.status === 'ok'
      ? existingIntel.silence
      : null;
  const preservedTranscription =
    shouldSkipTranscription &&
    existingIntel?.transcription &&
    Array.isArray(existingIntel.transcription.segments) &&
    existingIntel.transcription.status === 'ok'
      ? existingIntel.transcription
      : null;
  const preservedModel = preservedTranscription && existingIntel?.model ? existingIntel.model : null;

  // Gracefully handle video-only projects
  if (!selection) {
    const doc = {
      schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
      projectId: project.id,
      status: 'no_audio',
      analyzedAt: startedAt,
      audioSource: null,
      syncMapping: null,
      model: preservedModel ? structuredClone(preservedModel) : null,
      transcription: preservedTranscription
        ? structuredClone(preservedTranscription)
        : {
            status: 'skipped',
            error: null,
            wordTimestampsSupported: false,
            timestampPrecision: null,
            segments: []
          },
      silence: preservedSilence
        ? structuredClone(preservedSilence)
        : {
            status: 'skipped',
            error: null,
            noiseThresholdDb: silenceNoiseDb,
            minDurationSeconds: silenceMinDuration,
            pauses: [],
            speechIntervals: []
          },
      stale: false,
      staleReason: null
    };
    await saveProjectIntelligence(workspaceDir, project.id, doc);
    return doc;
  }

  const { media, stream, selectionReason } = selection;
  if (!media.path) {
    throw new AudioIntelError(`Source file path missing for ${media.name}.`, 400, 'MISSING_MEDIA_PATH');
  }
  try {
    const stat = await fs.stat(media.path);
    if (!stat.isFile() || stat.size <= 0) throw new Error('File is empty or not a regular file.');
  } catch (err) {
    throw new AudioIntelError(`Source file unavailable for ${media.name}: ${err.message}`, 400, 'MISSING_SOURCE_FILE');
  }

  const totalDur = stream.durationSeconds ?? media.durationSeconds ?? null;
  const syncMapping = extractStreamSyncMapping(project, stream.id);
  const resolvedModelPath = resolveWhisperModelPath(modelPath);
  const tempWhisperOut = path.join(workspaceDir, project.id, `.tmp-${randomUUID()}.whisper.json`);

  let activeChild = null;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    if (activeChild) {
      void terminateChildProcess(activeChild);
    }
  };
  if (signal) {
    if (signal.aborted) {
      throw new AudioIntelError('Audio intelligence cancelled before start.', 499, 'ABORTED');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const silenceResult = preservedSilence
    ? structuredClone(preservedSilence)
    : {
        status: shouldSkipSilence ? 'skipped' : 'pending',
        error: null,
        noiseThresholdDb: silenceNoiseDb,
        minDurationSeconds: silenceMinDuration,
        pauses: [],
        speechIntervals: []
      };

  const transcriptionResult = preservedTranscription
    ? structuredClone(preservedTranscription)
    : {
        status: shouldSkipTranscription ? 'skipped' : 'pending',
        error: null,
        wordTimestampsSupported: false,
        timestampPrecision: 'milliseconds (segment-level)',
        segments: []
      };

  try {
    await fs.mkdir(path.join(workspaceDir, project.id), { recursive: true });

    const hasValidDur = typeof totalDur === 'number' && Number.isFinite(totalDur) && totalDur > 0;
    const safeTotalDur = hasValidDur ? totalDur : null;

    // Phase 1: Silence & pause detection (fast, deterministic, independent; skipped when disabled)
    if (!shouldSkipSilence) {
      onProgress?.({
        phase: 'silence',
        progressMode: 'indeterminate',
        percent: null,
        currentTimeSeconds: 0,
        totalDurationSeconds: safeTotalDur,
        sourceName: media.name
      });
      try {
        const silenceRes = await runFfmpegCapture({
          ffmpegBin,
          args: [
            '-hide_banner',
            '-i', media.path,
            '-map', `0:${stream.streamIndex}`,
            '-vn',
            '-af', `silencedetect=n=${silenceNoiseDb}dB:d=${silenceMinDuration}`,
            '-f', 'null', '-'
          ],
          onChild: c => { activeChild = c; },
          onStderrTime: sec => {
            if (hasValidDur && Number.isFinite(sec) && sec >= 0) {
              const pct = Math.min(99, Math.max(0, Math.round((sec / totalDur) * 100)));
              onProgress?.({
                phase: 'silence',
                progressMode: 'determinate',
                percent: pct,
                currentTimeSeconds: roundSec(sec),
                totalDurationSeconds: totalDur,
                sourceName: media.name
              });
            }
          }
        });
        if (aborted) throw new AudioIntelError('Audio intelligence cancelled by user.', 499, 'ABORTED');
        if (silenceRes.exitCode !== 0) {
          silenceResult.status = 'failed';
          silenceResult.error = `FFmpeg silencedetect exited with code ${silenceRes.exitCode}.`;
        } else {
          const parsed = parseSilenceDetectOutput(silenceRes.stderr, {
            sourceId: media.id,
            streamId: stream.id,
            totalDurationSeconds: totalDur,
            syncMapping,
            minPauseSeconds: silenceMinDuration
          });
          silenceResult.status = 'ok';
          silenceResult.pauses = parsed.pauses;
          silenceResult.speechIntervals = parsed.speechIntervals;
        }
      } catch (err) {
        if (aborted || err?.code === 'ABORTED') throw new AudioIntelError('Audio intelligence cancelled by user.', 499, 'ABORTED');
        silenceResult.status = 'failed';
        silenceResult.error = err.message;
      }
    }

    // Phase 2: Built-in FFmpeg whisper.cpp transcription (independent — does not erase silence results on failure)
    const languageCompatibility = assessWhisperLanguageCompatibility({
      modelFile: path.basename(resolvedModelPath),
      language
    });
    if (!shouldSkipTranscription) {
      onProgress?.({
        phase: 'transcribing',
        progressMode: 'indeterminate',
        percent: null,
        currentTimeSeconds: 0,
        totalDurationSeconds: safeTotalDur,
        sourceName: media.name
      });
      try {
        await assertValidModelFile(resolvedModelPath);
        if (languageCompatibility.status === 'mismatch') {
          throw new AudioIntelError(languageCompatibility.warning, 400, 'MODEL_LANGUAGE_MISMATCH');
        }

        const filterParts = [
          `model='${escapeFilterPath(resolvedModelPath)}'`,
          `language=${language}`,
          `use_gpu=${useGpu ? 'true' : 'false'}`,
          `queue=${Math.max(3, Math.round(Number(queueSeconds) || 15))}`,
          `format=json`,
          `destination='${escapeFilterPath(tempWhisperOut)}'`
        ];
        if (maxLen > 0) filterParts.push(`max_len=${Math.round(maxLen)}`);

        const whisperRes = await runFfmpegCapture({
          ffmpegBin,
          args: [
            '-y', '-hide_banner',
            '-i', media.path,
            '-map', `0:${stream.streamIndex}`,
            '-vn',
            '-af', `whisper=${filterParts.join(':')}`,
            '-f', 'null', '-'
          ],
          onChild: c => { activeChild = c; },
          onStderrTime: sec => {
            if (hasValidDur && Number.isFinite(sec) && sec >= 0) {
              const pct = Math.min(99, Math.max(0, Math.round((sec / totalDur) * 100)));
              onProgress?.({
                phase: 'transcribing',
                progressMode: 'determinate',
                percent: pct,
                currentTimeSeconds: roundSec(sec),
                totalDurationSeconds: totalDur,
                sourceName: media.name
              });
            }
          }
        });
        if (aborted) throw new AudioIntelError('Audio intelligence cancelled by user.', 499, 'ABORTED');
        if (whisperRes.exitCode !== 0) {
          transcriptionResult.status = 'failed';
          transcriptionResult.error = `FFmpeg whisper exited with code ${whisperRes.exitCode}: ${whisperRes.stderr.trim().slice(-400)}`;
        } else {
          const rawJson = await fs.readFile(tempWhisperOut, 'utf8').catch(() => '');
          const parsed = parseWhisperNdjson(rawJson, {
            sourceId: media.id,
            streamId: stream.id,
            syncMapping,
            maxDurationSeconds: totalDur
          });
          transcriptionResult.status = 'ok';
          transcriptionResult.segments = parsed.segments;
          transcriptionResult.wordTimestampsSupported = parsed.wordTimestampsSupported;
          transcriptionResult.timestampIssues = parsed.timestampIssues;
          transcriptionResult.languageCompatibility = languageCompatibility;
        }
      } catch (err) {
        if (aborted || err?.code === 'ABORTED') throw new AudioIntelError('Audio intelligence cancelled by user.', 499, 'ABORTED');
        transcriptionResult.status = 'failed';
        transcriptionResult.error = err.message;
        transcriptionResult.languageCompatibility = languageCompatibility;
      }
    }

    const hasValidSilence = silenceResult.status === 'ok';
    const hasValidTranscription = transcriptionResult.status === 'ok';
    const anyFailed = transcriptionResult.status === 'failed' || silenceResult.status === 'failed';
    const anyValid = hasValidSilence || hasValidTranscription;

    const overallStatus =
      anyFailed && !anyValid
        ? 'failed'
        : anyFailed
          ? 'partial'
          : (transcriptionResult.status === 'skipped' || preservedTranscription) &&
              (silenceResult.status === 'skipped' || preservedSilence)
            ? 'skipped'
            : 'complete';

    const doc = {
      schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
      projectId: project.id,
      status: overallStatus,
      analyzedAt: new Date().toISOString(),
      audioSource: {
        mediaId: media.id,
        mediaName: media.name,
        streamId: stream.id,
        streamIndex: stream.streamIndex,
        sourceLabel: stream.sourceLabel ?? null,
        category: stream.category ?? null,
        priority: stream.priority ?? null,
        syncReference: Boolean(stream.syncReference),
        selectionReason,
        durationSeconds: totalDur,
        sampleRate: stream.sampleRate ?? null,
        channels: stream.channels ?? null,
        channelLayout: stream.channelLayout ?? null,
        fingerprint: computeAudioSourceFingerprint(media, stream)
      },
      syncMapping,
      model: shouldSkipTranscription
        ? preservedModel
          ? structuredClone(preservedModel)
          : null
        : {
            engine: 'ffmpeg-whisper.cpp',
            file: path.basename(resolvedModelPath),
            path: resolvedModelPath,
            language,
            useGpu: Boolean(useGpu),
            queueSeconds: Math.max(3, Math.round(Number(queueSeconds) || 15)),
            maxLen: maxLen > 0 ? Math.round(maxLen) : 0
          },
      transcription: transcriptionResult,
      silence: silenceResult,
      ...(transcriptionResult.status === 'failed'
        ? existingIntel?.transcription?.status === 'ok'
          ? {
              lastValidTranscription: {
                analyzedAt: existingIntel.analyzedAt ?? null,
                audioSource: existingIntel.audioSource ?? null,
                model: existingIntel.model ?? null,
                transcription: structuredClone(existingIntel.transcription)
              }
            }
          : existingIntel?.lastValidTranscription
            ? { lastValidTranscription: structuredClone(existingIntel.lastValidTranscription) }
            : {}
        : {}),
      ...(silenceResult.status === 'failed'
        ? existingIntel?.silence?.status === 'ok'
          ? {
              lastValidSilence: {
                analyzedAt: existingIntel.analyzedAt ?? null,
                audioSource: existingIntel.audioSource ?? null,
                silence: structuredClone(existingIntel.silence)
              }
            }
          : existingIntel?.lastValidSilence
            ? { lastValidSilence: structuredClone(existingIntel.lastValidSilence) }
            : {}
        : {}),
      stale: false,
      staleReason: null
    };

    await saveProjectIntelligence(workspaceDir, project.id, doc);
    const allActiveFailed =
      (!shouldSkipSilence || !shouldSkipTranscription) &&
      (shouldSkipSilence || silenceResult.status === 'failed') &&
      (shouldSkipTranscription || transcriptionResult.status === 'failed');
    if (overallStatus !== 'failed' && !allActiveFailed) {
      onProgress?.({
        phase: 'complete',
        progressMode: 'determinate',
        percent: 100,
        currentTimeSeconds: hasValidDur ? totalDur : 0,
        totalDurationSeconds: safeTotalDur,
        sourceName: media.name
      });
    }
    return doc;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    activeChild = null;
    await fs.rm(tempWhisperOut, { force: true }).catch(() => {});
  }
}

export async function assertValidModelFile(modelPath) {
  if (!modelPath || !existsSync(modelPath)) {
    throw new AudioIntelError(
      `Whisper model not found at "${modelPath}". Place ${DEFAULT_WHISPER_MODEL_FILE} in ${resolveDefaultModelsDir()} or set FRAMEPILOT_MODELS_DIR / WHISPER_MODEL_PATH.`,
      400,
      'MODEL_MISSING'
    );
  }
  const stat = await fs.stat(modelPath);
  if (!stat.isFile() || stat.size < 1_000_000) {
    throw new AudioIntelError(
      `Whisper model file at "${modelPath}" appears invalid or truncated (${stat.size} bytes).`,
      400,
      'MODEL_INVALID'
    );
  }
}

function escapeFilterPath(p) {
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\:');
}

function runFfmpegCapture({ ffmpegBin, args, onChild, onStderrTime, timeoutMs = AUDIO_INTEL_LIMITS.ffmpegValidationTimeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    onChild?.(child);
    let stderr = '';
    const MAX_STDERR = AUDIO_INTEL_LIMITS.maxStderrCaptureBytes;
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          void terminateChildProcess(child).finally(() =>
            reject(new AudioIntelError(`FFmpeg audio analysis timed out after ${Math.round(timeoutMs / 1000)}s.`, 504, 'FFMPEG_TIMEOUT'))
          );
        }, timeoutMs)
      : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < MAX_STDERR) {
        stderr += chunk.slice(0, MAX_STDERR - stderr.length);
      }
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
      reject(new AudioIntelError(`Unable to start ffmpeg: ${err.message}`, 500, 'FFMPEG_SPAWN_ERROR'));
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
