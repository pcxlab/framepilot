import { createHash } from 'node:crypto';
import { resolveGraphicPixelCoords } from './graphics-author.mjs';
import { resolvePresenterPipGeometry } from './render.mjs';

export const CAPTION_SCHEMA_VERSION = '1.0.0';

export const CAPTION_REVIEW_STATUSES = ['generated', 'edited', 'reviewed', 'needs_review'];
export const CAPTION_ALIGNMENTS = ['bottom-center', 'top-center', 'bottom-left', 'bottom-right'];

export const CAPTION_STYLE_PRESETS = {
  clean_dark: {
    id: 'clean_dark',
    label: 'Clean Dark Box',
    fontFamily: 'Segoe UI',
    fontSizeRatio: 0.042, // scaled cleanly against min(width, height) or height
    textColor: '#FFFFFF',
    outlineColor: '#000000',
    backgroundColor: '#000000',
    backgroundOpacity: 0.68,
    outlineWidth: 2,
    shadow: 0,
    bold: false,
    alignment: 'bottom-center',
    safeMarginBottomRatio: 0.065,
    safeMarginSideRatio: 0.07,
    maxCharsPerLine: 42,
    maxLines: 2
  },
  high_contrast: {
    id: 'high_contrast',
    label: 'High Contrast Outline',
    fontFamily: 'Arial',
    fontSizeRatio: 0.046,
    textColor: '#FFFFFF',
    outlineColor: '#000000',
    backgroundColor: '#000000',
    backgroundOpacity: 0.0,
    outlineWidth: 3.5,
    shadow: 1.5,
    bold: true,
    alignment: 'bottom-center',
    safeMarginBottomRatio: 0.07,
    safeMarginSideRatio: 0.07,
    maxCharsPerLine: 38,
    maxLines: 2
  },
  subtle_bar: {
    id: 'subtle_bar',
    label: 'Compact Subtle Bar',
    fontFamily: 'Segoe UI',
    fontSizeRatio: 0.036,
    textColor: '#F3F4F6',
    outlineColor: '#111827',
    backgroundColor: '#111318',
    backgroundOpacity: 0.82,
    outlineWidth: 1,
    shadow: 0,
    bold: false,
    alignment: 'bottom-center',
    safeMarginBottomRatio: 0.05,
    safeMarginSideRatio: 0.06,
    maxCharsPerLine: 46,
    maxLines: 2
  }
};

export const DEFAULT_CAPTION_STYLE = CAPTION_STYLE_PRESETS.clean_dark;

export class CaptionError extends Error {
  constructor(message, statusCode = 400, code = 'CAPTION_ERROR', details = null) {
    super(message);
    this.name = 'CaptionError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function stableCaptionId(seed, index) {
  const digest = createHash('sha256').update(`${seed}:${index}`).digest('hex').slice(0, 8);
  return `cap-${String(index + 1).padStart(3, '0')}-${digest}`;
}

export function normalizeCaptionStyle(raw = null) {
  const presetId =
    raw && typeof raw.presetId === 'string' && CAPTION_STYLE_PRESETS[raw.presetId]
      ? raw.presetId
      : DEFAULT_CAPTION_STYLE.id;
  const base = CAPTION_STYLE_PRESETS[presetId];
  const s = raw && typeof raw === 'object' ? raw : {};

  const alignment = CAPTION_ALIGNMENTS.includes(s.alignment) ? s.alignment : base.alignment;
  const fontSizeRatio =
    s.fontSizeRatio != null && Number.isFinite(Number(s.fontSizeRatio))
      ? clamp(Number(s.fontSizeRatio), 0.022, 0.09)
      : base.fontSizeRatio;
  const backgroundOpacity =
    s.backgroundOpacity != null && Number.isFinite(Number(s.backgroundOpacity))
      ? clamp(Number(s.backgroundOpacity), 0, 1)
      : base.backgroundOpacity;
  const outlineWidth =
    s.outlineWidth != null && Number.isFinite(Number(s.outlineWidth))
      ? clamp(Number(s.outlineWidth), 0, 8)
      : base.outlineWidth;
  const shadow =
    s.shadow != null && Number.isFinite(Number(s.shadow))
      ? clamp(Number(s.shadow), 0, 6)
      : base.shadow;
  const safeMarginBottomRatio =
    s.safeMarginBottomRatio != null && Number.isFinite(Number(s.safeMarginBottomRatio))
      ? clamp(Number(s.safeMarginBottomRatio), 0.02, 0.25)
      : base.safeMarginBottomRatio;
  const safeMarginSideRatio =
    s.safeMarginSideRatio != null && Number.isFinite(Number(s.safeMarginSideRatio))
      ? clamp(Number(s.safeMarginSideRatio), 0.03, 0.2)
      : base.safeMarginSideRatio;
  const maxCharsPerLine =
    s.maxCharsPerLine != null && Number.isFinite(Number(s.maxCharsPerLine))
      ? Math.round(clamp(Number(s.maxCharsPerLine), 16, 72))
      : base.maxCharsPerLine;
  const maxLines =
    s.maxLines != null && Number.isFinite(Number(s.maxLines))
      ? Math.round(clamp(Number(s.maxLines), 1, 4))
      : base.maxLines;

  return {
    presetId,
    fontFamily: typeof s.fontFamily === 'string' && s.fontFamily.trim() ? s.fontFamily.trim() : base.fontFamily,
    fontSizeRatio,
    textColor: isHexColor(s.textColor) ? s.textColor.toUpperCase() : base.textColor,
    outlineColor: isHexColor(s.outlineColor) ? s.outlineColor.toUpperCase() : base.outlineColor,
    backgroundColor: isHexColor(s.backgroundColor) ? s.backgroundColor.toUpperCase() : base.backgroundColor,
    backgroundOpacity,
    outlineWidth,
    shadow,
    bold: typeof s.bold === 'boolean' ? s.bold : base.bold,
    alignment,
    safeMarginBottomRatio,
    safeMarginSideRatio,
    maxCharsPerLine,
    maxLines
  };
}

function isHexColor(v) {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim());
}

