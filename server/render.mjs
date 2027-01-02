import { spawn } from 'node:child_process';
import { resolveResourceLimits, runManagedProcess, terminateChildProcess } from './process-utils.mjs';
import { resolveCircularBorderWidthPx, validatePipBorder } from './edl.mjs';

const RENDER_LIMITS = resolveResourceLimits();
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renderGraphicsAssets, resolveGraphicCoords, validateGraphics } from './graphics.mjs';
import {
  buildAssSubtitles,
  escapeFfmpegFilterPath,
  normalizeCaptionStyle,
  resolveSafeGraphicsLayout,
  validateCaptions
} from './captions.mjs';

export const OUTPUT_FORMATS = {
  mp4: {
    id: 'mp4',
    extension: '.mp4',
    muxer: 'mp4',
    mimeType: 'video/mp4',
    kind: 'video'
  },
  wav: {
    id: 'wav',
    extension: '.wav',
    muxer: 'wav',
    mimeType: 'audio/wav',
    kind: 'audio'
  },
  m4a: {
    id: 'm4a',
    extension: '.m4a',
    muxer: 'ipod',
    mimeType: 'audio/mp4',
    kind: 'audio'
  }
};

export const SUPPORTED_AUDIO_BIT_DEPTHS = new Set([16, 24]);

export const DEFAULT_RENDER_OPTIONS = {
  outputFormat: 'mp4',
  audioOnlyExtract: false,
  audioBitDepth: 16,
  normalizeAudio: true,
  targetLufs: -16,
  targetTruePeak: -1.5,
  targetLra: 11,
  videoPreset: 'veryfast',
  videoCrf: 20,
  audioBitrate: '192k'
};