/**
 * Computes effective font size & safe-area bounding box for captions across
 * landscape, portrait, and square output dimensions.
 */
export function resolveCaptionLayoutBox(styleRaw, outW, outH, lineCount = 2) {
  const style = normalizeCaptionStyle(styleRaw);
  const w = Math.max(120, Math.round(Number(outW) || 1920));
  const h = Math.max(120, Math.round(Number(outH) || 1080));
  const isPortrait = h > w;
  const refDim = isPortrait ? w * 1.15 : Math.min(w, h);
  const fontSizePx = Math.max(14, Math.round(refDim * style.fontSizeRatio));
  const marginSide = Math.round(w * style.safeMarginSideRatio);
  const marginV = Math.round(h * style.safeMarginBottomRatio);
  const effectiveLines = Math.max(1, Math.min(style.maxLines, lineCount));
  const boxHeight = Math.round(effectiveLines * fontSizePx * 1.32 + Math.max(8, fontSizePx * 0.45));
  const boxWidth = Math.max(60, w - marginSide * 2);

  let y;
  if (style.alignment === 'top-center') {
    y = marginV;
  } else {
    y = Math.max(0, h - marginV - boxHeight);
  }

  return {
    x: marginSide,
    y,
    width: boxWidth,
    height: boxHeight,
    fontSizePx,
    marginSide,
    marginV,
    alignment: style.alignment,
    maxCharsPerLine: isPortrait ? Math.max(18, Math.round(style.maxCharsPerLine * 0.68)) : style.maxCharsPerLine,
    maxLines: style.maxLines
  };
}

/**
 * Wraps text into balanced readable lines without splitting words or corrupting Unicode.
 * Preserves exact original wording and punctuation.
 */
export function wrapCaptionText(text, maxCharsPerLine = 42, maxLines = 2) {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  const lines = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (Array.from(candidate).length <= maxCharsPerLine || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);

  if (lines.length <= maxLines) return lines;
  // Re-pack into maxLines without dropping ANY words
  const packed = lines.slice(0, maxLines - 1);
  packed.push(lines.slice(maxLines - 1).join(' '));
  return packed;
}

/**
 * Validates and normalizes caption cues in canonical timeline seconds.
 * Rejects empty text, duplicate IDs, negative/invalid ranges, out-of-bounds times,
 * and overlapping cues (unless explicitly allowed).
 */
export function validateCaptions(captions, totalDurationSeconds = null, { allowOverlaps = false } = {}) {
  const errors = [];
  const warnings = [];
  if (captions === undefined || captions === null) {
    return { valid: true, errors, warnings, normalized: [] };
  }
  if (!Array.isArray(captions)) {
    return { valid: false, errors: ['edl.captions must be an array.'], warnings, normalized: [] };
  }

  const seenIds = new Set();
  const normalized = [];

  for (let i = 0; i < captions.length; i++) {
    const raw = captions[i];
    if (!raw || typeof raw !== 'object') {
      errors.push(`Caption at index ${i} must be an object.`);
      continue;
    }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
    if (!id) {
      errors.push(`Caption at index ${i} is missing a stable id.`);
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`Duplicate caption id "${id}".`);
      continue;
    }
    seenIds.add(id);

    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    if (!text) {
      errors.push(`Caption "${id}" must have non-empty text.`);
      continue;
    }

    const startSeconds = Number(raw.startSeconds);
    const endSeconds = Number(raw.endSeconds);
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
      errors.push(`Caption "${id}" startSeconds and endSeconds must be finite numbers.`);
      continue;
    }
    if (startSeconds < 0) {
      errors.push(`Caption "${id}" startSeconds (${startSeconds}) cannot be negative.`);
      continue;
    }
    if (endSeconds <= startSeconds) {
      errors.push(`Caption "${id}" endSeconds (${endSeconds}) must be greater than startSeconds (${startSeconds}).`);
      continue;
    }
    if (endSeconds - startSeconds < 0.15) {
      warnings.push(`Caption "${id}" is very short (${roundSec(endSeconds - startSeconds)}s).`);
    }
    if (typeof totalDurationSeconds === 'number' && totalDurationSeconds > 0 && endSeconds > totalDurationSeconds + 0.05) {
      errors.push(`Caption "${id}" endSeconds (${endSeconds}s) exceeds EDL total duration (${totalDurationSeconds}s).`);
      continue;
    }

    const reviewStatus = CAPTION_REVIEW_STATUSES.includes(raw.reviewStatus)
      ? raw.reviewStatus
      : 'edited';
    const speaker =
      typeof raw.speaker === 'string' && raw.speaker.trim() ? raw.speaker.trim() : null;
    const language =
      typeof raw.language === 'string' && raw.language.trim() ? raw.language.trim() : null;
    const confidence =
      raw.confidence != null && Number.isFinite(Number(raw.confidence))
        ? clamp(Number(raw.confidence), 0, 1)
        : null;
    const stylePreset =
      typeof raw.stylePreset === 'string' && CAPTION_STYLE_PRESETS[raw.stylePreset]
        ? raw.stylePreset
        : null;
    const alignment = CAPTION_ALIGNMENTS.includes(raw.alignment) ? raw.alignment : null;
    const provenance =
      raw.provenance && typeof raw.provenance === 'object'
        ? {
            source: typeof raw.provenance.source === 'string' ? raw.provenance.source : 'manual',
            sourceId: raw.provenance.sourceId ?? null,
            streamId: raw.provenance.streamId ?? null,
            segmentId: raw.provenance.segmentId ?? null,
            sourceStartSeconds:
              raw.provenance.sourceStartSeconds != null && Number.isFinite(Number(raw.provenance.sourceStartSeconds))
                ? roundSec(raw.provenance.sourceStartSeconds)
                : null,
            sourceEndSeconds:
              raw.provenance.sourceEndSeconds != null && Number.isFinite(Number(raw.provenance.sourceEndSeconds))
                ? roundSec(raw.provenance.sourceEndSeconds)
                : null,
            transcriptRefId: raw.provenance.transcriptRefId ?? null
          }
        : { source: 'manual', sourceId: null, streamId: null, segmentId: null, sourceStartSeconds: null, sourceEndSeconds: null, transcriptRefId: null };

    normalized.push({
      id,
      text,
      startSeconds: roundSec(startSeconds),
      endSeconds: roundSec(endSeconds),
      speaker,
      language,
      confidence,
      reviewStatus,
      ...(stylePreset ? { stylePreset } : {}),
      ...(alignment ? { alignment } : {}),
      provenance
    });
  }

  normalized.sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
  for (let i = 1; i < normalized.length; i++) {
    const prev = normalized[i - 1];
    const cur = normalized[i];
    if (cur.startSeconds < prev.endSeconds - 0.005) {
      const msg = `Caption "${cur.id}" (${cur.startSeconds}–${cur.endSeconds}s) overlaps "${prev.id}" (${prev.startSeconds}–${prev.endSeconds}s).`;
      if (allowOverlaps) warnings.push(msg);
      else errors.push(msg);
    }
  }

  return { valid: errors.length === 0, errors, warnings, normalized };
}

/**
 * Maps a source-media interval [srcStart, srcEnd] onto the canonical EDL timeline
 * using actual segment sourceIn/sourceOut, timelineIn/timelineOut, and speed ratio.
 * Rejects unsupported non-linear speed cases cleanly rather than guessing.
 */
export function mapSourceIntervalToEdlTimeline(edl, { streamId, sourceId, sourceStartSeconds, sourceEndSeconds }) {
  const mapped = [];
  const segs = [...(edl?.segments ?? [])].sort((a, b) => a.timelineIn - b.timelineIn);

  for (const seg of segs) {
    // Prefer matching audio track first, then video/presenter if transcript came from companion stream
    const tracks = [seg.audio, seg.video, seg.presenter].filter(t => t && !t.muted);
    const track = tracks.find(
      t =>
        (streamId && t.streamId === streamId) ||
        (!streamId && sourceId && t.mediaId === sourceId)
    );
    if (!track || track.sourceIn == null || track.sourceOut == null) continue;

    const srcIn = Number(track.sourceIn);
    const srcOut = Number(track.sourceOut);
    const segSrcDur = srcOut - srcIn;
    const segTlDur = Number(seg.timelineOut) - Number(seg.timelineIn);
    if (segSrcDur <= 0 || segTlDur <= 0) continue;

    const speed = segSrcDur / segTlDur;
    const ovStart = Math.max(sourceStartSeconds, srcIn);
    const ovEnd = Math.min(sourceEndSeconds, srcOut);
    if (ovEnd <= ovStart + 0.02) continue;

    const tlStart = roundSec(seg.timelineIn + (ovStart - srcIn) / speed);
    const tlEnd = roundSec(Math.min(seg.timelineOut, seg.timelineIn + (ovEnd - srcIn) / speed));
    if (tlEnd <= tlStart + 0.05) continue;

    mapped.push({
      segmentId: seg.id,
      timelineStartSeconds: tlStart,
      timelineEndSeconds: tlEnd,
      sourceStartSeconds: roundSec(ovStart),
      sourceEndSeconds: roundSec(ovEnd),
      speedRatio: Number(speed.toFixed(4))
    });
  }
  return mapped;
}

/**
 * Deterministic, provider-independent generator turning transcript segments
 * (from Whisper, content-understanding, or any future provider) into readable
 * caption cues synchronized strictly to the final EDL timeline.
 * Never rewrites spoken words and never fabricates speaker labels.
 */