export class RenderError extends Error {
  constructor(message, statusCode = 400, code = 'RENDER_ERROR') {
    super(message);
    this.name = 'RenderError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function normalizeRenderOptions(raw = {}) {
  const rawFormat = raw.outputFormat != null ? String(raw.outputFormat).trim().toLowerCase() : DEFAULT_RENDER_OPTIONS.outputFormat;
  if (!OUTPUT_FORMATS[rawFormat]) {
    throw new RenderError(
      `Unsupported outputFormat "${raw.outputFormat}". Expected one of: ${Object.keys(OUTPUT_FORMATS).join(', ')}.`,
      400,
      'INVALID_OUTPUT_FORMAT'
    );
  }
  const outputFormat = rawFormat;
  const audioOnlyExtract = Boolean(raw.audioOnlyExtract);
  const rawDepth = raw.audioBitDepth != null ? Number(raw.audioBitDepth) : DEFAULT_RENDER_OPTIONS.audioBitDepth;
  if (!SUPPORTED_AUDIO_BIT_DEPTHS.has(rawDepth)) {
    throw new RenderError('audioBitDepth must be 16 or 24 for WAV export.', 400, 'INVALID_OPTIONS');
  }
  const normalizeAudio = raw.normalizeAudio !== false;
  const targetLufs = raw.targetLufs != null ? Number(raw.targetLufs) : DEFAULT_RENDER_OPTIONS.targetLufs;
  const targetTruePeak = raw.targetTruePeak != null ? Number(raw.targetTruePeak) : DEFAULT_RENDER_OPTIONS.targetTruePeak;
  const targetLra = raw.targetLra != null ? Number(raw.targetLra) : DEFAULT_RENDER_OPTIONS.targetLra;

  if (!Number.isFinite(targetLufs) || targetLufs < -36 || targetLufs > -6) {
    throw new RenderError('targetLufs must be between -36 and -6 LUFS.', 400, 'INVALID_OPTIONS');
  }
  if (!Number.isFinite(targetTruePeak) || targetTruePeak < -9 || targetTruePeak > 0) {
    throw new RenderError('targetTruePeak must be between -9 and 0 dBTP.', 400, 'INVALID_OPTIONS');
  }
  if (!Number.isFinite(targetLra) || targetLra < 1 || targetLra > 20) {
    throw new RenderError('targetLra must be between 1 and 20 LU.', 400, 'INVALID_OPTIONS');
  }

  const allowedPresets = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']);
  const videoPreset = allowedPresets.has(raw.videoPreset) ? raw.videoPreset : DEFAULT_RENDER_OPTIONS.videoPreset;
  const videoCrf =
    raw.videoCrf != null && Number.isFinite(Number(raw.videoCrf))
      ? Math.max(14, Math.min(30, Math.round(Number(raw.videoCrf))))
      : DEFAULT_RENDER_OPTIONS.videoCrf;

  return {
    outputFormat,
    audioOnlyExtract,
    audioBitDepth: rawDepth,
    normalizeAudio,
    targetLufs,
    targetTruePeak,
    targetLra,
    videoPreset,
    videoCrf,
    audioBitrate: typeof raw.audioBitrate === 'string' && /^\d+k$/.test(raw.audioBitrate)
      ? raw.audioBitrate
      : DEFAULT_RENDER_OPTIONS.audioBitrate
  };
}

/**
 * Checks whether an EDL contains visual composition elements (base video, presenter PiP, graphics, or captions).
 */
export function edlHasVisualComposition(edl) {
  const segs = Array.isArray(edl?.segments) ? edl.segments : [];
  if (segs.some(s => Boolean(s.video) || Boolean(s.presenter?.visible))) return true;
  if (Array.isArray(edl?.graphics) && edl.graphics.length > 0) return true;
  if (Array.isArray(edl?.captions) && edl.captions.length > 0) return true;
  return false;
}

/**
 * Validates that a requested outputFormat is compatible with the EDL's actual streams.
 * Prevents silently discarding video from audiovisual compositions.
 */
export function validateOutputFormatForEdl(edl, rawOptions = {}) {
  const options = normalizeRenderOptions(rawOptions);
  const spec = OUTPUT_FORMATS[options.outputFormat];
  const hasVisual = edlHasVisualComposition(edl);
  const hasAudio = (edl?.segments ?? []).some(s => s.audio && !s.audio.muted && s.audio.mediaId);

  if (spec.kind === 'audio') {
    if (!hasAudio) {
      throw new RenderError(
        `Cannot export ${spec.id.toUpperCase()}: EDL contains no active non-muted audio stream.`,
        400,
        'NO_AUDIO_STREAM'
      );
    }
    if (hasVisual && !options.audioOnlyExtract) {
      throw new RenderError(
        `Output format "${spec.id}" is audio-only, but EDL v${edl.version} contains video/visual composition. Use "mp4" or pass audioOnlyExtract: true to explicitly extract audio only.`,
        400,
        'INCOMPATIBLE_OUTPUT_FORMAT'
      );
    }
  }
  return { options, spec, hasVisual, hasAudio };
}

/**
 * Validates that a project's approved EDL and referenced local source media are ready to render.
 * Never modifies the EDL, sync records, or source media.
 */
export async function validateRenderReadiness(project) {
  const edl = project?.edl;
  if (!edl) {
    throw new RenderError('No EDL exists for this project. Generate and approve an EDL first.', 400, 'NO_EDL');
  }
  if (edl.approval?.status !== 'approved') {
    throw new RenderError(
      `EDL v${edl.version} is not approved (status: ${edl.approval?.status ?? 'pending'}). Approve the EDL before rendering.`,
      409,
      'EDL_NOT_APPROVED'
    );
  }
  if (edl.stale) {
    throw new RenderError(
      `EDL v${edl.version} is stale: ${edl.staleReason ?? 'regenerate and re-approve before rendering.'}`,
      409,
      'EDL_STALE'
    );
  }
  if (!edl.validation?.valid) {
    throw new RenderError(
      `EDL v${edl.version} failed schema validation: ${(edl.validation?.errors ?? []).join('; ')}`,
      400,
      'EDL_INVALID'
    );
  }
  if (!Array.isArray(edl.segments) || edl.segments.length === 0) {
    throw new RenderError('Approved EDL contains no timeline segments to render.', 400, 'NO_SEGMENTS');
  }
  if (!edl.totalDurationSeconds || edl.totalDurationSeconds <= 0) {
    throw new RenderError('Approved EDL has invalid total duration.', 400, 'INVALID_DURATION');
  }

  const mediaById = new Map((project.media ?? []).map(m => [m.id, m]));
  const checkedMedia = new Map();

  const ensureMedia = async (mediaId, label) => {
    const media = mediaById.get(mediaId);
    if (!media || !media.path) {
      throw new RenderError(`Referenced ${label} media (${mediaId}) is missing from project.`, 400, 'MISSING_MEDIA');
    }
    if (!checkedMedia.has(mediaId)) {
      try {
        const stat = await fs.stat(media.path);
        if (!stat.isFile() || stat.size <= 0) {
          throw new Error('File is empty or not a regular file.');
        }
        checkedMedia.set(mediaId, media);
      } catch (err) {
        throw new RenderError(
          `Source file unavailable for ${media.name}: ${err.message}`,
          400,
          'MISSING_SOURCE_FILE'
        );
      }
    }
    return media;
  };

  let prevOut = -Infinity;
  const sortedSegs = [...edl.segments].sort((a, b) => a.timelineIn - b.timelineIn);
  for (const seg of sortedSegs) {
    if (
      typeof seg.timelineIn !== 'number' ||
      typeof seg.timelineOut !== 'number' ||
      !Number.isFinite(seg.timelineIn) ||
      !Number.isFinite(seg.timelineOut) ||
      seg.timelineOut <= seg.timelineIn
    ) {
      throw new RenderError(`Segment ${seg.id} has an invalid timeline range (${seg.timelineIn} → ${seg.timelineOut}).`, 400, 'INVALID_SEGMENT_RANGE');
    }
    if (seg.timelineIn < prevOut - 0.005) {
      throw new RenderError(`Segment ${seg.id} overlaps the preceding segment on the timeline.`, 400, 'OVERLAPPING_SEGMENT');
    }
    prevOut = seg.timelineOut;

    if (seg.video) await ensureMedia(seg.video.mediaId, `video (${seg.id})`);
    if (seg.presenter?.visible) await ensureMedia(seg.presenter.mediaId, `presenter (${seg.id})`);
    if (seg.audio && !seg.audio.muted && seg.audio.mediaId) {
      await ensureMedia(seg.audio.mediaId, `audio (${seg.id})`);
    }
  }

  if (edl.graphics !== undefined) {
    const gfxCheck = validateGraphics(edl.graphics, edl.totalDurationSeconds);
    if (!gfxCheck.valid) {
      throw new RenderError(`Invalid EDL graphics: ${gfxCheck.errors.join('; ')}`, 400, 'INVALID_GRAPHICS');
    }
  }

  if (edl.captions !== undefined) {
    const capCheck = validateCaptions(edl.captions, edl.totalDurationSeconds);
    if (!capCheck.valid) {
      throw new RenderError(`Invalid EDL captions: ${capCheck.errors.join('; ')}`, 400, 'INVALID_CAPTIONS');
    }
  }

  return { edl, mediaById };
}

/**
 * Pure, deterministic builder that compiles an approved EDL into FFmpeg inputs,
 * filter graph, and encoding arguments. Exported for unit testing.
 */
export function buildRenderPlan(project, rawOptions = {}, { outputPath, maskPath = null, graphicAssets = [], captionAssPath = null } = {}) {
  const edl = project.edl;
  const { options, spec } = validateOutputFormatForEdl(edl, rawOptions);
  const mediaById = new Map((project.media ?? []).map(m => [m.id, m]));

  const outW = edl.output.width || 1920;
  const outH = edl.output.height || 1080;
  const fps = edl.output.frameRate || 30;
  const totalDur = edl.totalDurationSeconds;
  const audioRate = edl.output.audioSampleRate || 48000;
  const audioCh = edl.output.audioChannels || 1;
  const audioLayout = edl.output.audioChannelLayout || (audioCh === 1 ? 'mono' : 'stereo');

  const orderedSegments = [...edl.segments].sort((a, b) => a.timelineIn - b.timelineIn);

  if (spec.kind === 'audio') {
    return buildAudioOnlyRenderPlan({
      orderedSegments,
      mediaById,
      options,
      spec,
      outputPath,
      totalDur,
      audioRate,
      audioCh,
      audioLayout
    });
  }
  const videoStreamIds = new Set(orderedSegments.map(s => s.video?.streamId).filter(Boolean));
  const audioStreamIds = new Set(orderedSegments.filter(s => s.audio && !s.audio.muted && s.audio.mediaId).map(s => s.audio.streamId));
  const hasGapSegment = orderedSegments.some(s => !s.video);
  const hasAudioGaps =
    orderedSegments.some(s => !s.audio || s.audio.muted || !s.audio.mediaId) && audioStreamIds.size > 0;
  const hasNonContinuousAudio = (() => {
    if (audioStreamIds.size !== 1 || hasAudioGaps) return false;
    for (let i = 1; i < orderedSegments.length; i++) {
      const prev = orderedSegments[i - 1].audio;
      const cur = orderedSegments[i].audio;
      if (prev.gainDb !== cur.gainDb) return true;
      if (prev.sourceOut != null && cur.sourceIn != null && Math.abs(cur.sourceIn - prev.sourceOut) > 0.05) {
        return true;
      }
    }
    return false;
  })();

  const hasRepeatedVideoUse = (() => {
    const seen = new Set();
    for (const seg of orderedSegments) {
      if (seg.presenter?.visible) {
        const key = `${seg.presenter.mediaId}:${seg.presenter.streamIndex}`;
        if (seen.has(key)) return true;
        seen.add(key);
      }
    }
    if (videoStreamIds.size === 1) {
      const baseV = orderedSegments.find(s => s.video)?.video;
      if (baseV && seen.has(`${baseV.mediaId}:${baseV.streamIndex}`)) return true;
    }
    return false;
  })();

  const useMultiSegment =
    videoStreamIds.size > 1 ||
    hasGapSegment ||
    hasRepeatedVideoUse ||
    audioStreamIds.size > 1 ||
    hasAudioGaps ||
    hasNonContinuousAudio;

  if (useMultiSegment) {
    return buildMultiSegmentRenderPlan({
      orderedSegments,
      mediaById,
      options,
      outputPath,
      maskPath,
      graphicAssets,
      captionAssPath,
      edl,
      outW,
      outH,
      fps,
      totalDur,
      audioRate,
      audioCh,
      audioLayout
    });
  }

  const baseVideoSeg = orderedSegments.find(s => s.video) ?? null;
  const baseAudioSeg = orderedSegments.find(s => s.audio && !s.audio.muted && s.audio.mediaId) ?? null;
  if (!baseVideoSeg) {
    throw new RenderError('Approved EDL has no base video stream to render.', 400, 'NO_VIDEO_BASE');
  }

  const baseMedia = mediaById.get(baseVideoSeg.video.mediaId);
  if (!baseMedia?.path) {
    throw new RenderError('Base video media file not found.', 400, 'MISSING_MEDIA');
  }

  const inputs = [baseMedia.path];
  const inputIndexByMediaId = new Map([[baseMedia.id, 0]]);
  const getInputIndex = mediaId => {
    if (inputIndexByMediaId.has(mediaId)) return inputIndexByMediaId.get(mediaId);
    const m = mediaById.get(mediaId);
    if (!m?.path) throw new RenderError(`Media file missing for ${mediaId}.`, 400, 'MISSING_MEDIA');
    const idx = inputs.length;
    inputs.push(m.path);
    inputIndexByMediaId.set(mediaId, idx);
    return idx;
  };

  // Honor segment scaleMode ('cover' crops cleanly without letterboxing; 'contain' preserves full frame with pad)
  const baseSrcIn = roundSec(baseVideoSeg.video.sourceIn ?? 0);
  const baseSrcOut = roundSec(
    baseVideoSeg.video.sourceOut != null && baseVideoSeg.video.sourceOut > baseSrcIn
      ? baseVideoSeg.video.sourceOut
      : baseSrcIn + totalDur
  );
  const baseScaleFilter =
    baseVideoSeg.video.scaleMode === 'cover'
      ? `scale=${outW}:${outH}:force_original_aspect_ratio=increase:out_range=tv:out_color_matrix=bt709,crop=${outW}:${outH}`
      : `scale=${outW}:${outH}:force_original_aspect_ratio=decrease:out_range=tv:out_color_matrix=bt709,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black`;
  const baseTrimFilter = baseSrcIn > 0 ? `trim=${baseSrcIn}:${baseSrcOut},setpts=PTS-STARTPTS,` : '';
  const baseEndTrim = baseSrcIn > 0 ? `,trim=0:${totalDur},setpts=PTS-STARTPTS` : `,trim=0:${totalDur},setpts=PTS-STARTPTS`;

  // Standard tv-range BT.709 yuv420p output normalization for universal compatibility
  const filterParts = [
    `[0:${baseVideoSeg.video.streamIndex}]${baseTrimFilter}${baseScaleFilter},setsar=1,fps=${fps},format=yuv420p,tpad=stop_mode=clone:stop_duration=0.25${baseEndTrim}[base0]`
  ];

  const {
    videoLabel: postPipLabel,
    masks,
    maskConfig,
    presenterLayouts
  } = appendPresenterPipOverlays({
    orderedSegments,
    baseVideoLabel: 'base0',
    filterParts,
    inputs,
    getInputIndex,
    maskPath,
    outW,
    outH,
    fps
  });

  const { videoLabel: currentVideoLabel, layoutAdjustments, layoutWarnings } = appendGraphicOverlays({
    graphicAssets,
    edl,
    baseVideoLabel: postPipLabel,
    filterParts,
    inputEntries: inputs
  });

  const postCapLabel = appendCaptionBurnIn({
    captionAssPath,
    baseVideoLabel: currentVideoLabel,
    filterParts
  });

  // Enforce standard yuv420p tv-range right before encoding
  filterParts.push(`[${postCapLabel}]format=yuv420p[vout]`);

  let hasAudio = false;
  if (baseAudioSeg) {
    const aIdx = getInputIndex(baseAudioSeg.audio.mediaId);
    const aSrcIn = roundSec(baseAudioSeg.audio.sourceIn ?? 0);
    const aSrcOut = roundSec(
      baseAudioSeg.audio.sourceOut != null && baseAudioSeg.audio.sourceOut > aSrcIn
        ? baseAudioSeg.audio.sourceOut
        : aSrcIn + totalDur
    );
    const loudnorm = options.normalizeAudio
      ? `,loudnorm=I=${options.targetLufs}:TP=${options.targetTruePeak}:LRA=${options.targetLra},aresample=${audioRate}`
      : '';
    const gainFilter =
      typeof baseAudioSeg.audio.gainDb === 'number' && baseAudioSeg.audio.gainDb !== 0
        ? `,volume=${baseAudioSeg.audio.gainDb}dB`
        : '';
    const aTrimExpr = aSrcIn > 0 ? `atrim=${aSrcIn}:${aSrcOut}` : `atrim=0:${totalDur}`;
    filterParts.push(
      `[${aIdx}:${baseAudioSeg.audio.streamIndex}]${aTrimExpr},asetpts=PTS-STARTPTS,aresample=${audioRate}${gainFilter}${loudnorm},aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[aout]`
    );
    hasAudio = true;
  }

  return finalizeRenderPlan({
    inputs,
    filterParts,
    masks,
    maskConfig,
    presenterLayouts,
    layoutAdjustments,
    layoutWarnings,
    compositionMode: 'continuous-base',
    options,
    hasAudio,
    totalDur,
    edl,
    outW,
    outH,
    fps,
    audioRate,
    audioCh,
    audioLayout,
    outputPath
  });
}

function buildAudioOnlyRenderPlan({
  orderedSegments,
  mediaById,
  options,
  spec,
  outputPath,
  totalDur,
  audioRate,
  audioCh,
  audioLayout
}) {
  const inputs = [];
  const inputIndexByMediaId = new Map();
  const getInputIndex = mediaId => {
    if (inputIndexByMediaId.has(mediaId)) return inputIndexByMediaId.get(mediaId);
    const m = mediaById.get(mediaId);
    if (!m?.path) throw new RenderError(`Media file missing for ${mediaId}.`, 400, 'MISSING_MEDIA');
    const idx = inputs.length;
    inputs.push(m.path);
    inputIndexByMediaId.set(mediaId, idx);
    return idx;
  };

  const audioSpans = mergeContiguousAudioSpans(orderedSegments);
  if (!audioSpans.some(s => !s.muted && s.mediaId)) {
    throw new RenderError('Approved EDL has no active audio stream to export.', 400, 'NO_AUDIO_STREAM');
  }

  const audioUseCounts = new Map();
  for (const span of audioSpans) {
    if (!span.muted && span.mediaId) {
      const idx = getInputIndex(span.mediaId);
      const key = `${idx}:${span.streamIndex}`;
      audioUseCounts.set(key, (audioUseCounts.get(key) ?? 0) + 1);
    }
  }

  const filterParts = [];
  const audioBranchPool = new Map();
  for (const [key, count] of audioUseCounts.entries()) {
    if (count > 1) {
      const safe = key.replace(':', '_');
      const labels = Array.from({ length: count }, (_, i) => `asrc_${safe}_${i}`);
      filterParts.push(`[${key}]asplit=${count}${labels.map(l => `[${l}]`).join('')}`);
      audioBranchPool.set(key, labels);
    }
  }
  const takeAudioInput = (mediaId, streamIndex) => {
    const idx = getInputIndex(mediaId);
    const key = `${idx}:${streamIndex}`;
    const pool = audioBranchPool.get(key);
    return pool ? pool.shift() : key;
  };

  const loudnorm = options.normalizeAudio
    ? `,loudnorm=I=${options.targetLufs}:TP=${options.targetTruePeak}:LRA=${options.targetLra},aresample=${audioRate}`
    : '';

  if (audioSpans.length === 1) {
    const span = audioSpans[0];
    const aRef = takeAudioInput(span.mediaId, span.streamIndex);
    const srcIn = roundSec(span.sourceIn ?? 0);
    const srcOut = roundSec(
      span.sourceOut != null && span.sourceOut > srcIn ? span.sourceOut : srcIn + totalDur
    );
    const gainFilter =
      typeof span.gainDb === 'number' && span.gainDb !== 0 ? `,volume=${span.gainDb}dB` : '';
    filterParts.push(
      `[${aRef}]atrim=${srcIn}:${srcOut},asetpts=PTS-STARTPTS,aresample=${audioRate}${gainFilter},apad=whole_dur=${totalDur},atrim=0:${totalDur},asetpts=PTS-STARTPTS${loudnorm},aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[aout]`
    );
  } else {
    const aLabels = [];
    const aDurs = [];
    audioSpans.forEach((span, idx) => {
      const dur = Math.max(0.02, roundSec(span.timelineOut - span.timelineIn));
      aDurs.push(dur);
      const label = `aseg${idx}`;
      aLabels.push(label);

      if (span.muted || !span.mediaId) {
        filterParts.push(
          `anullsrc=r=${audioRate}:cl=${audioLayout},atrim=0:${dur},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[${label}]`
        );
        return;
      }
      const aRef = takeAudioInput(span.mediaId, span.streamIndex);
      const srcIn = roundSec(span.sourceIn ?? 0);
      const srcOut = roundSec(
        span.sourceOut != null && span.sourceOut > srcIn ? span.sourceOut : srcIn + dur
      );
      const gainFilter =
        typeof span.gainDb === 'number' && span.gainDb !== 0 ? `,volume=${span.gainDb}dB` : '';
      filterParts.push(
        `[${aRef}]atrim=${srcIn}:${srcOut},asetpts=PTS-STARTPTS,aresample=${audioRate}${gainFilter},apad=whole_dur=${dur},atrim=0:${dur},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[${label}]`
      );
    });

    let curAudio = aLabels[0];
    let accAudioDur = aDurs[0];
    for (let i = 1; i < audioSpans.length; i++) {
      const span = audioSpans[i];
      const nextAudio = aLabels[i];
      const curDur = aDurs[i];
      const outAudio = `ajoin${i}`;
      const rawFade =
        span.transitionIn?.type === 'crossfade' && span.transitionIn.durationSeconds > 0
          ? span.transitionIn.durationSeconds
          : 0;
      const fadeDur = rawFade > 0 ? roundSec(Math.min(rawFade, accAudioDur / 2, curDur / 2)) : 0;

      if (fadeDur >= 0.01) {
        const padAudio = `apad${i}`;
        filterParts.push(
          `[${curAudio}]apad=pad_dur=${fadeDur},atrim=0:${roundSec(accAudioDur + fadeDur)},asetpts=PTS-STARTPTS[${padAudio}]`
        );
        filterParts.push(`[${padAudio}][${nextAudio}]acrossfade=d=${fadeDur}:c1=tri:c2=tri[${outAudio}]`);
      } else {
        filterParts.push(`[${curAudio}][${nextAudio}]concat=n=2:v=0:a=1[${outAudio}]`);
      }
      curAudio = outAudio;
      accAudioDur = roundSec(accAudioDur + curDur);
    }
    filterParts.push(
      `[${curAudio}]apad=whole_dur=${totalDur},atrim=0:${totalDur},asetpts=PTS-STARTPTS${loudnorm},aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[aout]`
    );
  }

  const filterGraph = filterParts.join(';');
  const args = ['-y', '-hide_banner', '-progress', 'pipe:1', '-nostats'];
  for (const inp of inputs) args.push('-i', inp);
  args.push('-filter_complex', filterGraph, '-map', '[aout]', '-vn');

  const audioCodec = spec.id === 'wav'
    ? (options.audioBitDepth === 24 ? 'pcm_s24le' : 'pcm_s16le')
    : 'aac';

  args.push('-c:a', audioCodec, '-ar', String(audioRate), '-ac', String(audioCh));
  if (spec.id === 'm4a') {
    args.push('-b:a', options.audioBitrate, '-movflags', '+faststart');
  }
  args.push('-t', String(totalDur), '-f', spec.muxer);
  if (outputPath) args.push(outputPath);

  return {
    inputs,
    filterGraph,
    args,
    maskConfig: null,
    masks: [],
    presenterLayouts: [],
    compositionMode: `audio-only-${spec.id}`,
    outputFormat: spec.id,
    mimeType: spec.mimeType,
    extension: spec.extension,
    options,
    hasAudio: true,
    hasVideo: false,
    totalDurationSeconds: totalDur,
    expectedOutput: {
      format: spec.id,
      muxer: spec.muxer,
      audioCodec,
      audioRate,
      audioCh,
      audioLayout,
      audioBitDepth: spec.id === 'wav' ? options.audioBitDepth : null,
      audioBitrate: spec.id === 'm4a' ? options.audioBitrate : null,
      width: null,
      height: null,
      fps: null
    }
  };
}

function buildMultiSegmentRenderPlan({
  orderedSegments,
  mediaById,
  options,
  outputPath,
  maskPath,
  graphicAssets = [],
  captionAssPath = null,
  edl,
  outW,
  outH,
  fps,
  totalDur,
  audioRate,
  audioCh,
  audioLayout
}) {
  const inputs = [];
  const inputIndexByMediaId = new Map();
  const getInputIndex = mediaId => {
    if (inputIndexByMediaId.has(mediaId)) return inputIndexByMediaId.get(mediaId);
    const m = mediaById.get(mediaId);
    if (!m?.path) throw new RenderError(`Media file missing for ${mediaId}.`, 400, 'MISSING_MEDIA');
    const idx = inputs.length;
    inputs.push(m.path);
    inputIndexByMediaId.set(mediaId, idx);
    return idx;
  };

  // Pre-allocate split labels for any input:stream referenced more than once
  const videoUseCounts = new Map();
  const audioUseCounts = new Map();

  for (const seg of orderedSegments) {
    if (seg.video) {
      const idx = getInputIndex(seg.video.mediaId);
      const key = `${idx}:${seg.video.streamIndex}`;
      videoUseCounts.set(key, (videoUseCounts.get(key) ?? 0) + 1);
    }
    if (seg.presenter?.visible) {
      const idx = getInputIndex(seg.presenter.mediaId);
      const key = `${idx}:${seg.presenter.streamIndex}`;
      videoUseCounts.set(key, (videoUseCounts.get(key) ?? 0) + 1);
    }
  }

  const audioSpans = mergeContiguousAudioSpans(orderedSegments);
  const hasAnyAudio = audioSpans.some(s => !s.muted && s.mediaId);
  if (hasAnyAudio) {
    for (const span of audioSpans) {
      if (!span.muted && span.mediaId) {
        const idx = getInputIndex(span.mediaId);
        const key = `${idx}:${span.streamIndex}`;
        audioUseCounts.set(key, (audioUseCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const filterParts = [];
  const videoBranchPool = new Map();
  const audioBranchPool = new Map();

  for (const [key, count] of videoUseCounts.entries()) {
    if (count > 1) {
      const safe = key.replace(':', '_');
      const labels = Array.from({ length: count }, (_, i) => `vsrc_${safe}_${i}`);
      filterParts.push(`[${key}]split=${count}${labels.map(l => `[${l}]`).join('')}`);
      videoBranchPool.set(key, labels);
    }
  }
  for (const [key, count] of audioUseCounts.entries()) {
    if (count > 1) {
      const safe = key.replace(':', '_');
      const labels = Array.from({ length: count }, (_, i) => `asrc_${safe}_${i}`);
      filterParts.push(`[${key}]asplit=${count}${labels.map(l => `[${l}]`).join('')}`);
      audioBranchPool.set(key, labels);
    }
  }

  const takeVideoInput = (mediaId, streamIndex) => {
    const idx = getInputIndex(mediaId);
    const key = `${idx}:${streamIndex}`;
    const pool = videoBranchPool.get(key);
    return pool ? pool.shift() : key;
  };
  const takeAudioInput = (mediaId, streamIndex) => {
    const idx = getInputIndex(mediaId);
    const key = `${idx}:${streamIndex}`;
    const pool = audioBranchPool.get(key);
    return pool ? pool.shift() : key;
  };

  // Build normalized base video clip for each ordered segment
  const segVideoLabels = [];
  const segDurations = [];

  orderedSegments.forEach((seg, idx) => {
    const dur = Math.max(1 / fps, roundSec(seg.timelineOut - seg.timelineIn));
    segDurations.push(dur);
    const label = `vseg${idx}`;
    segVideoLabels.push(label);

    if (!seg.video) {
      filterParts.push(
        `color=c=black:s=${outW}x${outH}:r=${fps}:d=${dur},setsar=1,format=yuv420p,settb=AVTB[${label}]`
      );
      return;
    }

    const srcRef = takeVideoInput(seg.video.mediaId, seg.video.streamIndex);
    const srcIn = roundSec(seg.video.sourceIn ?? 0);
    const srcOut = roundSec(
      seg.video.sourceOut != null && seg.video.sourceOut > srcIn ? seg.video.sourceOut : srcIn + dur
    );
    const scaleFilter =
      seg.video.scaleMode === 'cover'
        ? `scale=${outW}:${outH}:force_original_aspect_ratio=increase:out_range=tv:out_color_matrix=bt709,crop=${outW}:${outH}`
        : `scale=${outW}:${outH}:force_original_aspect_ratio=decrease:out_range=tv:out_color_matrix=bt709,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black`;

    // Clone tail up to segment duration if source ends a frame early so no black frames appear
    filterParts.push(
      `[${srcRef}]trim=${srcIn}:${srcOut},setpts=PTS-STARTPTS,${scaleFilter},setsar=1,fps=${fps},format=yuv420p,tpad=stop_mode=clone:stop_duration=${dur},trim=0:${dur},setpts=PTS-STARTPTS,settb=AVTB[${label}]`
    );
  });

  // Chain base segments with hard cuts (concat) or dissolves (xfade), preserving exact timeline duration
  let currentVideoLabel = segVideoLabels[0];
  let accumulatedDur = segDurations[0];
  const minFade = 1 / fps;

  for (let i = 1; i < orderedSegments.length; i++) {
    const seg = orderedSegments[i];
    const nextLabel = segVideoLabels[i];
    const curDur = segDurations[i];
    const trans = seg.transitionIn;
    const rawFade = trans?.type === 'crossfade' && trans.durationSeconds > 0 ? trans.durationSeconds : 0;
    const fadeDur = rawFade > 0 ? roundSec(Math.min(rawFade, accumulatedDur / 2, curDur / 2)) : 0;
    const outLabel = `vjoin${i}`;

    if (fadeDur >= minFade) {
      const paddedPrev = `vpad${i}`;
      // Extend outgoing clip's tail by fadeDur so xfade at offset=accumulatedDur keeps exact timelineOut
      filterParts.push(
        `[${currentVideoLabel}]tpad=stop_mode=clone:stop_duration=${fadeDur},settb=AVTB[${paddedPrev}]`
      );
      filterParts.push(
        `[${paddedPrev}][${nextLabel}]xfade=transition=fade:duration=${fadeDur}:offset=${roundSec(accumulatedDur)},settb=AVTB[${outLabel}]`
      );
    } else {
      filterParts.push(`[${currentVideoLabel}][${nextLabel}]concat=n=2:v=1:a=0,settb=AVTB[${outLabel}]`);
    }
    currentVideoLabel = outLabel;
    accumulatedDur = roundSec(accumulatedDur + curDur);
  }

  // Clamp base timeline cleanly to planned totalDurationSeconds
  const baseFinalLabel = 'base_final';
  filterParts.push(
    `[${currentVideoLabel}]tpad=stop_mode=clone:stop_duration=0.25,trim=0:${totalDur},setpts=PTS-STARTPTS,format=yuv420p[${baseFinalLabel}]`
  );

  // Layer presenter PiP overlays on top of the composed base track
  const {
    videoLabel: postPipLabel,
    masks,
    maskConfig,
    presenterLayouts
  } = appendPresenterPipOverlays({
    orderedSegments,
    baseVideoLabel: baseFinalLabel,
    filterParts,
    inputs,
    getInputIndex,
    takeVideoInput,
    maskPath,
    outW,
    outH,
    fps
  });

  const { videoLabel: postGfxLabel, layoutAdjustments, layoutWarnings } = appendGraphicOverlays({
    graphicAssets,
    edl,
    baseVideoLabel: postPipLabel,
    filterParts,
    inputEntries: inputs
  });

  const postCapLabel = appendCaptionBurnIn({
    captionAssPath,
    baseVideoLabel: postGfxLabel,
    filterParts
  });

  filterParts.push(`[${postCapLabel}]format=yuv420p[vout]`);

  // Build continuous / stitched audio track matching exact timeline duration
  let hasAudio = false;
  if (hasAnyAudio) {
    const loudnorm = options.normalizeAudio
      ? `,loudnorm=I=${options.targetLufs}:TP=${options.targetTruePeak}:LRA=${options.targetLra},aresample=${audioRate}`
      : '';

    if (audioSpans.length === 1) {
      const span = audioSpans[0];
      const aRef = takeAudioInput(span.mediaId, span.streamIndex);
      const srcIn = roundSec(span.sourceIn ?? 0);
      const srcOut = roundSec(
        span.sourceOut != null && span.sourceOut > srcIn ? span.sourceOut : srcIn + totalDur
      );
      const gainFilter =
        typeof span.gainDb === 'number' && span.gainDb !== 0 ? `,volume=${span.gainDb}dB` : '';
      filterParts.push(
        `[${aRef}]atrim=${srcIn}:${srcOut},asetpts=PTS-STARTPTS,aresample=${audioRate}${gainFilter},apad=whole_dur=${totalDur},atrim=0:${totalDur},asetpts=PTS-STARTPTS${loudnorm},aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[aout]`
      );
    } else {
      const aLabels = [];
      const aDurs = [];
      audioSpans.forEach((span, idx) => {
        const dur = Math.max(0.02, roundSec(span.timelineOut - span.timelineIn));
        aDurs.push(dur);
        const label = `aseg${idx}`;
        aLabels.push(label);

        if (span.muted || !span.mediaId) {
          filterParts.push(
            `anullsrc=r=${audioRate}:cl=${audioLayout},atrim=0:${dur},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[${label}]`
          );
          return;
        }
        const aRef = takeAudioInput(span.mediaId, span.streamIndex);
        const srcIn = roundSec(span.sourceIn ?? 0);
        const srcOut = roundSec(
          span.sourceOut != null && span.sourceOut > srcIn ? span.sourceOut : srcIn + dur
        );
        const gainFilter =
          typeof span.gainDb === 'number' && span.gainDb !== 0 ? `,volume=${span.gainDb}dB` : '';
        filterParts.push(
          `[${aRef}]atrim=${srcIn}:${srcOut},asetpts=PTS-STARTPTS,aresample=${audioRate}${gainFilter},apad=whole_dur=${dur},atrim=0:${dur},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[${label}]`
        );
      });

      let curAudio = aLabels[0];
      let accAudioDur = aDurs[0];
      for (let i = 1; i < audioSpans.length; i++) {
        const span = audioSpans[i];
        const nextAudio = aLabels[i];
        const curDur = aDurs[i];
        const outAudio = `ajoin${i}`;
        const rawFade =
          span.transitionIn?.type === 'crossfade' && span.transitionIn.durationSeconds > 0
            ? span.transitionIn.durationSeconds
            : 0;
        const fadeDur = rawFade > 0 ? roundSec(Math.min(rawFade, accAudioDur / 2, curDur / 2)) : 0;

        if (fadeDur >= 0.01) {
          const padAudio = `apad${i}`;
          filterParts.push(
            `[${curAudio}]apad=pad_dur=${fadeDur},atrim=0:${roundSec(accAudioDur + fadeDur)},asetpts=PTS-STARTPTS[${padAudio}]`
          );
          filterParts.push(
            `[${padAudio}][${nextAudio}]acrossfade=d=${fadeDur}:c1=tri:c2=tri[${outAudio}]`
          );
        } else {
          filterParts.push(`[${curAudio}][${nextAudio}]concat=n=2:v=0:a=1[${outAudio}]`);
        }
        curAudio = outAudio;
        accAudioDur = roundSec(accAudioDur + curDur);
      }
      filterParts.push(
        `[${curAudio}]apad=whole_dur=${totalDur},atrim=0:${totalDur},asetpts=PTS-STARTPTS${loudnorm},aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[aout]`
      );
    }
    hasAudio = true;
  }

  return finalizeRenderPlan({
    inputs,
    filterParts,
    masks,
    maskConfig,
    presenterLayouts,
    layoutAdjustments,
    layoutWarnings,
    compositionMode: 'multi-segment',
    options,
    hasAudio,
    totalDur,
    edl,
    outW,
    outH,
    fps,
    audioRate,
    audioCh,
    audioLayout,
    outputPath
  });
}

function mergeContiguousAudioSpans(orderedSegments) {
  const spans = [];
  for (const seg of orderedSegments) {
    const a = seg.audio;
    const isMuted = !a || a.muted || !a.mediaId;
    const next = {
      timelineIn: seg.timelineIn,
      timelineOut: seg.timelineOut,
      muted: isMuted,
      mediaId: isMuted ? null : a.mediaId,
      streamId: isMuted ? null : a.streamId,
      streamIndex: isMuted ? null : a.streamIndex,
      sourceIn: isMuted ? null : (a.sourceIn ?? 0),
      sourceOut: isMuted ? null : a.sourceOut,
      gainDb: isMuted ? 0 : (a.gainDb ?? 0),
      transitionIn: seg.transitionIn ?? { type: 'none', durationSeconds: 0 }
    };
    const prev = spans[spans.length - 1];
    const contiguousSource =
      prev &&
      !prev.muted &&
      !next.muted &&
      prev.streamId === next.streamId &&
      prev.gainDb === next.gainDb &&
      Math.abs(next.timelineIn - prev.timelineOut) <= 0.005 &&
      (prev.sourceOut == null || Math.abs(next.sourceIn - prev.sourceOut) <= 0.05);
    const contiguousSilence =
      prev && prev.muted && next.muted && Math.abs(next.timelineIn - prev.timelineOut) <= 0.005;

    if (contiguousSource) {
      prev.timelineOut = next.timelineOut;
      prev.sourceOut = next.sourceOut ?? prev.sourceOut;
    } else if (contiguousSilence) {
      prev.timelineOut = next.timelineOut;
    } else {
      spans.push(next);
    }
  }
  return spans;
}

/**
 * Single source of truth for Presenter PiP pixel geometry and masking mode.
 * When `placement.shape === 'circle'` (or `expectedShape === 'circle'`), computes an even square
 * diameter clamped safely inside the output frame so the mask remains a true circle at any
 * output resolution or aspect ratio. Preserves rounded-rect behaviour for legacy EDLs.
 */
export function resolvePresenterPipGeometry(placement, outW, outH) {
  const p = placement ?? {
    position: 'bottom-right',
    widthRatio: 0.26,
    marginPx: 28,
    borderRadiusPx: 12
  };
  const margin = Math.max(0, Math.round(p.marginPx ?? 28));
  const position = p.position ?? 'bottom-right';
  const requestedShape = p.shape ?? p.expectedShape ?? null;
  const legacyWidth = Math.max(16, Math.round((outW * (p.widthRatio ?? 0.26)) / 2) * 2);
  const legacyHeight = Math.max(16, Math.round((legacyWidth * (9 / 16)) / 2) * 2);
  const isCircle =
    requestedShape === 'circle' ||
    (requestedShape !== 'rounded-rect' &&
      requestedShape !== 'rect' &&
      p.borderRadiusPx != null &&
      p.borderRadiusPx >= Math.floor(Math.min(legacyWidth, legacyHeight) / 2) - 2 &&
      Math.abs(legacyWidth - legacyHeight) <= 4);

  let width;
  let height;
  let radius;
  let shape;

  if (isCircle) {
    const maxAllowed = Math.max(16, Math.floor((Math.min(outW, outH) - margin * 2) / 2) * 2);
    const desired = Math.max(16, Math.round((outW * (p.widthRatio ?? 0.2)) / 2) * 2);
    const diameter = Math.min(desired, maxAllowed);
    width = diameter;
    height = diameter;
    radius = diameter / 2;
    shape = 'circle';
  } else {
    width = legacyWidth;
    height = legacyHeight;
    radius = Math.max(0, Math.min(Math.floor(Math.min(width, height) / 2), Math.round(p.borderRadiusPx ?? 12)));
    shape = radius > 0 ? 'rounded-rect' : 'rect';
  }

  let x;
  let y;
  switch (position) {
    case 'top-left':
      x = margin;
      y = margin;
      break;
    case 'top-right':
      x = outW - width - margin;
      y = margin;
      break;
    case 'bottom-left':
      x = margin;
      y = outH - height - margin;
      break;
    case 'bottom-right':
    default:
      x = outW - width - margin;
      y = outH - height - margin;
      break;
  }

  let border = null;
  if (shape === 'circle' && p.border?.enabled) {
    const bCheck = validatePipBorder(p.border);
    if (bCheck.valid && bCheck.normalized?.enabled) {
      border = {
        ...bCheck.normalized,
        renderedWidthPx: resolveCircularBorderWidthPx(bCheck.normalized.width, width)
      };
    }
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width,
    height,
    marginPx: margin,
    position,
    radius,
    shape,
    expectedShape: p.expectedShape ?? shape,
    border
  };
}

function appendPresenterPipOverlays({
  orderedSegments,
  baseVideoLabel,
  filterParts,
  inputs,
  getInputIndex,
  takeVideoInput,
  maskPath,
  outW,
  outH,
  fps
}) {
  let currentVideoLabel = baseVideoLabel;
  const pipSegments = orderedSegments.filter(s => s.presenter?.visible);
  const masks = [];
  const maskByKey = new Map();
  const presenterLayouts = [];

  if (pipSegments.length > 0) {
    pipSegments.forEach((seg, idx) => {
      const p = seg.presenter;
      const pSrcRef = takeVideoInput
        ? takeVideoInput(p.mediaId, p.streamIndex)
        : `${getInputIndex(p.mediaId)}:${p.streamIndex}`;
      const geom = resolvePresenterPipGeometry(p.placement, outW, outH);
      const { width: pipW, height: pipH, radius, marginPx: margin, position, shape, border } = geom;
      const srcIn = roundSec(p.sourceIn ?? 0);
      const segDur = Math.max(0.05, roundSec(seg.timelineOut - seg.timelineIn));
      const srcOut = roundSec(
        p.sourceOut != null && p.sourceOut > srcIn ? p.sourceOut : srcIn + segDur
      );
      const pipDur = Math.max(0.05, roundSec(srcOut - srcIn));
      const fadeDur =
        seg.transitionIn?.type === 'crossfade' && seg.transitionIn.durationSeconds > 0
          ? roundSec(Math.min(seg.transitionIn.durationSeconds, pipDur / 4))
          : 0;
      const fadeOutStart = Math.max(0, pipDur - fadeDur).toFixed(3);
      const { x, y } = resolvePipCoords(position, margin);

      presenterLayouts.push({
        segmentId: seg.id,
        timelineIn: seg.timelineIn,
        timelineOut: seg.timelineOut,
        position,
        x: geom.x,
        y: geom.y,
        width: pipW,
        height: pipH,
        radius,
        shape,
        expectedShape: geom.expectedShape,
        ...(border ? { border } : {}),
        visible: true
      });

      let maskInputIdx = null;
      let borderInputIdx = null;
      if (radius > 0 && maskPath) {
        const key = `${shape}_${pipW}x${pipH}_r${radius}`;
        if (maskByKey.has(key)) {
          maskInputIdx = maskByKey.get(key);
        } else {
          const entryMaskPath =
            masks.length === 0 ? maskPath : maskPath.replace(/\.png$/i, `-${key}.png`);
          maskInputIdx = inputs.length;
          inputs.push(entryMaskPath);
          maskByKey.set(key, maskInputIdx);
          masks.push({ kind: 'mask', width: pipW, height: pipH, radius, shape, maskPath: entryMaskPath });
        }
        if (border?.enabled) {
          const bKey = `border_${pipW}x${pipH}_bw${border.renderedWidthPx}_${border.color.slice(1)}_op${Math.round(border.opacity * 100)}`;
          if (maskByKey.has(bKey)) {
            borderInputIdx = maskByKey.get(bKey);
          } else {
            const borderPath = maskPath.replace(/\.png$/i, `-${bKey}.png`);
            borderInputIdx = inputs.length;
            inputs.push(borderPath);
            maskByKey.set(bKey, borderInputIdx);
            masks.push({
              kind: 'circle-border',
              width: pipW,
              height: pipH,
              borderWidthPx: border.renderedWidthPx,
              color: border.color,
              opacity: border.opacity,
              maskPath: borderPath
            });
          }
        }
      }

      const rawLabel = `pipraw${idx}`;
      const pipLabel = `pip${idx}`;
      const outLabel = `vstep${idx}`;

      if (maskInputIdx !== null) {
        // Use RGBA during alpha masking so circular/curved edges avoid YUV420p chroma bleed & dark halos
        const maskLabel = `mask${idx}`;
        filterParts.push(
          `[${pSrcRef}]trim=${srcIn}:${srcOut},setpts=PTS-STARTPTS,scale=${pipW}:${pipH}:force_original_aspect_ratio=increase:out_range=tv:out_color_matrix=bt709,crop=${pipW}:${pipH},setsar=1,fps=${fps},format=rgba[${rawLabel}]`
        );
        filterParts.push(`[${maskInputIdx}:0]loop=-1:size=1:start=0,fps=${fps},format=gray[${maskLabel}]`);
        if (borderInputIdx !== null) {
          const maskedLabel = `pipm${idx}`;
          const borderLabel = `pipb${idx}`;
          filterParts.push(`[${rawLabel}][${maskLabel}]alphamerge=shortest=1[${maskedLabel}]`);
          filterParts.push(`[${borderInputIdx}:0]loop=-1:size=1:start=0,fps=${fps},format=rgba[${borderLabel}]`);
          filterParts.push(
            `[${maskedLabel}][${borderLabel}]overlay=x=0:y=0:shortest=1:format=rgb${fadeDur > 0 ? `,fade=t=in:st=0:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1` : ''},setpts=PTS-STARTPTS+${seg.timelineIn}/TB[${pipLabel}]`
          );
        } else {
          filterParts.push(
            `[${rawLabel}][${maskLabel}]alphamerge=shortest=1${fadeDur > 0 ? `,fade=t=in:st=0:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1` : ''},setpts=PTS-STARTPTS+${seg.timelineIn}/TB[${pipLabel}]`
          );
        }
      } else {
        filterParts.push(
          `[${pSrcRef}]trim=${srcIn}:${srcOut},setpts=PTS-STARTPTS,scale=${pipW}:${pipH}:force_original_aspect_ratio=increase:out_range=tv:out_color_matrix=bt709,crop=${pipW}:${pipH},setsar=1,fps=${fps},format=yuva420p[${rawLabel}]`
        );
        filterParts.push(
          `[${rawLabel}]${fadeDur > 0 ? `fade=t=in:st=0:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1,` : ''}setpts=PTS-STARTPTS+${seg.timelineIn}/TB[${pipLabel}]`
        );
      }

      filterParts.push(
        `[${currentVideoLabel}][${pipLabel}]overlay=x=${x}:y=${y}:eof_action=pass:enable='between(t,${seg.timelineIn},${seg.timelineOut})':format=auto[${outLabel}]`
      );
      currentVideoLabel = outLabel;
    });
  }

  return { videoLabel: currentVideoLabel, masks, maskConfig: masks[0] ?? null, presenterLayouts };
}

function appendGraphicOverlays({ graphicAssets, edl = null, baseVideoLabel, filterParts, inputEntries }) {
  if (!Array.isArray(graphicAssets) || graphicAssets.length === 0) {
    return { videoLabel: baseVideoLabel, layoutAdjustments: [], layoutWarnings: [] };
  }
  const hasCaptions = Array.isArray(edl?.captions) && edl.captions.length > 0;
  const layout = hasCaptions
    ? resolveSafeGraphicsLayout(
        graphicAssets.map(a => a.graphic),
        edl
      )
    : { placements: new Map(), adjustments: [], warnings: [] };

  let currentLabel = baseVideoLabel;
  graphicAssets.forEach((asset, idx) => {
    const g = asset.graphic;
    const gIdx = inputEntries.length;
    inputEntries.push({
      pattern: asset.pattern,
      args: ['-framerate', String(asset.fps), '-start_number', String(asset.startNumber), '-i', asset.pattern]
    });
    const placement = layout.placements.get(g.id);
    const overrideCoords = placement?.adjusted ? { x: placement.x, y: placement.y } : null;
    const { x, y } = resolveGraphicCoords(g, overrideCoords);
    const gfxLabel = `gfx${idx}`;
    const outLabel = `vgfx${idx}`;
    filterParts.push(`[${gIdx}:0]format=rgba,setpts=PTS-STARTPTS+${g.timelineIn}/TB[${gfxLabel}]`);
    filterParts.push(
      `[${currentLabel}][${gfxLabel}]overlay=x=${x}:y=${y}:eof_action=pass:enable='between(t,${g.timelineIn},${g.timelineOut})':format=auto[${outLabel}]`
    );
    currentLabel = outLabel;
  });
  return {
    videoLabel: currentLabel,
    layoutAdjustments: layout.adjustments,
    layoutWarnings: layout.warnings
  };
}

function appendCaptionBurnIn({ captionAssPath, baseVideoLabel, filterParts }) {
  if (!captionAssPath) return baseVideoLabel;
  const escaped = escapeFfmpegFilterPath(captionAssPath);
  const outLabel = 'vcap';
  filterParts.push(`[${baseVideoLabel}]ass='${escaped}'[${outLabel}]`);
  return outLabel;
}

function finalizeRenderPlan({
  inputs,
  filterParts,
  masks,
  maskConfig,
  presenterLayouts = [],
  layoutAdjustments = [],
  layoutWarnings = [],
  compositionMode,
  options,
  hasAudio,
  totalDur,
  edl,
  outW,
  outH,
  fps,
  audioRate,
  audioCh,
  audioLayout,
  outputPath
}) {
  const filterGraph = filterParts.join(';');
  const args = ['-y', '-hide_banner', '-progress', 'pipe:1', '-nostats'];
  const flatInputPaths = [];
  for (const inp of inputs) {
    if (typeof inp === 'string') {
      args.push('-i', inp);
      flatInputPaths.push(inp);
    } else if (inp && Array.isArray(inp.args)) {
      args.push(...inp.args);
      flatInputPaths.push(inp.pattern);
    }
  }
  args.push('-filter_complex', filterGraph, '-map', '[vout]');
  if (hasAudio) {
    args.push('-map', '[aout]');
  }
  args.push(
    '-c:v', edl.output.videoCodec || 'libx264',
    '-preset', options.videoPreset,
    '-crf', String(options.videoCrf),
    '-pix_fmt', 'yuv420p',
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-r', String(fps)
  );
  if (hasAudio) {
    args.push(
      '-c:a', edl.output.audioCodec || 'aac',
      '-b:a', options.audioBitrate,
      '-ar', String(audioRate),
      '-ac', String(audioCh)
    );
  }
  args.push('-t', String(totalDur), '-movflags', '+faststart', '-f', 'mp4');
  if (outputPath) {
    args.push(outputPath);
  }

  return {
    inputs: flatInputPaths,
    filterGraph,
    args,
    maskConfig,
    masks,
    presenterLayouts,
    layoutAdjustments,
    layoutWarnings,
    compositionMode,
    outputFormat: 'mp4',
    mimeType: 'video/mp4',
    extension: '.mp4',
    options,
    hasAudio,
    hasVideo: true,
    totalDurationSeconds: totalDur,
    expectedOutput: { format: 'mp4', width: outW, height: outH, fps, audioRate, audioCh, audioLayout }
  };
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}

function resolvePipCoords(position, margin) {
  switch (position) {
    case 'top-left':
      return { x: `${margin}`, y: `${margin}` };
    case 'top-right':
      return { x: `W-w-${margin}`, y: `${margin}` };
    case 'bottom-left':
      return { x: `${margin}`, y: `H-h-${margin}` };
    case 'bottom-right':
    default:
      return { x: `W-w-${margin}`, y: `H-h-${margin}` };
  }
}

async function generateCircleBorderPng({ width, height, borderWidthPx, color, opacity = 1, maskPath }, ffmpegBin = 'ffmpeg') {
  const rHex = parseInt(color.slice(1, 3), 16);
  const gHex = parseInt(color.slice(3, 5), 16);
  const bHex = parseInt(color.slice(5, 7), 16);
  const cx = ((width - 1) / 2).toFixed(2);
  const cy = ((height - 1) / 2).toFixed(2);
  const rOuter = (Math.min(width, height) / 2 - 1).toFixed(2);
  const rInner = Math.max(0, Math.min(width, height) / 2 - 1 - borderWidthPx).toFixed(2);
  const op = Number(opacity).toFixed(4);
  const alphaExpr = `clip(255*${op}*min(clip(${rOuter}-hypot(X-${cx},Y-${cy})+0.5,0,1),clip(hypot(X-${cx},Y-${cy})-${rInner}+0.5,0,1)),0,255)`;
  const res = await runManagedProcess(
    ffmpegBin,
    [
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=0x${color.slice(1)}:s=${width}x${height}:d=0.04:r=30`,
      '-vf', `format=rgba,geq=r=${rHex}:g=${gHex}:b=${bHex}:a='${alphaExpr}'`,
      '-frames:v', '1',
      maskPath
    ],
    {
      timeoutMs: RENDER_LIMITS.ffmpegMaskTimeoutMs,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 64 * 1024
    }
  );
  if (res.code !== 0) {
    throw new RenderError(`Failed to generate circular PiP border: ${res.stderr.trim() || `exit ${res.code}`}`, 500, 'MASK_FAILED');
  }
}

/**
 * Generates a single-frame grayscale alpha mask PNG.
 * Uses a 1px anti-aliased signed distance ramp for crisp, halo-free true circles
 * and rounded rectangles.
 */
async function generateRoundedRectMask({ width, height, radius, shape = 'rounded-rect', maskPath }, ffmpegBin = 'ffmpeg') {
  let expr;
  if (shape === 'circle') {
    const cx = ((width - 1) / 2).toFixed(2);
    const cy = ((height - 1) / 2).toFixed(2);
    const r = (Math.min(width, height) / 2 - 1).toFixed(2);
    expr = `clip(255*(${r}-hypot(X-${cx},Y-${cy})+0.5),0,255)`;
  } else {
    expr = `clip(255*(${radius}-hypot(max(0,max(${radius}-X,X-${width - 1 - radius})),max(0,max(${radius}-Y,Y-${height - 1 - radius})))+0.5),0,255)`;
  }
  const res = await runManagedProcess(
    ffmpegBin,
    [
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=white:s=${width}x${height}:d=0.04:r=30`,
      '-vf', `format=gray,geq=lum='${expr}'`,
      '-frames:v', '1',
      maskPath
    ],
    {
      timeoutMs: RENDER_LIMITS.ffmpegMaskTimeoutMs,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 64 * 1024
    }
  );
  if (res.code !== 0) {
    throw new RenderError(`Failed to generate PiP mask: ${res.stderr.trim() || `exit ${res.code}`}`, 500, 'MASK_FAILED');
  }
}

/**
 * Executes an approved EDL render end-to-end with atomic `.mp4.part` writing,
 * live progress parsing, cancellation, render logging, and FFprobe verification.
 */
export async function executeRenderJob({
  project,
  deliverablesDir,
  rawOptions = {},
  signal = null,
  onProgress = null,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe'
}) {
  const { edl } = await validateRenderReadiness(project);
  const { options, spec } = validateOutputFormatForEdl(edl, rawOptions);
  const isAudioOnly = spec.kind === 'audio';
  await fs.mkdir(deliverablesDir, { recursive: true });

  const deliverableId = randomUUID();
  const slug = sanitizeSlug(project.name || 'framepilot');
  const normTag = options.normalizeAudio ? `lufs${Math.abs(options.targetLufs)}` : 'nonorm';
  const baseName = `${slug}-edl-v${edl.version}-${edl.edlHash}-${normTag}-${deliverableId.slice(0, 8)}`;
  const partPath = path.join(deliverablesDir, `${baseName}${spec.extension}.part`);
  const finalPath = path.join(deliverablesDir, `${baseName}${spec.extension}`);
  const logPath = path.join(deliverablesDir, `${baseName}.render.log`);
  const maskPath = path.join(deliverablesDir, `${baseName}.pip-mask.png`);
  const gfxRootDir = path.join(deliverablesDir, `${baseName}.gfx`);
  const captionAssPath = path.join(deliverablesDir, `${baseName}.captions.ass`);

  const hasGraphics = !isAudioOnly && Array.isArray(edl.graphics) && edl.graphics.length > 0;
  const hasCaptions = !isAudioOnly && Array.isArray(edl.captions) && edl.captions.length > 0;
  const captionStyle = hasCaptions ? normalizeCaptionStyle(edl.overrides?.captionStyle ?? edl.captionStyle) : null;
  const startedAt = Date.now();
  const logStream = createWriteStream(logPath, { flags: 'w' });
  logStream.write(
    `FramePilot Render Log\n` +
    `Deliverable ID: ${deliverableId}\n` +
    `Project: ${project.name} (${project.id})\n` +
    `EDL: v${edl.version} (#${edl.edlHash})\n` +
    `Graphics count: ${hasGraphics ? edl.graphics.length : 0}\n` +
    `Options: ${JSON.stringify(options)}\n` +
    `Started: ${new Date(startedAt).toISOString()}\n`
  );

  let child = null;
  let aborted = false;
  let timedOut = false;
  let publishedFinal = false;
  let plan = null;
  let logBytesWritten = 0;
  let logTruncated = false;
  const maxLogBytes = RENDER_LIMITS.maxRenderLogBytes;
  const writeLogBounded = chunk => {
    if (logTruncated) return;
    const len = Buffer.byteLength(chunk, 'utf8');
    if (logBytesWritten + len <= maxLogBytes) {
      logStream.write(chunk);
      logBytesWritten += len;
    } else {
      logTruncated = true;
      logStream.write(`\n[render log truncated after ${maxLogBytes} bytes]\n`);
    }
  };
  const onAbort = () => {
    aborted = true;
    if (child) {
      void terminateChildProcess(child);
    }
  };
  if (signal) {
    if (signal.aborted) {
      logStream.end();
      throw new RenderError('Render cancelled before start.', 499, 'ABORTED');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const renderTimeoutMs = options.timeoutMs ?? RENDER_LIMITS.ffmpegRenderTimeoutMs;
  const renderTimer =
    renderTimeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (child) void terminateChildProcess(child);
        }, renderTimeoutMs)
      : null;
  if (renderTimer && typeof renderTimer.unref === 'function') renderTimer.unref();

  try {
    let graphicAssets = [];
    if (hasGraphics) {
      onProgress?.({
        phase: 'graphics',
        percent: 0,
        currentTimeSeconds: 0,
        totalDurationSeconds: edl.totalDurationSeconds,
        speed: null,
        frame: 0,
        elapsedSeconds: 0
      });
      graphicAssets = await renderGraphicsAssets({
        graphics: edl.graphics,
        fps: edl.output.frameRate || 30,
        outputRootDir: gfxRootDir,
        signal,
        onProgress: gp => {
          onProgress?.({
            phase: 'graphics',
            percent: Math.min(20, Math.round(((gp.graphicIndex - 1 + gp.renderedFrames / Math.max(1, gp.totalFrames)) / gp.graphicCount) * 20)),
            currentTimeSeconds: 0,
            totalDurationSeconds: edl.totalDurationSeconds,
            speed: null,
            frame: gp.renderedFrames,
            elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1))
          });
        }
      });
      logStream.write(
        `Graphics rendered: ${graphicAssets.map(a => `${a.graphic.id} (${a.graphic.type}, ${a.frameCount} frames)`).join(', ')}\n`
      );
    }

    let activeCaptionAssPath = null;
    if (hasCaptions) {
      const assContent = buildAssSubtitles(edl.captions, {
        width: edl.output.width || 1920,
        height: edl.output.height || 1080,
        style: captionStyle
      });
      await fs.writeFile(captionAssPath, assContent, 'utf8');
      activeCaptionAssPath = captionAssPath;
      logStream.write(`Captions ASS generated: ${edl.captions.length} cue(s) (${captionStyle.presetId})\n`);
    }

    plan = buildRenderPlan(project, options, {
      outputPath: partPath,
      maskPath,
      graphicAssets,
      captionAssPath: activeCaptionAssPath
    });
    if (Array.isArray(plan.layoutAdjustments) && plan.layoutAdjustments.length > 0) {
      logStream.write(
        `Graphics/caption layout adjustments (${plan.layoutAdjustments.length}): ${JSON.stringify(plan.layoutAdjustments)}\n`
      );
    }
    if (Array.isArray(plan.layoutWarnings) && plan.layoutWarnings.length > 0) {
      logStream.write(
        `WARNING — Unresolved graphics/caption layout collisions (${plan.layoutWarnings.length}): ${plan.layoutWarnings.map(w => w.message).join(' | ')}\n`
      );
    }
    logStream.write(
      `Command: ${ffmpegBin} ${plan.args.map(a => (a.includes(' ') || a.includes(';') ? `"${a}"` : a)).join(' ')}\n\n`
    );

    if (Array.isArray(plan.masks) && plan.masks.length > 0) {
      onProgress?.({ phase: 'preparing', percent: hasGraphics ? 20 : 0, currentTimeSeconds: 0, totalDurationSeconds: plan.totalDurationSeconds, speed: null, frame: 0, elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)) });
      for (const m of plan.masks) {
        if (m.kind === 'circle-border') {
          await generateCircleBorderPng(m, ffmpegBin);
        } else {
          await generateRoundedRectMask(m, ffmpegBin);
        }
      }
    }

    onProgress?.({ phase: 'rendering', percent: hasGraphics ? 20 : 0, currentTimeSeconds: 0, totalDurationSeconds: plan.totalDurationSeconds, speed: null, frame: 0, elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)) });

    const exitCode = await new Promise((resolve, reject) => {
      child = spawn(ffmpegBin, plan.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let outBuf = '';
      let frame = 0;
      let speed = null;

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        outBuf += chunk;
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (line.startsWith('frame=')) {
            const parsed = Number(line.slice(6));
            if (Number.isFinite(parsed)) frame = parsed;
          } else if (line.startsWith('speed=')) {
            const s = line.slice(6).trim();
            speed = s && s !== 'N/A' ? s : null;
          } else if (line.startsWith('out_time_us=')) {
            const us = Number(line.slice(12));
            if (Number.isFinite(us) && us >= 0) {
              const currentSec = us / 1_000_000;
              const rawPct = currentSec / plan.totalDurationSeconds;
              const pct = hasGraphics
                ? Math.min(99, Math.max(20, 20 + Math.round(rawPct * 79)))
                : Math.min(99, Math.max(0, Math.round(rawPct * 100)));
              onProgress?.({
                phase: 'rendering',
                percent: pct,
                currentTimeSeconds: Number(currentSec.toFixed(2)),
                totalDurationSeconds: plan.totalDurationSeconds,
                speed,
                frame,
                elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1))
              });
            }
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        writeLogBounded(chunk);
      });

      child.on('error', err => reject(new RenderError(`Unable to start ffmpeg: ${err.message}`, 500, 'FFMPEG_SPAWN_ERROR')));
      child.on('close', code => resolve(code));
    });

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    logStream.write(`\nExit code: ${exitCode}\nElapsed: ${elapsedSeconds}s\nFinished: ${new Date().toISOString()}\n`);

    if (aborted) {
      throw new RenderError('Render cancelled by user.', 499, 'ABORTED');
    }
    if (timedOut) {
      throw new RenderError(`Render timed out after ${Math.round(renderTimeoutMs / 1000)}s.`, 504, 'RENDER_TIMEOUT');
    }
    if (exitCode !== 0) {
      throw new RenderError(`FFmpeg render exited with code ${exitCode}. See render log for details.`, 500, 'FFMPEG_FAILED');
    }

    await fs.rename(partPath, finalPath);
    publishedFinal = true;
    onProgress?.({ phase: 'verifying', percent: 99, currentTimeSeconds: plan.totalDurationSeconds, totalDurationSeconds: plan.totalDurationSeconds, speed: null, frame: 0, elapsedSeconds });

    const verification = await verifyRenderedOutput(finalPath, plan, ffprobeBin);
    logStream.write(`\nVerification: ${JSON.stringify(verification.checks, null, 2)}\n`);
    if (verification.checks.some(c => c.status === 'fail')) {
      const reasons = verification.checks.filter(c => c.status === 'fail').map(c => `${c.label}: ${c.detail}`);
      throw new RenderError(`Rendered output failed FFprobe verification: ${reasons.join('; ')}`, 500, 'VERIFY_FAILED');
    }

    return {
      id: deliverableId,
      name: `${baseName}${spec.extension}`,
      version: `EDL v${edl.version} (#${edl.edlHash})`,
      edlVersion: edl.version,
      edlHash: edl.edlHash,
      outputFormat: spec.id,
      container: verification.formatName ?? spec.muxer,
      mimeType: spec.mimeType,
      hasVideo: !isAudioOnly,
      hasAudio: Boolean(plan.hasAudio),
      audioCodec: verification.audioCodec ?? plan.expectedOutput?.audioCodec ?? null,
      audioSampleRate: verification.sampleRate ?? plan.expectedOutput?.audioRate ?? null,
      audioChannels: verification.channels ?? plan.expectedOutput?.audioCh ?? null,
      audioBitDepth: isAudioOnly && spec.id === 'wav' ? options.audioBitDepth : null,
      audioBitrate: isAudioOnly && spec.id === 'm4a' ? options.audioBitrate : null,
      compositionMode: plan.compositionMode,
      compositionMetadata: {
        output: plan.expectedOutput,
        presenterLayouts: plan.presenterLayouts ?? [],
        ...(Array.isArray(plan.layoutAdjustments) && plan.layoutAdjustments.length > 0
          ? { layoutAdjustments: plan.layoutAdjustments }
          : {}),
        ...(Array.isArray(plan.layoutWarnings) && plan.layoutWarnings.length > 0
          ? { layoutWarnings: plan.layoutWarnings }
          : {}),
        ...(hasCaptions
          ? {
              captions: {
                rendered: true,
                burnedIn: true,
                mode: 'burned-in-ass',
                cueCount: edl.captions.length,
                style: captionStyle
              }
            }
          : {
              captions: { rendered: false, burnedIn: false, cueCount: 0 }
            })
      },
      status: 'ready',
      progress: 100,
      createdAt: new Date().toISOString(),
      outputPath: finalPath,
      logPath,
      renderElapsedSeconds: elapsedSeconds,
      renderOptions: options,
      durationSeconds: verification.durationSeconds,
      resolution: verification.resolution,
      pixelFormat: verification.pixelFormat,
      sizeBytes: verification.sizeBytes,
      previewUrl: `/api/deliverables/${encodeURIComponent(deliverableId)}/video`,
      logUrl: `/api/deliverables/${encodeURIComponent(deliverableId)}/log`,
      verification: verification.checks
    };
  } catch (error) {
    await fs.rm(partPath, { force: true }).catch(() => {});
    if (publishedFinal) {
      // Only removes the brand-new UUID output file produced by this failed run (never pre-existing deliverables).
      await fs.rm(finalPath, { force: true }).catch(() => {});
    }
    logStream.write(`\nERROR: ${error.message}\n`);
    throw error;
  } finally {
    if (renderTimer) clearTimeout(renderTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    const masksToClean = Array.isArray(plan?.masks) && plan.masks.length > 0 ? plan.masks.map(m => m.maskPath) : [maskPath];
    for (const mp of masksToClean) {
      await fs.rm(mp, { force: true }).catch(() => {});
    }
    await fs.rm(gfxRootDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(captionAssPath, { force: true }).catch(() => {});
    logStream.end();
  }
}

async function verifyRenderedOutput(filePath, plan, ffprobeBin = 'ffprobe') {
  const res = await runManagedProcess(
    ffprobeBin,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    {
      timeoutMs: RENDER_LIMITS.ffprobeTimeoutMs,
      maxStdoutBytes: 8 * 1024 * 1024,
      maxStderrBytes: 256 * 1024
    }
  );
  if (res.code !== 0) {
    throw new RenderError(`FFprobe verification failed: ${res.stderr.trim() || `exit ${res.code}`}`, 500, 'VERIFY_FAILED');
  }
  const stdout = res.stdout;

  const probe = JSON.parse(stdout);
  const vStream = (probe.streams ?? []).find(s => s.codec_type === 'video');
  const aStream = (probe.streams ?? []).find(s => s.codec_type === 'audio');
  const formatName = probe.format?.format_name ?? null;
  const sizeBytes = Number(probe.format?.size ?? 0);
  const durationSeconds = Number(probe.format?.duration ?? 0);
  const durDelta = Math.abs(durationSeconds - plan.totalDurationSeconds);
  const expected = plan.expectedOutput;

  if (plan.hasVideo === false) {
    const isWav = plan.outputFormat === 'wav';
    const expectedFmtOk = isWav
      ? typeof formatName === 'string' && formatName.split(',').includes('wav')
      : typeof formatName === 'string' && (formatName.includes('m4a') || formatName.includes('mp4') || formatName.includes('mov'));
    const expectedCodec = expected.audioCodec;
    const checks = [
      {
        label: 'Container & file non-empty',
        status: sizeBytes > 0 && expectedFmtOk ? 'pass' : 'fail',
        detail: `${formatName ?? 'unknown'} · ${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
      },
      {
        label: 'No video stream in audio-only export',
        status: !vStream ? 'pass' : 'fail',
        detail: !vStream ? 'Confirmed 0 video streams.' : `Unexpected video stream present (${vStream.codec_name}).`
      },
      {
        label: 'Audio codec, sample rate & channels',
        status:
          aStream?.codec_name === expectedCodec &&
          Number(aStream?.sample_rate) === expected.audioRate &&
          Number(aStream?.channels) === expected.audioCh
            ? 'pass'
            : 'fail',
        detail: `${aStream?.codec_name ?? '?'} ${aStream?.sample_rate ?? '?'} Hz ${aStream?.channels ?? '?'} ch (${aStream?.channel_layout ?? '?'})`
      },
      {
        label: 'Timeline duration match',
        status: durDelta <= (isWav ? 0.15 : 0.25) ? 'pass' : 'warn',
        detail: `actual ${durationSeconds.toFixed(3)}s vs planned ${plan.totalDurationSeconds.toFixed(3)}s (delta ${durDelta.toFixed(3)}s)`
      }
    ];
    return {
      formatName,
      sizeBytes,
      durationSeconds,
      resolution: null,
      pixelFormat: null,
      audioCodec: aStream?.codec_name ?? null,
      sampleRate: aStream?.sample_rate ? Number(aStream.sample_rate) : null,
      channels: aStream?.channels ? Number(aStream.channels) : null,
      checks
    };
  }

  const checks = [
    {
      label: 'Container & file non-empty',
      status: sizeBytes > 0 ? 'pass' : 'fail',
      detail: `${formatName ?? 'mp4'} · ${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
    },
    {
      label: 'Video codec, resolution & yuv420p',
      status:
        vStream?.codec_name === 'h264' &&
        vStream?.width === expected.width &&
        vStream?.height === expected.height &&
        vStream?.pix_fmt === 'yuv420p'
          ? 'pass'
          : vStream?.codec_name === 'h264' && vStream?.width === expected.width && vStream?.height === expected.height
            ? 'warn'
            : 'fail',
      detail: `${vStream?.codec_name ?? '?'} ${vStream?.width ?? '?'}×${vStream?.height ?? '?'} ${vStream?.pix_fmt ?? '?'} (${vStream?.color_range ?? 'auto'}, ${vStream?.r_frame_rate ?? '?'})`
    },
    {
      label: 'Timeline duration match',
      status: durDelta <= 0.25 ? 'pass' : 'warn',
      detail: `actual ${durationSeconds.toFixed(3)}s vs planned ${plan.totalDurationSeconds.toFixed(3)}s (delta ${durDelta.toFixed(3)}s)`
    }
  ];

  if (plan.hasAudio) {
    checks.push({
      label: 'Audio codec & sample rate',
      status:
        aStream?.codec_name === 'aac' &&
        Number(aStream?.sample_rate) === expected.audioRate &&
        Number(aStream?.channels) === expected.audioCh
          ? 'pass'
          : 'fail',
      detail: `${aStream?.codec_name ?? '?'} ${aStream?.sample_rate ?? '?'} Hz ${aStream?.channels ?? '?'} ch (${aStream?.channel_layout ?? '?'})`
    });
  }

  return {
    formatName,
    sizeBytes,
    durationSeconds,
    resolution: vStream ? `${vStream.width}×${vStream.height}` : null,
    pixelFormat: vStream?.pix_fmt ?? null,
    audioCodec: aStream?.codec_name ?? null,
    sampleRate: aStream?.sample_rate ? Number(aStream.sample_rate) : null,
    channels: aStream?.channels ? Number(aStream.channels) : null,
    checks
  };
}

function sanitizeSlug(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'framepilot';
}

/**
 * Ensures a deliverable or log path resolves strictly inside the workspace directory.
 */
export function resolveSafeWorkspacePath(workspaceRoot, candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return null;
  const rootResolved = path.resolve(workspaceRoot);
  const fileResolved = path.resolve(candidatePath);
  const rel = path.relative(rootResolved, fileResolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return fileResolved;
}

/**
 * Parses a single HTTP `Range: bytes=start-end` header against a known file size.
 * Returns null if no Range header, `'invalid'` if unsatisfiable/malformed, or `{ start, end }`.
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  if (typeof rangeHeader !== 'string' || !rangeHeader.startsWith('bytes=')) {
    return 'invalid';
  }
  const spec = rangeHeader.slice(6).trim();
  if (spec.includes(',')) return 'invalid';
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match || (match[1] === '' && match[2] === '')) {
    return 'invalid';
  }
  if (totalSize <= 0) return 'invalid';

  if (match[1] === '') {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid';
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number(match[1]);
  const end = match[2] === '' ? totalSize - 1 : Number(match[2]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return 'invalid';
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

/**
 * Streams a local file over HTTP with byte-range (`206 Partial Content`) and `HEAD` support.
 */
export async function streamLocalFileWithRange(req, res, filePath, contentType = 'video/mp4') {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new RenderError('Deliverable file not found.', 404, 'NOT_FOUND');
  }
  const totalSize = stat.size;
  const range = parseByteRange(req.headers.range, totalSize);
  const baseHeaders = {
    'access-control-allow-origin': 'http://127.0.0.1:5173',
    'accept-ranges': 'bytes',
    'content-type': contentType,
    'cache-control': 'no-store'
  };

  if (range === 'invalid') {
    res.writeHead(416, {
      ...baseHeaders,
      'content-range': `bytes */${totalSize}`
    });
    res.end();
    return;
  }

  if (range) {
    const chunkSize = range.end - range.start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${range.start}-${range.end}/${totalSize}`,
      'content-length': chunkSize
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(filePath, { start: range.start, end: range.end });
    stream.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    res.once('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'content-length': totalSize
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}