export function generateCaptionsFromTranscript({
  transcriptSegments = [],
  edl,
  style = null,
  language = null,
  sourceMeta = null,
  maxCueDurationSeconds = 5.5,
  minCueDurationSeconds = 0.7
}) {
  if (!edl || !Array.isArray(edl.segments) || edl.segments.length === 0) {
    throw new CaptionError('Generate an EDL before building captions.', 400, 'NO_EDL');
  }
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) {
    return { captions: [], unmappedCount: 0, warnings: ['No transcript segments available to generate captions.'] };
  }

  const outW = edl.output?.width || 1920;
  const outH = edl.output?.height || 1080;
  const layout = resolveCaptionLayoutBox(style, outW, outH);
  const maxCueChars = layout.maxCharsPerLine * layout.maxLines;

  const generated = [];
  let unmappedCount = 0;
  const warnings = [];

  for (const seg of transcriptSegments) {
    const rawText = typeof seg?.text === 'string' ? seg.text.trim() : '';
    if (!rawText) continue;

    const srcStart = Number(seg.sourceStartSeconds ?? seg.startSeconds);
    const srcEnd = Number(seg.sourceEndSeconds ?? seg.endSeconds);
    if (!Number.isFinite(srcStart) || !Number.isFinite(srcEnd) || srcEnd <= srcStart) {
      unmappedCount++;
      continue;
    }

    const mappedSpans = mapSourceIntervalToEdlTimeline(edl, {
      streamId: seg.streamId ?? sourceMeta?.streamId ?? null,
      sourceId: seg.sourceId ?? sourceMeta?.mediaId ?? null,
      sourceStartSeconds: srcStart,
      sourceEndSeconds: srcEnd
    });

    // Fall back to direct timeline times only when segment itself already carries reliable timeline projection
    const spans =
      mappedSpans.length > 0
        ? mappedSpans
        : seg.timelineStartSeconds != null &&
            seg.timelineEndSeconds != null &&
            seg.timelineEndSeconds > seg.timelineStartSeconds &&
            seg.timelineStartSeconds >= 0 &&
            seg.timelineEndSeconds <= edl.totalDurationSeconds + 0.05
          ? [
              {
                segmentId: null,
                timelineStartSeconds: roundSec(seg.timelineStartSeconds),
                timelineEndSeconds: roundSec(seg.timelineEndSeconds),
                sourceStartSeconds: roundSec(srcStart),
                sourceEndSeconds: roundSec(srcEnd),
                speedRatio: 1
              }
            ]
          : [];

    if (spans.length === 0) {
      unmappedCount++;
      continue;
    }

    // Split text into readable chunks preserving exact original wording & punctuation
    const chunks = splitTextIntoReadableChunks(rawText, maxCueChars);
    const totalWords = Math.max(1, rawText.split(/\s+/).length);
    const lowConfidence =
      seg.confidence != null && Number.isFinite(Number(seg.confidence)) && Number(seg.confidence) < 0.65;
    const speaker =
      typeof seg.speaker === 'string' && seg.speaker.trim() ? seg.speaker.trim() : null;

    for (const span of spans) {
      const spanDur = span.timelineEndSeconds - span.timelineStartSeconds;
      const desiredParts = Math.max(chunks.length, Math.ceil(spanDur / maxCueDurationSeconds));
      const finalChunks =
        desiredParts > chunks.length
          ? splitTextIntoReadableChunks(rawText, Math.max(16, Math.floor(Array.from(rawText).length / desiredParts)))
          : chunks;

      let cursor = span.timelineStartSeconds;
      for (let ci = 0; ci < finalChunks.length; ci++) {
        const chunkText = finalChunks[ci];
        const chunkWords = Math.max(1, chunkText.split(/\s+/).length);
        const remaining = span.timelineEndSeconds - cursor;
        if (remaining < 0.16) break;

        const isLast = ci === finalChunks.length - 1;
        const proportion = chunkWords / totalWords;
        const rawDur = isLast
          ? remaining
          : Math.min(remaining, Math.max(minCueDurationSeconds, spanDur * proportion));
        const end = isLast ? span.timelineEndSeconds : roundSec(Math.min(span.timelineEndSeconds, cursor + rawDur));

        if (end <= cursor + 0.15) continue;

        const cueId = stableCaptionId(
          `${seg.id ?? 'tr'}:${span.segmentId ?? 'tl'}:${cursor}:${chunkText.slice(0, 24)}`,
          generated.length
        );
        generated.push({
          id: cueId,
          text: chunkText,
          startSeconds: roundSec(cursor),
          endSeconds: roundSec(end),
          speaker,
          language: seg.language ?? language ?? sourceMeta?.language ?? null,
          confidence: seg.confidence != null && Number.isFinite(Number(seg.confidence)) ? Number(seg.confidence) : null,
          reviewStatus: lowConfidence ? 'needs_review' : 'generated',
          provenance: {
            source: seg.provider ?? sourceMeta?.engine ?? 'transcript',
            sourceId: seg.sourceId ?? sourceMeta?.mediaId ?? null,
            streamId: seg.streamId ?? sourceMeta?.streamId ?? null,
            segmentId: span.segmentId,
            sourceStartSeconds: span.sourceStartSeconds,
            sourceEndSeconds: span.sourceEndSeconds,
            transcriptRefId: seg.id ?? null
          }
        });
        cursor = end;
      }
    }
  }

  // Resolve any source-transcript overlaps deterministically so generated cues always satisfy validateCaptions.
  // Original unadjusted source timestamps remain preserved in `provenance`.
  generated.sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
  for (let i = 1; i < generated.length; i++) {
    const prev = generated[i - 1];
    const cur = generated[i];
    if (cur.startSeconds < prev.endSeconds) {
      if (cur.startSeconds - prev.startSeconds >= 0.2) {
        prev.endSeconds = roundSec(cur.startSeconds - 0.01);
        warnings.push(`Trimmed cue "${prev.id}" end to avoid overlapping "${cur.id}"; review recommended.`);
      } else {
        // Near-simultaneous or nested transcript overlap: split combined span proportionally with a 0.01s gap.
        const spanStart = prev.startSeconds;
        const spanEnd = Math.max(prev.endSeconds, cur.endSeconds);
        const totalSpan = spanEnd - spanStart;
        const prevLen = Math.max(1, Array.from(prev.text).length);
        const curLen = Math.max(1, Array.from(cur.text).length);
        if (totalSpan >= 0.12) {
          const share = Math.max(0.05, Math.min(totalSpan - 0.06, totalSpan * (prevLen / (prevLen + curLen))));
          prev.endSeconds = roundSec(spanStart + share);
          cur.startSeconds = roundSec(prev.endSeconds + 0.01);
          cur.endSeconds = roundSec(Math.max(cur.startSeconds + 0.05, spanEnd));
        } else {
          prev.endSeconds = roundSec(spanStart + Math.max(0.05, totalSpan / 2));
          cur.startSeconds = roundSec(prev.endSeconds + 0.01);
          cur.endSeconds = roundSec(Math.max(cur.startSeconds + 0.05, spanEnd));
        }
        prev.reviewStatus = 'needs_review';
        cur.reviewStatus = 'needs_review';
        warnings.push(
          `Overlapping source transcript timing between "${prev.id}" and "${cur.id}" was split non-overlapping; manual review required.`
        );
      }
    }
  }

  if (unmappedCount > 0) {
    warnings.push(`${unmappedCount} transcript segment(s) fell outside active EDL segments and were not added.`);
  }

  return { captions: generated, unmappedCount, warnings };
}

function splitTextIntoReadableChunks(text, maxChars) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (Array.from(clean).length <= maxChars) return [clean];

  const words = clean.split(' ');
  const chunks = [];
  let buf = '';
  for (const w of words) {
    const candidate = buf ? `${buf} ${w}` : w;
    if (Array.from(candidate).length <= maxChars || !buf) {
      buf = candidate;
    } else {
      chunks.push(buf);
      buf = w;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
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
 * Resolves the conservative rendered bounding box of a single caption cue in output pixel space,
 * accounting for wrapped line count, font metrics, ASS BorderStyle=3 box padding, and shadow.
 * Keeps `x` aligned with the cue's horizontal alignment so narrow/short captions do not falsely
 * collide with far-away corner graphics.
 */
export function resolveRenderedCaptionBounds(cue, styleRaw, outW, outH) {
  const baseStyle = normalizeCaptionStyle(styleRaw);
  const effectiveStyle = cue?.alignment || cue?.stylePreset
    ? normalizeCaptionStyle({
        ...baseStyle,
        ...(cue.stylePreset ? CAPTION_STYLE_PRESETS[cue.stylePreset] : {}),
        ...(cue.alignment ? { alignment: cue.alignment } : {})
      })
    : baseStyle;

  const text = cue?.speaker ? `${cue.speaker}: ${cue.text}` : String(cue?.text ?? '');
  const lines = wrapCaptionText(text, effectiveStyle.maxCharsPerLine, effectiveStyle.maxLines);
  const box = resolveCaptionLayoutBox(effectiveStyle, outW, outH, Math.max(1, lines.length));

  const assOutline =
    effectiveStyle.backgroundOpacity > 0
      ? Math.max(6, Math.round(box.fontSizePx * 0.25))
      : Math.ceil(effectiveStyle.outlineWidth);
  const padX = assOutline + Math.ceil(effectiveStyle.shadow) + 12;
  const padY = assOutline + Math.ceil(effectiveStyle.shadow);

  const maxLineChars = lines.reduce((m, line) => Math.max(m, Array.from(line).length), 1);
  // Conservative average glyph width factor for Segoe UI / Arial (verified against 1080p libass renders)
  const glyphWidthFactor = effectiveStyle.bold ? 0.52 : 0.46;
  const estWidth = Math.min(
    box.width,
    Math.max(40, Math.round(maxLineChars * box.fontSizePx * glyphWidthFactor + padX * 2))
  );

  let x;
  if (effectiveStyle.alignment === 'bottom-left') {
    x = box.marginSide;
  } else if (effectiveStyle.alignment === 'bottom-right') {
    x = Math.max(0, outW - box.marginSide - estWidth);
  } else {
    // bottom-center / top-center
    x = Math.round((outW - estWidth) / 2);
  }

  const y = Math.max(0, box.y - padY);
  // Actual libass box extends below nominal height when MarginV anchors text baseline; include generous bottom clearance
  const bottom = Math.min(outH, Math.max(box.y + box.height + padY, outH - Math.round(outH * 0.015)));
  const height = Math.max(1, bottom - y);

  return {
    x,
    y,
    width: estWidth,
    height,
    safeAreaBox: box,
    lines,
    alignment: effectiveStyle.alignment,
    padX,
    padY
  };
}

function insideCanvas(rect, outW, outH, safeMargin) {
  return (
    rect.x >= safeMargin &&
    rect.y >= safeMargin &&
    rect.x + rect.width <= outW - safeMargin &&
    rect.y + rect.height <= outH - safeMargin
  );
}

/**
 * Computes deterministic, non-mutating safe pixel placements for EDL graphics so they do not
 * visually collide with time-overlapping burned-in captions, Presenter PiP, or other graphics.
 *
 * Strategy (prefers moving graphics rather than captions, preserves original size/appearance):
 * 1. Keep original coordinates when no time-overlapping collision exists.
 * 2. Lift vertically above colliding caption box(es) (keeps original x & full dimensions).
 * 3. Relocate to safe top-corner slot (`top-left` / `top-right`) when vertical lift is blocked.
 * 4. Try safe horizontal shift at original/lifted vertical positions.
 * 5. If no safe slot exists, retain original coordinates and emit a clear warning with `requiresReview: true`.
 */
export function resolveSafeGraphicsLayout(graphics, edl, { captionStyle = null } = {}) {
  const outW = Math.max(120, Math.round(Number(edl?.output?.width) || 1920));
  const outH = Math.max(120, Math.round(Number(edl?.output?.height) || 1080));
  const safeMargin = Math.max(12, Math.round(Math.min(outW, outH) * 0.015));
  const gap = Math.max(12, Math.round(Math.min(outW, outH) * 0.017)); // ~18px at 1080p
  const captions = Array.isArray(edl?.captions) ? edl.captions : [];
  const effectiveCaptionStyle = normalizeCaptionStyle(
    captionStyle ?? edl?.overrides?.captionStyle ?? edl?.captionStyle ?? null
  );

  if (!Array.isArray(graphics) || graphics.length === 0) {
    return {
      placements: new Map(),
      adjustments: [],
      warnings: []
    };
  }

  // Deterministic processing order independent of caller input mutation
  const ordered = [...graphics].sort(
    (a, b) =>
      (a.timelineIn - b.timelineIn) ||
      ((a.zIndex ?? 0) - (b.zIndex ?? 0)) ||
      String(a.id).localeCompare(String(b.id))
  );

  const placements = new Map();
  const adjustments = [];
  const warnings = [];
  const placed = []; // { id, timelineIn, timelineOut, rect }

  const captionEntries = captions.map(cue => ({
    id: cue.id,
    start: cue.startSeconds,
    end: cue.endSeconds,
    rect: resolveRenderedCaptionBounds(cue, effectiveCaptionStyle, outW, outH)
  }));

  const findBlockers = (g, rect) => {
    const blockers = [];
    for (const c of captionEntries) {
      if (g.timelineIn < c.end && g.timelineOut > c.start && rectsOverlap(rect, c.rect)) {
        blockers.push({
          kind: 'caption',
          id: c.id,
          overlapStart: roundSec(Math.max(g.timelineIn, c.start)),
          overlapEnd: roundSec(Math.min(g.timelineOut, c.end)),
          rect: { x: c.rect.x, y: c.rect.y, width: c.rect.width, height: c.rect.height }
        });
      }
    }
    for (const seg of edl?.segments ?? []) {
      if (!seg.presenter?.visible) continue;
      if (g.timelineIn < seg.timelineOut && g.timelineOut > seg.timelineIn) {
        const pip = resolvePresenterPipGeometry(seg.presenter.placement, outW, outH);
        const pipRect = { x: pip.x, y: pip.y, width: pip.width, height: pip.height };
        if (rectsOverlap(rect, pipRect)) {
          blockers.push({
            kind: 'presenter',
            id: seg.id,
            overlapStart: roundSec(Math.max(g.timelineIn, seg.timelineIn)),
            overlapEnd: roundSec(Math.min(g.timelineOut, seg.timelineOut)),
            rect: pipRect
          });
        }
      }
    }
    for (const p of placed) {
      if (g.timelineIn < p.timelineOut && g.timelineOut > p.timelineIn && rectsOverlap(rect, p.rect)) {
        blockers.push({
          kind: 'graphic',
          id: p.id,
          overlapStart: roundSec(Math.max(g.timelineIn, p.timelineIn)),
          overlapEnd: roundSec(Math.min(g.timelineOut, p.timelineOut)),
          rect: p.rect
        });
      }
    }
    return blockers;
  };

  for (const g of ordered) {
    const origCoords = resolveGraphicPixelCoords(g, outW, outH);
    const origRect = { x: origCoords.x, y: origCoords.y, width: g.width, height: g.height };
    const origBlockers = findBlockers(g, origRect);
    const captionBlockers = origBlockers.filter(b => b.kind === 'caption');

    // Only reposition when there is an actual time-overlapping caption collision
    // (preserve exact original layout for collision-free graphics and non-caption presets)
    if (captionBlockers.length === 0) {
      placements.set(g.id, { x: origRect.x, y: origRect.y, adjusted: false, reason: null });
      placed.push({ id: g.id, timelineIn: g.timelineIn, timelineOut: g.timelineOut, rect: origRect });
      continue;
    }

    const m = g.marginPx ?? 32;
    const minCapTop = Math.min(...captionBlockers.map(b => b.rect.y));
    const maxCapBottom = Math.max(...captionBlockers.map(b => b.rect.y + b.rect.height));
    const minCapLeft = Math.min(...captionBlockers.map(b => b.rect.x));
    const maxCapRight = Math.max(...captionBlockers.map(b => b.rect.x + b.rect.width));

    const candidates = [
      // 1. Lift straight up above colliding caption box(es) — keeps original horizontal anchor & full size
      {
        strategy: 'vertical-lift-above-caption',
        x: origRect.x,
        y: minCapTop - g.height - gap
      },
      // 2. Same side top corner
      {
        strategy: 'relocate-top-same-side',
        x: origRect.x,
        y: Math.max(safeMargin, m)
      },
      // 3. Opposite top corner
      {
        strategy: 'relocate-top-opposite-side',
        x: origRect.x < outW / 2 ? outW - g.width - m : m,
        y: Math.max(safeMargin, m)
      },
      // 4. Below caption (for top-anchored captions)
      {
        strategy: 'vertical-shift-below-caption',
        x: origRect.x,
        y: maxCapBottom + gap
      },
      // 5. Horizontal shift left/right beside caption at original vertical anchor
      {
        strategy: 'horizontal-shift-left',
        x: minCapLeft - g.width - gap,
        y: origRect.y
      },
      {
        strategy: 'horizontal-shift-right',
        x: maxCapRight + gap,
        y: origRect.y
      }
    ];

    let chosen = null;
    for (const c of candidates) {
      const rect = { x: Math.round(c.x), y: Math.round(c.y), width: g.width, height: g.height };
      if (!insideCanvas(rect, outW, outH, safeMargin)) continue;
      if (findBlockers(g, rect).length === 0) {
        chosen = { ...rect, strategy: c.strategy };
        break;
      }
    }

    if (chosen) {
      placements.set(g.id, {
        x: chosen.x,
        y: chosen.y,
        adjusted: true,
        strategy: chosen.strategy,
        reason: `Repositioned graphic "${g.id}" (${chosen.strategy}) to avoid overlapping caption(s): ${captionBlockers.map(b => b.id).join(', ')}.`
      });
      adjustments.push({
        graphicId: g.id,
        strategy: chosen.strategy,
        original: origRect,
        resolved: { x: chosen.x, y: chosen.y, width: chosen.width, height: chosen.height },
        conflictingCaptions: captionBlockers.map(b => ({
          id: b.id,
          overlapStartSeconds: b.overlapStart,
          overlapEndSeconds: b.overlapEnd
        }))
      });
      placed.push({ id: g.id, timelineIn: g.timelineIn, timelineOut: g.timelineOut, rect: { x: chosen.x, y: chosen.y, width: chosen.width, height: chosen.height } });
    } else {
      const overlapStart = roundSec(Math.min(...captionBlockers.map(b => b.overlapStart)));
      const overlapEnd = roundSec(Math.max(...captionBlockers.map(b => b.overlapEnd)));
      placements.set(g.id, { x: origRect.x, y: origRect.y, adjusted: false, reason: 'no_safe_placement' });
      warnings.push({
        code: 'GRAPHICS_CAPTION_COLLISION',
        requiresReview: true,
        graphicId: g.id,
        conflictingIds: captionBlockers.map(b => b.id),
        overlapStartSeconds: overlapStart,
        overlapEndSeconds: overlapEnd,
        graphicBox: origRect,
        conflictingBoxes: captionBlockers.map(b => ({ id: b.id, kind: b.kind, ...b.rect })),
        message: `Graphic "${g.id}" overlaps caption(s) ${captionBlockers.map(b => b.id).join(', ')} (${overlapStart}–${overlapEnd}s) and no collision-free automatic placement fits within ${outW}×${outH} safe bounds. Manual layout review required.`
      });
      placed.push({ id: g.id, timelineIn: g.timelineIn, timelineOut: g.timelineOut, rect: origRect });
    }
  }

  return { placements, adjustments, warnings };
}

/**
 * Checks caption safe-area bounding boxes against visible Presenter PiP windows and EDL graphics.
 * Never silently hides overlaps; returns exact cue/element collision records.
 */
export function detectCaptionCollisions(captions, edl, styleRaw = null) {
  if (!Array.isArray(captions) || captions.length === 0 || !edl) return [];
  const outW = edl.output?.width || 1920;
  const outH = edl.output?.height || 1080;
  const style = normalizeCaptionStyle(styleRaw ?? edl.overrides?.captionStyle);
  const collisions = [];

  for (const cue of captions) {
    const effectiveStyle = cue.alignment || cue.stylePreset
      ? normalizeCaptionStyle({
          ...style,
          ...(cue.stylePreset ? CAPTION_STYLE_PRESETS[cue.stylePreset] : {}),
          ...(cue.alignment ? { alignment: cue.alignment } : {})
        })
      : style;
    const lines = wrapCaptionText(cue.text, effectiveStyle.maxCharsPerLine, effectiveStyle.maxLines);
    const capBox = resolveCaptionLayoutBox(effectiveStyle, outW, outH, lines.length);

    if (capBox.x < 0 || capBox.y < 0 || capBox.x + capBox.width > outW || capBox.y + capBox.height > outH) {
      collisions.push({
        type: 'frame_overflow',
        captionId: cue.id,
        targetId: 'frame',
        startSeconds: cue.startSeconds,
        endSeconds: cue.endSeconds,
        message: `Caption "${cue.id}" exceeds ${outW}×${outH} frame bounds.`
      });
    }

    for (const seg of edl.segments ?? []) {
      if (!seg.presenter?.visible) continue;
      if (cue.startSeconds < seg.timelineOut && cue.endSeconds > seg.timelineIn) {
        const pip = resolvePresenterPipGeometry(seg.presenter.placement, outW, outH);
        if (rectsOverlap(capBox, pip)) {
          collisions.push({
            type: 'presenter_overlap',
            captionId: cue.id,
            targetId: seg.id,
            startSeconds: Math.max(cue.startSeconds, seg.timelineIn),
            endSeconds: Math.min(cue.endSeconds, seg.timelineOut),
            message: `Caption "${cue.id}" overlaps Presenter PiP in segment "${seg.id}".`
          });
        }
      }
    }

    for (const g of edl.graphics ?? []) {
      if (cue.startSeconds < g.timelineOut && cue.endSeconds > g.timelineIn) {
        const gCoords = resolveGraphicPixelCoords(g, outW, outH);
        const gBox = { ...gCoords, width: g.width, height: g.height };
        if (rectsOverlap(capBox, gBox)) {
          collisions.push({
            type: 'graphic_overlap',
            captionId: cue.id,
            targetId: g.id,
            startSeconds: Math.max(cue.startSeconds, g.timelineIn),
            endSeconds: Math.min(cue.endSeconds, g.timelineOut),
            message: `Caption "${cue.id}" overlaps graphic "${g.id}".`
          });
        }
      }
    }
  }

  return collisions;
}

function hexToAssColor(hex, alpha = 0) {
  // ASS uses &HAABBGGRR where AA=00 is opaque and AA=FF is transparent
  const clean = hex.replace('#', '');
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  const aa = Math.round(clamp(alpha, 0, 1) * 255).toString(16).padStart(2, '0').toUpperCase();
  return `&H${aa}${b}${g}${r}`.toUpperCase();
}

function formatAssTime(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const cs = Math.round((safe - Math.floor(safe)) * 100);
  const csAdj = cs >= 100 ? 99 : cs;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(csAdj).padStart(2, '0')}`;
}

function formatSrtTime(sec, sep = ',') {
  const safe = Math.max(0, Number(sec) || 0);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  const msAdj = ms >= 1000 ? 999 : ms;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(msAdj).padStart(3, '0')}`;
}

function escapeAssText(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}');
}

function alignmentToAssCode(alignment) {
  switch (alignment) {
    case 'top-center':
      return 8;
    case 'bottom-left':
      return 1;
    case 'bottom-right':
      return 3;
    case 'bottom-center':
    default:
      return 2;
  }
}

/**
 * Generates a standards-compliant ASS subtitle file for FFmpeg libass burn-in.
 * Handles portrait, landscape, and square frames with safe margins, opaque/translucent
 * background box or outline contrast, and balanced word wrapping.
 */
export function buildAssSubtitles(captions, { width = 1920, height = 1080, style: rawStyle = null } = {}) {
  const style = normalizeCaptionStyle(rawStyle);
  const layout = resolveCaptionLayoutBox(style, width, height);
  const borderStyle = style.backgroundOpacity > 0 ? 3 : 1; // 3 = opaque box via BackColour/OutlineColour
  const bgAlpha = 1 - style.backgroundOpacity;
  const primaryCol = hexToAssColor(style.textColor, 0);
  const outlineCol = borderStyle === 3 ? hexToAssColor(style.backgroundColor, bgAlpha) : hexToAssColor(style.outlineColor, 0);
  const backCol = hexToAssColor(style.backgroundColor, bgAlpha);
  const assOutline = borderStyle === 3 ? Math.max(6, Math.round(layout.fontSizePx * 0.25)) : style.outlineWidth;
  const assAlign = alignmentToAssCode(style.alignment);

  const header = [
    '[Script Info]',
    'Title: FramePilot Captions',
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${style.fontFamily},${layout.fontSizePx},${primaryCol},${primaryCol},${outlineCol},${backCol},${style.bold ? -1 : 0},0,0,0,100,100,0,0,${borderStyle},${assOutline},${style.shadow},${assAlign},${layout.marginSide},${layout.marginSide},${layout.marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  const events = (captions ?? []).map(cue => {
    const lines = wrapCaptionText(
      cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text,
      layout.maxCharsPerLine,
      layout.maxLines
    );
    const body = lines.map(escapeAssText).join('\\N');
    const overrideAlign = cue.alignment ? `{\\an${alignmentToAssCode(cue.alignment)}}` : '';
    return `Dialogue: 0,${formatAssTime(cue.startSeconds)},${formatAssTime(cue.endSeconds)},Default,${escapeAssText(cue.speaker ?? '')},0,0,0,,${overrideAlign}${body}`;
  });

  return `${header.concat(events).join('\n')}\n`;
}

/**
 * Escapes an absolute local file path for FFmpeg's libass `ass=` filter argument (Windows-safe).
 */
export function escapeFfmpegFilterPath(filePath) {
  return String(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

/**
 * Exports caption cues to standard SRT format.
 */
export function exportCaptionsSrt(captions) {
  return (captions ?? [])
    .map((cue, idx) => {
      const text = cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text;
      return `${idx + 1}\n${formatSrtTime(cue.startSeconds, ',')} --> ${formatSrtTime(cue.endSeconds, ',')}\n${text}\n`;
    })
    .join('\n');
}

/**
 * Exports caption cues to standard WebVTT format.
 */
export function exportCaptionsVtt(captions) {
  const cues = (captions ?? [])
    .map(cue => {
      const text = cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text;
      return `${formatSrtTime(cue.startSeconds, '.')} --> ${formatSrtTime(cue.endSeconds, '.')}\n${text}\n`;
    })
    .join('\n');
  return `WEBVTT\n\n${cues}`;
}
