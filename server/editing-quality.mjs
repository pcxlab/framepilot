import { mapSourceIntervalToEdlTimeline, resolveCaptionLayoutBox } from './captions.mjs';
import { resolveGraphicPixelCoords } from './graphics-author.mjs';
import { resolvePresenterPipGeometry } from './render.mjs';
import { DEFAULT_VISUAL_PARAMS } from './visual-intel.mjs';

export const EDITING_QUALITY_MODEL_VERSION = '1.0.0';

/**
 * Explicit, provider-independent editing quality dimensions.
 * Documents exactly what evidence is available, how each dimension behaves
 * (deterministic vs lexical heuristic vs unsupported), and whether it ranks or warns.
 */
export const EDITING_QUALITY_DIMENSIONS = [
  {
    id: 'narrative_relevance',
    label: 'Narrative relevance',
    availableEvidence: ['transcript segments', 'topics (when provided)'],
    methodClass: 'heuristic',
    role: 'warns',
    limitations: 'No semantic LLM comprehension; cannot verify factual or domain importance.'
  },
  {
    id: 'context_completeness',
    label: 'Context completeness & dependencies',
    availableEvidence: ['transcript segments around candidate intervals'],
    methodClass: 'deterministic_pattern',
    role: 'ranks_and_warns',
    limitations: 'English phrase/step heuristics only; cannot resolve visual pronouns without vision models.'
  },
  {
    id: 'redundancy_vs_recap',
    label: 'Redundancy vs deliberate recap',
    availableEvidence: ['transcript token overlap', 'recap discourse cues'],
    methodClass: 'heuristic',
    role: 'warns',
    limitations: 'Lexical Jaccard overlap only; paraphrased repetition is not detected.'
  },
  {
    id: 'speech_and_pacing',
    label: 'Speech & pacing safety',
    availableEvidence: ['silencedetect pauses/speech', 'transcript segment edges', 'adjacent scdet events'],
    methodClass: 'deterministic',
    role: 'ranks_and_warns',
    limitations: 'Cannot hear vocal inflection, breath, or rhetorical timing.'
  },
  {
    id: 'visual_explanatory_value',
    label: 'Visual & explanatory value',
    availableEvidence: ['freezedetect', 'blackdetect', 'scdet scores and burst density'],
    methodClass: 'deterministic',
    role: 'ranks_and_warns',
    limitations: 'No built-in OCR or screen-content understanding without an external provider.'
  },
  {
    id: 'presenter_graphic_composition',
    label: 'Presenter & graphic composition',
    availableEvidence: ['EDL segments', 'presenter PiP geometry', 'existing graphics', 'caption safe box'],
    methodClass: 'deterministic',
    role: 'warns',
    limitations: 'Bounding-box overlap check only; does not analyze underlying screen text.'
  },
  {
    id: 'timeline_and_continuity',
    label: 'Timeline & continuity',
    availableEvidence: ['EDL segment bounds', 'sourceIn/sourceOut trims', 'sync offsets & verification provenance'],
    methodClass: 'deterministic',
    role: 'ranks_and_warns',
    limitations: 'Relies on upstream sync provenance; does not re-measure perceptual lip-sync.'
  },
  {
    id: 'confidence_and_evidence_quality',
    label: 'Confidence & evidence quality',
    availableEvidence: ['evidence pointers', 'detection method', 'sync provenance', 'mapping status'],
    methodClass: 'deterministic',
    role: 'ranks_and_warns',
    limitations: 'Priority index (0-100) orders human review; it is not an AI probability or quality score.'
  }
];

/**
 * Exact action allow-list understood by `buildProposedEdl` and the current EDL/render pipeline.
 * Any action outside this map MUST be rejected rather than silently converted to a no-op.
 */
export const SUPPORTED_PROPOSED_ACTIONS = {
  add_lower_third: {
    executionMode: 'edl_graphic_patch',
    directEdlPatch: true,
    label: 'Adds a lower-third overlay to EDL graphics (requires explicit approval).'
  },
  add_callout: {
    executionMode: 'edl_graphic_patch',
    directEdlPatch: true,
    label: 'Adds a callout overlay to EDL graphics (requires explicit approval).'
  },
  add_highlight: {
    executionMode: 'edl_graphic_patch',
    directEdlPatch: true,
    label: 'Adds a highlight overlay to EDL graphics (requires explicit approval).'
  },
  trim_pause: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual timeline trimming; does not automatically rewrite synced segments.'
  },
  trim_freeze: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual timeline review; does not automatically rewrite synced segments.'
  },
  review_black: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual black-frame inspection.'
  },
  review_audio: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual audio review.'
  },
  review_transition: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual transition or layout review.'
  },
  review_sync: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual synchronization verification.'
  },
  review_repetition: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual review of potentially repeated narration.'
  },
  review_content: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded for manual editorial review of semantic content evidence.'
  },
  add_chapter: {
    executionMode: 'manual_review_operation',
    directEdlPatch: false,
    label: 'Recorded as a chapter marker suggestion (EDL chapter rendering is manual).'
  }
};

export function describeActionSupport(actionType) {
  const info = SUPPORTED_PROPOSED_ACTIONS[actionType] ?? null;
  if (!info) {
    return {
      actionSupported: false,
      executionMode: 'unsupported',
      directEdlPatch: false,
      supportNote: `Action "${actionType}" is not supported by the current EDL/render pipeline.`
    };
  }
  return {
    actionSupported: true,
    executionMode: info.executionMode,
    directEdlPatch: info.directEdlPatch,
    supportNote: info.label
  };
}

const CONTEXT_PATTERNS = [
  { kind: 'deictic_reference', regex: /\b(this|that|these|those|here|there|above|below)\b/i, label: 'References prior/visual context ("this/that/here/above")' },
  { kind: 'visual_reference', regex: /\b(as (?:you can see|shown)|look at|on (?:the )?screen|right here|click (?:here|this|that|next)|notice)\b/i, label: 'Points to visible on-screen content' },
  { kind: 'sequential_step', regex: /\b(step\s*(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)|first|second|third|next|then|finally|after that|before that|previously|earlier)\b/i, label: 'Part of a numbered or sequential step' },
  { kind: 'causal_link', regex: /\b(therefore|because of this|so now|as a result|which means|that's why|that is why)\b/i, label: 'Depends logically on the preceding explanation' }
];

const RECAP_PATTERNS = [
  /\b(to recap|in summary|to summarize|as a reminder|remember that|quick recap|wrapping up|key takeaway|again,|once again|let's review|just to confirm)\b/i
];

const REFLECTION_PAUSE_PATTERNS = [
  /\b(take a (?:look|moment|second)|notice how|let'?s see what happens|give it a (?:second|moment)|wait for (?:it|this)|read through this|pause here|watch what happens)\b/i
];

const INCOMPLETE_CLAUSE_PATTERN =
  /(\.\.\.|…|—)\s*$|(?:\b(?:because|although|unless|since|while|if|so that|for example|such as|including|and|but|or|then|so)\s*[,;:]?\s*)$/i;

const SETUP_LEAD_PATTERN =
  /\b(for example|here(?:'s| is) (?:how|why|what)|let(?:'s| us) (?:see|check|look at))\b/i;

const EXPLICIT_BACKWARD_REF_PATTERN =
  /\b(the previous (?:one|step|section|example)|as shown (?:here|above)|earlier step|mentioned (?:above|earlier))\b/i;

const WEAK_BACKWARD_REF_PATTERN =
  /\b(this|that|it|these|those|they)\b/i;

const VISUAL_DEMO_REF_PATTERN =
  /\b(as (?:you can see|shown)|look at|on (?:the )?screen|right here|click (?:here|this|that|next)|notice)\b/i;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'from', 'they', 'will', 'would', 'can', 'could',
  'just', 'into', 'our', 'out', 'all', 'one', 'two', 'now', 'then', 'when', 'what',
  'here', 'there', 'also', 'very', 'about', 'like', 'some', 'more', 'its', "it's",
  'going', 'gonna', 'okay', 'yeah', 'well', 'let', "let's", 'been', 'being', 'over'
]);

/**
 * Resolves a source event onto the canonical EDL timeline cleanly, respecting:
 * - explicit EDL segment `sourceIn`/`sourceOut` trims (via `mapSourceIntervalToEdlTimeline`)
 * - stream sync offsets (`project.sync.results[streamId].offsetSeconds`)
 * Never silently reports raw source timestamps as EDL timestamps when unmapped or trimmed out.
 */
export function resolveEventTimeMapping(event, { project = null, kind = 'interval' } = {}) {
  const edl = project?.edl ?? null;
  const streamId = event.streamId ?? null;
  const sourceId = event.sourceId ?? null;
  const rawSrcStart = toFiniteOrNull(event.sourceStartSeconds ?? event.sourceTimeSeconds);
  const rawSrcEnd = toFiniteOrNull(event.sourceEndSeconds ?? event.sourceTimeSeconds ?? rawSrcStart);
  const rawTlStart = toFiniteOrNull(event.timelineStartSeconds ?? event.timelineTimeSeconds);
  const rawTlEnd = toFiniteOrNull(event.timelineEndSeconds ?? event.timelineTimeSeconds ?? rawTlStart);
  const syncResult = streamId ? project?.sync?.results?.[streamId] ?? null : null;
  const syncOffset = toFiniteOrNull(syncResult?.offsetSeconds);

  // Instantaneous events (e.g., scdet point) get a tiny span for segment intersection
  const probeStart = rawSrcStart;
  const probeEnd = rawSrcEnd != null && rawSrcStart != null && rawSrcEnd > rawSrcStart ? rawSrcEnd : rawSrcStart != null ? rawSrcStart + 0.08 : null;

  if (edl?.segments?.length && probeStart != null && probeEnd != null && (streamId || sourceId)) {
    const mapped = mapSourceIntervalToEdlTimeline(edl, {
      streamId,
      sourceId,
      sourceStartSeconds: probeStart,
      sourceEndSeconds: probeEnd
    });

    if (mapped.length > 0) {
      const first = mapped[0];
      const last = mapped[mapped.length - 1];
      const tlStart = roundSec(first.timelineStartSeconds);
      const tlEnd = kind === 'point' ? tlStart : roundSec(last.timelineEndSeconds);
      const clipped =
        rawSrcStart != null &&
        rawSrcEnd != null &&
        (first.sourceStartSeconds > rawSrcStart + 0.05 || last.sourceEndSeconds < rawSrcEnd - 0.05);
      return {
        status: clipped ? 'mapped_edl_clipped' : 'mapped_edl',
        timelineStartSeconds: tlStart,
        timelineEndSeconds: tlEnd,
        sourceStartSeconds: rawSrcStart,
        sourceEndSeconds: rawSrcEnd,
        syncOffsetSeconds: syncOffset,
        segmentIds: mapped.map(m => m.segmentId),
        note: clipped
          ? `Partially inside EDL trim range (${mapped.map(m => m.segmentId).join(', ')}); mapped span clamped to active timeline.`
          : `Mapped onto EDL segment(s): ${mapped.map(m => m.segmentId).join(', ')}.`
      };
    }

    // Event belongs to a source referenced in the EDL, but falls outside all kept sourceIn/sourceOut ranges
    const sourceReferencedInEdl = edl.segments.some(seg =>
      [seg.audio, seg.video, seg.presenter].some(
        t => t && !t.muted && ((streamId && t.streamId === streamId) || (!streamId && sourceId && t.mediaId === sourceId))
      )
    );
    if (sourceReferencedInEdl) {
      return {
        status: 'outside_edl_trim',
        timelineStartSeconds: null,
        timelineEndSeconds: null,
        sourceStartSeconds: rawSrcStart,
        sourceEndSeconds: rawSrcEnd,
        syncOffsetSeconds: syncOffset,
        segmentIds: [],
        note: `Source interval (${roundSec(rawSrcStart)}s-${roundSec(rawSrcEnd)}s) lies outside the active EDL trim range.`
      };
    }
  }

  // No EDL segment mapping available: use explicit sync-projected timeline timestamp if provided
  if (rawTlStart != null) {
    return {
      status: syncOffset != null ? 'sync_projected' : 'timeline_provided',
      timelineStartSeconds: roundSec(rawTlStart),
      timelineEndSeconds: roundSec(rawTlEnd ?? rawTlStart),
      sourceStartSeconds: rawSrcStart,
      sourceEndSeconds: rawSrcEnd,
      syncOffsetSeconds: syncOffset,
      segmentIds: [],
      note:
        syncOffset != null
          ? `Projected using stream sync offset (${syncOffset >= 0 ? '+' : ''}${roundSec(syncOffset)}s).`
          : 'Uses provided timeline timestamp (no EDL segment trim mapping applied).'
    };
  }

  // Sync offset exists, compute projection honestly (never conflate with unaligned source time)
  if (rawSrcStart != null && syncOffset != null) {
    const pStart = roundSec(Math.max(0, rawSrcStart + syncOffset));
    const pEnd = roundSec(Math.max(pStart, (rawSrcEnd ?? rawSrcStart) + syncOffset));
    return {
      status: 'sync_projected',
      timelineStartSeconds: pStart,
      timelineEndSeconds: pEnd,
      sourceStartSeconds: rawSrcStart,
      sourceEndSeconds: rawSrcEnd,
      syncOffsetSeconds: syncOffset,
      segmentIds: [],
      note: `Projected from source time using sync offset (${syncOffset >= 0 ? '+' : ''}${roundSec(syncOffset)}s).`
    };
  }

  return {
    status: 'source_only_unmapped',
    timelineStartSeconds: null,
    timelineEndSeconds: null,
    sourceStartSeconds: rawSrcStart,
    sourceEndSeconds: rawSrcEnd,
    syncOffsetSeconds: syncOffset,
    segmentIds: [],
    note: 'Unmapped source timestamp only (no sync offset or EDL segment mapping available).'
  };
}

/**
 * Projects a candidate's evidence item into the EDL timeline frame when `project.edl` is available,
 * ensuring candidate and evidence intervals are always compared in the same coordinate frame.
 * Falls back to provided timeline/source fields when no project EDL mapping exists.
 */
function resolveEvidenceInterval(item, { project = null, kind = 'interval' } = {}) {
  if (!item || typeof item !== 'object') return null;
  if (project?.edl?.segments?.length) {
    const mapped = resolveEventTimeMapping(item, { project, kind });
    if (mapped.status === 'outside_edl_trim') return null;
    if (mapped.timelineStartSeconds != null) {
      const end = kind === 'point'
        ? mapped.timelineStartSeconds
        : (mapped.timelineEndSeconds ?? mapped.timelineStartSeconds);
      return {
        start: mapped.timelineStartSeconds,
        end,
        mappingStatus: mapped.status
      };
    }
  }
  const start = toFiniteOrNull(item.timelineStartSeconds ?? item.timelineTimeSeconds ?? item.sourceStartSeconds ?? item.sourceTimeSeconds);
  const end = kind === 'point'
    ? start
    : toFiniteOrNull(item.timelineEndSeconds ?? item.timelineTimeSeconds ?? item.sourceEndSeconds ?? item.sourceTimeSeconds ?? start);
  if (start == null || end == null) return null;
  return { start, end, mappingStatus: null };
}

/**
 * Computes a speech-boundary-safe trim window inside a candidate pause/freeze interval.
 * Preserves configurable breathing room around adjacent transcript/speech boundaries
 * so cuts never clip the start or end of spoken words.
 * When `project` (with EDL segments) is provided, all `speechIntervals` and `captions`
 * are mapped onto the same EDL timeline coordinate frame as `startTime`/`endTime`.
 */
export function computeSafeTrimWindow({
  startTime,
  endTime,
  speechIntervals = [],
  captions = [],
  project = null,
  leadingPadSeconds = 0.2,
  trailingPadSeconds = 0.2,
  minRemovableSeconds = 0.4
}) {
  if (startTime == null || endTime == null || endTime <= startTime) {
    return {
      safe: false,
      trimStartSeconds: null,
      trimEndSeconds: null,
      removableSeconds: 0,
      speechOverlap: false,
      leadingPadSeconds,
      trailingPadSeconds,
      reason: 'Missing or invalid timeline interval; cannot compute a safe trim window.'
    };
  }

  const allSpeech = [
    ...speechIntervals.map(s => {
      const span = resolveEvidenceInterval(s, { project, kind: 'interval' });
      return span ? { ...span, kind: 'speech' } : null;
    }),
    ...captions.map(c => {
      const span = resolveEvidenceInterval(c, { project, kind: 'interval' });
      return span ? { ...span, kind: 'transcript' } : null;
    })
  ].filter(x => x && x.start != null && x.end != null && x.end > x.start);

  // Check for direct speech/transcript overlap inside candidate interval
  const overlapping = allSpeech.filter(s => Math.min(s.end, endTime) - Math.max(s.start, startTime) > 0.05);
  if (overlapping.length > 0) {
    return {
      safe: false,
      trimStartSeconds: null,
      trimEndSeconds: null,
      removableSeconds: 0,
      speechOverlap: true,
      leadingPadSeconds,
      trailingPadSeconds,
      reason: `Overlaps ${overlapping.length} active speech/transcript interval(s); do not cut automatically.`
    };
  }

  // Clamp inward by speech-boundary padding where speech ends just before or starts just after
  const hasSpeechBefore = allSpeech.some(s => s.end <= startTime + 0.05 && startTime - s.end <= 0.5);
  const hasSpeechAfter = allSpeech.some(s => s.start >= endTime - 0.05 && s.start - endTime <= 0.5);

  const effectiveLead = hasSpeechBefore ? leadingPadSeconds : Math.min(0.1, leadingPadSeconds);
  const effectiveTrail = hasSpeechAfter ? trailingPadSeconds : Math.min(0.1, trailingPadSeconds);

  const trimStart = roundSec(startTime + effectiveLead);
  const trimEnd = roundSec(endTime - effectiveTrail);
  const removable = roundSec(Math.max(0, trimEnd - trimStart));

  if (removable < minRemovableSeconds) {
    return {
      safe: false,
      trimStartSeconds: null,
      trimEndSeconds: null,
      removableSeconds: removable,
      speechOverlap: false,
      leadingPadSeconds: effectiveLead,
      trailingPadSeconds: effectiveTrail,
      reason: `After preserving speech-boundary padding (${effectiveLead}s/${effectiveTrail}s), only ${removable}s remains (< ${minRemovableSeconds}s minimum cut).`
    };
  }

  return {
    safe: true,
    trimStartSeconds: trimStart,
    trimEndSeconds: trimEnd,
    removableSeconds: removable,
    speechOverlap: false,
    leadingPadSeconds: effectiveLead,
    trailingPadSeconds: effectiveTrail,
    reason: `Safe interior window preserves ${effectiveLead}s lead and ${effectiveTrail}s tail around neighboring speech boundaries.`
  };
}

/**
 * Detects bounded, deterministic context-dependency links across adjacent transcript/caption
 * spans using canonical timeline mapping. Never infers arbitrary semantics or calls an LLM.
 *
 * Returns `{ dependencies, uncertainty }` where each dependency distinguishes:
 * - `dependencyStatus: 'supported'` (explicit structural/relational evidence)
 * - `dependencyStatus: 'possible'` (weak/ambiguous evidence — must not over-protect edits)
 */
export function detectAdjacentSpanDependencies({
  captions = [],
  shotBoundaries = [],
  noisyBurstIds = null,
  project = null,
  maxGapSeconds = 2.0,
  startTime = null,
  endTime = null,
  lookaroundSeconds = 3.0
} = {}) {
  const dependencies = [];
  const uncertainty = [];
  if (!Array.isArray(captions) || captions.length < 2) {
    if (!Array.isArray(captions) || captions.length === 0) {
      uncertainty.push('No transcript captions available for adjacent-span dependency linking.');
    }
    return { dependencies, uncertainty };
  }

  let skippedUnmapped = 0;
  let skippedMissingText = 0;
  let missingIdCount = 0;

  const resolved = [];
  for (const cap of captions) {
    if (!cap || typeof cap !== 'object') continue;
    const text = String(cap.text ?? '').trim();
    if (!text) {
      skippedMissingText += 1;
      continue;
    }
    const span = resolveEvidenceInterval(cap, { project, kind: 'interval' });
    if (!span || span.start == null || span.end == null || span.end < span.start) {
      skippedUnmapped += 1;
      continue;
    }
    const hasId = typeof cap.id === 'string' && cap.id.trim().length > 0;
    if (!hasId) missingIdCount += 1;
    resolved.push({
      id: hasId ? cap.id.trim() : null,
      text,
      start: span.start,
      end: span.end,
      mappingStatus: span.mappingStatus ?? null
    });
  }

  if (skippedMissingText > 0) {
    uncertainty.push(`Skipped ${skippedMissingText} caption span(s) with missing text.`);
  }
  if (skippedUnmapped > 0) {
    uncertainty.push(`Skipped ${skippedUnmapped} caption span(s) without valid timeline mapping.`);
  }
  if (missingIdCount > 0) {
    uncertainty.push(`${missingIdCount} caption span(s) lacked explicit span IDs; fallback timestamp keys were used.`);
  }

  // Sort canonically by timeline interval (never trust raw input array order).
  resolved.sort((a, b) =>
    a.start - b.start ||
    a.end - b.end ||
    String(a.id ?? '').localeCompare(String(b.id ?? '')) ||
    a.text.localeCompare(b.text)
  );

  const hasShots = Array.isArray(shotBoundaries) && shotBoundaries.length > 0;
  const resolvedNoisyIds =
    noisyBurstIds instanceof Set
      ? noisyBurstIds
      : hasShots
        ? detectNoisySceneBursts(shotBoundaries, { project })
        : new Set();

  const findMeaningfulShotNear = (sStart, sEnd) => {
    if (!hasShots) return null;
    for (const sb of shotBoundaries) {
      if (sb?.id && resolvedNoisyIds.has(sb.id)) continue;
      const span = resolveEvidenceInterval(sb, { project, kind: 'point' });
      const t = span?.start ?? null;
      const minScore = Number.isFinite(sb?.parameters?.sceneThreshold)
        ? sb.parameters.sceneThreshold
        : DEFAULT_VISUAL_PARAMS.sceneThreshold;
      if (t != null && t >= sStart - 0.5 && t <= sEnd + 0.5 && (sb.score == null || sb.score >= minScore)) {
        return { id: sb.id ?? null, time: t, score: sb.score ?? null };
      }
    }
    return null;
  };

  const winStart = startTime != null ? Math.max(0, startTime - lookaroundSeconds) : null;
  const winEnd = startTime != null ? (endTime ?? startTime) + lookaroundSeconds : null;

  const seen = new Set();
  const pushDep = ({ kind, status, label, matchedText, sourceSpan, dependentSpan, confidence, extraRefs = [], itemUncertainty = [] }) => {
    const depStart = roundSec(Math.min(sourceSpan.start, dependentSpan.start));
    const depEnd = roundSec(Math.max(sourceSpan.end, dependentSpan.end));
    if (winStart != null && winEnd != null && (depEnd < winStart || depStart > winEnd)) return;

    const srcKey = sourceSpan.id ?? `${roundSec(sourceSpan.start)}-${roundSec(sourceSpan.end)}`;
    const tgtKey = dependentSpan.id ?? `${roundSec(dependentSpan.start)}-${roundSec(dependentSpan.end)}`;
    const dedupKey = `${kind}:${srcKey}->${tgtKey}:${String(matchedText ?? '').toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);

    const evidenceRefs = [];
    for (const ref of [sourceSpan.id, dependentSpan.id, ...extraRefs]) {
      if (ref && !evidenceRefs.includes(ref)) evidenceRefs.push(ref);
    }
    const notes = [...itemUncertainty];
    if (!sourceSpan.id || !dependentSpan.id) {
      notes.push('One or both linked spans lacked explicit IDs.');
    }

    dependencies.push({
      kind,
      dependencyStatus: status,
      methodClass: 'deterministic_pattern',
      label,
      matchedText: String(matchedText ?? ''),
      captionId: dependentSpan.id ?? sourceSpan.id ?? null,
      sourceSpanIds: sourceSpan.id ? [sourceSpan.id] : [],
      dependentSpanIds: dependentSpan.id ? [dependentSpan.id] : [],
      evidenceRefs,
      timelineStartSeconds: depStart,
      timelineEndSeconds: depEnd,
      sourceTimelineStartSeconds: roundSec(sourceSpan.start),
      sourceTimelineEndSeconds: roundSec(sourceSpan.end),
      dependentTimelineStartSeconds: roundSec(dependentSpan.start),
      dependentTimelineEndSeconds: roundSec(dependentSpan.end),
      excerpt: `${sourceSpan.text.slice(0, 60)} -> ${dependentSpan.text.slice(0, 60)}`,
      confidence,
      uncertainty: notes
    });
  };

  for (let i = 0; i < resolved.length - 1; i++) {
    const prev = resolved[i];
    const next = resolved[i + 1];
    const gap = next.start - prev.end;
    if (gap > maxGapSeconds || gap < -0.5) continue;

    // 1. Incomplete clause continued by the next adjacent span
    const contMatch = prev.text.match(INCOMPLETE_CLAUSE_PATTERN);
    if (contMatch) {
      const startsLower = /^[a-z]/.test(next.text);
      pushDep({
        kind: 'sentence_continuation',
        status: startsLower ? 'supported' : 'possible',
        label: 'Sentence or clause appears to continue into the next adjacent span',
        matchedText: contMatch[0].trim(),
        sourceSpan: prev,
        dependentSpan: next,
        confidence: startsLower
          ? { level: 'medium', score: null, basis: 'adjacent-incomplete-clause-lowercase-continuation' }
          : { level: 'low', score: null, basis: 'adjacent-incomplete-clause-ambiguous-continuation' },
        itemUncertainty: startsLower
          ? []
          : ['Next span begins with a capital letter; continuation is plausible but ambiguous.']
      });
    }

    // 2. Question or setup lead followed by explanation/answer
    const nextWordCount = next.text.split(/\s+/).filter(Boolean).length;
    if (nextWordCount >= 2) {
      const isQuestion = /\?\s*$/.test(prev.text);
      const setupMatch = !isQuestion ? prev.text.match(SETUP_LEAD_PATTERN) : null;
      if (isQuestion || setupMatch) {
        pushDep({
          kind: 'setup_follow_up',
          status: 'supported',
          label: isQuestion
            ? 'Spoken question followed by linked explanation in next span'
            : 'Setup phrase followed by linked explanation in next span',
          matchedText: isQuestion ? '?' : setupMatch[0],
          sourceSpan: prev,
          dependentSpan: next,
          confidence: {
            level: 'medium',
            score: null,
            basis: isQuestion ? 'adjacent-question-answer-pair' : 'adjacent-setup-explanation-pair'
          }
        });
      }
    }

    // 3. Explicit vs weak backward reference to previous span
    const explicitRef = next.text.match(EXPLICIT_BACKWARD_REF_PATTERN);
    if (explicitRef) {
      pushDep({
        kind: 'backward_reference',
        status: 'supported',
        label: 'Explicitly references the preceding spoken span',
        matchedText: explicitRef[0],
        sourceSpan: prev,
        dependentSpan: next,
        confidence: { level: 'medium', score: null, basis: 'explicit-relational-reference' }
      });
    } else {
      const weakRef = next.text.match(WEAK_BACKWARD_REF_PATTERN);
      if (weakRef) {
        pushDep({
          kind: 'backward_reference',
          status: 'possible',
          label: 'Possible pronoun reference to preceding span (ambiguous)',
          matchedText: weakRef[0],
          sourceSpan: prev,
          dependentSpan: next,
          confidence: { level: 'low', score: null, basis: 'ambiguous-backward-reference' },
          itemUncertainty: [
            'Weak pronoun/deictic reference alone does not prove semantic dependency on the previous span.'
          ]
        });
      }
    }

    // 4. Recap cue bridging directly from the preceding span
    const recapCue = RECAP_PATTERNS.map(r => next.text.match(r)).find(Boolean);
    if (recapCue) {
      pushDep({
        kind: 'recap_bridge',
        status: 'supported',
        label: 'Recap phrase connects directly from the preceding span',
        matchedText: recapCue[0],
        sourceSpan: prev,
        dependentSpan: next,
        confidence: { level: 'medium', score: null, basis: 'adjacent-recap-bridge' }
      });
    }

    // 5. Visual demo reference corroborated by an actual non-noisy shot boundary
    const visMatch = next.text.match(VISUAL_DEMO_REF_PATTERN) || prev.text.match(VISUAL_DEMO_REF_PATTERN);
    if (visMatch) {
      const shotHit = findMeaningfulShotNear(Math.min(prev.start, next.start), Math.max(prev.end, next.end));
      if (shotHit) {
        pushDep({
          kind: 'visual_demo_reference',
          status: 'supported',
          label: 'Spoken visual cue corroborated by a non-noisy scene transition',
          matchedText: visMatch[0],
          sourceSpan: prev,
          dependentSpan: next,
          extraRefs: shotHit.id ? [shotHit.id] : [],
          confidence: { level: 'medium', score: null, basis: 'visual-cue-with-shot-boundary' }
        });
      }
    }
  }

  dependencies.sort((a, b) =>
    a.timelineStartSeconds - b.timelineStartSeconds ||
    a.timelineEndSeconds - b.timelineEndSeconds ||
    a.kind.localeCompare(b.kind) ||
    a.matchedText.localeCompare(b.matchedText)
  );

  return { dependencies, uncertainty };
}

/**
 * Detects context-dependency markers in transcript segments near a timeline interval,
 * including supported adjacent-span context links (excluding weak/ambiguous pronouns
 * from adjacent-span escalation so unrelated intervals are not over-protected).
 */
export function detectContextDependencies({
  startTime,
  endTime,
  captions = [],
  shotBoundaries = [],
  noisyBurstIds = null,
  project = null,
  lookaroundSeconds = 3.0
}) {
  if (startTime == null) return [];
  const winStart = Math.max(0, startTime - lookaroundSeconds);
  const winEnd = (endTime ?? startTime) + lookaroundSeconds;

  const hits = [];
  const seen = new Set();
  for (const cap of captions) {
    const span = resolveEvidenceInterval(cap, { project, kind: 'interval' });
    if (!span) continue;
    const cStart = span.start;
    const cEnd = span.end;
    if (cEnd < winStart || cStart > winEnd) continue;
    const text = String(cap.text ?? '').trim();
    if (!text) continue;

    const idPart = typeof cap.id === 'string' && cap.id.trim() ? cap.id.trim() : `${roundSec(cStart)}-${roundSec(cEnd)}`;
    const hasId = typeof cap.id === 'string' && cap.id.trim().length > 0;
    for (const pat of CONTEXT_PATTERNS) {
      const m = text.match(pat.regex);
      if (m) {
        const key = `${idPart}:${pat.kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const isWeak = pat.kind === 'deictic_reference';
        hits.push({
          kind: pat.kind,
          dependencyStatus: isWeak ? 'possible' : 'supported',
          methodClass: 'deterministic_pattern',
          label: pat.label,
          matchedText: m[0],
          captionId: hasId ? cap.id.trim() : null,
          sourceSpanIds: hasId ? [cap.id.trim()] : [],
          dependentSpanIds: [],
          evidenceRefs: hasId ? [cap.id.trim()] : [],
          timelineStartSeconds: roundSec(cStart),
          timelineEndSeconds: roundSec(cEnd),
          excerpt: text.slice(0, 120),
          confidence: isWeak
            ? { level: 'low', score: null, basis: 'single-span-deictic-cue' }
            : { level: 'low', score: null, basis: `single-span-pattern:${pat.kind}` },
          uncertainty: [
            ...(isWeak ? ['Deictic word alone is ambiguous without linked context.'] : []),
            ...(!hasId ? ['Caption span lacked an explicit ID.'] : [])
          ]
        });
      }
    }
  }

  // Append only supported adjacent-span links to avoid over-protecting on weak pronouns.
  const adjacent = detectAdjacentSpanDependencies({
    captions,
    shotBoundaries,
    noisyBurstIds,
    project,
    startTime,
    endTime,
    lookaroundSeconds
  });
  for (const dep of adjacent.dependencies) {
    if (dep.dependencyStatus !== 'supported') continue;
    const dedupKey = `adj:${dep.kind}:${dep.sourceSpanIds.join(',')}->${dep.dependentSpanIds.join(',')}:${dep.timelineStartSeconds}-${dep.timelineEndSeconds}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    hits.push(dep);
  }

  return hits;
}

/**
 * Classifies whether a pause appears potentially deliberate (after a question,
 * recap/conclusion cue, reflection prompt, incomplete mid-thought clause, or
 * non-noisy meaningful scene change) rather than plain dead air.
 *
 * Returns backward-compatible `{ likelyDeliberate, reasons }` plus provider-neutral
 * structured observation metadata (`observationType`, `methodClass`, `signals`,
 * `evidenceRefs`, `ignoredNoisySceneCount`, `confidence`, `uncertainty`).
 * Strictly local and deterministic — never claims LLM comprehension.
 */
export function assessDeliberatePause({
  startTime,
  endTime,
  captions = [],
  shotBoundaries = [],
  noisyBurstIds = null,
  project = null
}) {
  const reasons = [];
  const signals = [];
  const evidenceRefs = [];
  const uncertainty = [];
  const addRef = id => {
    if (id && !evidenceRefs.includes(id)) evidenceRefs.push(id);
  };

  if (startTime == null) {
    return {
      observationType: 'deliberate_pause_assessment',
      methodClass: 'deterministic_no_signal',
      likelyDeliberate: false,
      reasons,
      signals,
      evidenceRefs,
      ignoredNoisySceneCount: 0,
      confidence: { level: 'uncalibrated', score: null, basis: 'missing-timeline-coordinate' },
      uncertainty: ['Missing timeline start timestamp; cannot evaluate surrounding context.']
    };
  }

  const hasCaptions = Array.isArray(captions) && captions.length > 0;
  const hasShots = Array.isArray(shotBoundaries) && shotBoundaries.length > 0;
  if (!hasCaptions) {
    uncertainty.push('No transcript captions available for speech-context pause evaluation.');
  }
  if (!hasShots) {
    uncertainty.push('No visual shot boundaries available to check for transition beats.');
  }

  const prevCaps = (captions ?? [])
    .map(c => {
      const span = resolveEvidenceInterval(c, { project, kind: 'interval' });
      return {
        id: c.id ?? null,
        text: String(c.text ?? '').trim(),
        start: span?.start ?? null,
        end: span?.end ?? null
      };
    })
    .filter(c => c.text && c.end != null && c.end <= startTime + 0.25 && startTime - c.end <= 1.2)
    .sort((a, b) => b.end - a.end);

  if (prevCaps.length > 0) {
    const prevCap = prevCaps[0];
    const prev = prevCap.text;
    const excerpt = prev.slice(0, 120);
    if (/\?\s*$/.test(prev)) {
      reasons.push('Immediately follows a spoken question (may be deliberate reflection pause).');
      signals.push({
        kind: 'spoken_question',
        basis: 'deterministic_pattern',
        evidenceRefId: prevCap.id,
        timelineStartSeconds: prevCap.start != null ? roundSec(prevCap.start) : null,
        timelineEndSeconds: prevCap.end != null ? roundSec(prevCap.end) : null,
        excerpt
      });
      addRef(prevCap.id);
    }
    if (RECAP_PATTERNS.some(r => r.test(prev))) {
      reasons.push('Follows a recap or conclusion cue (may give viewers time to absorb summary).');
      signals.push({
        kind: 'recap_cue',
        basis: 'deterministic_pattern',
        evidenceRefId: prevCap.id,
        timelineStartSeconds: prevCap.start != null ? roundSec(prevCap.start) : null,
        timelineEndSeconds: prevCap.end != null ? roundSec(prevCap.end) : null,
        excerpt
      });
      addRef(prevCap.id);
    }
    if (REFLECTION_PAUSE_PATTERNS.some(r => r.test(prev))) {
      reasons.push('Follows a viewer-attention or reflection prompt (pause may let viewers inspect the screen).');
      signals.push({
        kind: 'reflection_prompt',
        basis: 'deterministic_pattern',
        evidenceRefId: prevCap.id,
        timelineStartSeconds: prevCap.start != null ? roundSec(prevCap.start) : null,
        timelineEndSeconds: prevCap.end != null ? roundSec(prevCap.end) : null,
        excerpt
      });
      addRef(prevCap.id);
    }
    if (!/\?\s*$/.test(prev) && INCOMPLETE_CLAUSE_PATTERN.test(prev)) {
      reasons.push('Follows an incomplete or trailing mid-thought clause (trimming risks jarring phrasing).');
      signals.push({
        kind: 'incomplete_clause',
        basis: 'deterministic_pattern',
        evidenceRefId: prevCap.id,
        timelineStartSeconds: prevCap.start != null ? roundSec(prevCap.start) : null,
        timelineEndSeconds: prevCap.end != null ? roundSec(prevCap.end) : null,
        excerpt
      });
      addRef(prevCap.id);
    }
  }

  const resolvedNoisyIds =
    noisyBurstIds instanceof Set
      ? noisyBurstIds
      : hasShots
        ? detectNoisySceneBursts(shotBoundaries, { project })
        : new Set();

  let ignoredNoisySceneCount = 0;
  let meaningfulSceneHit = null;
  for (const sb of shotBoundaries ?? []) {
    const span = resolveEvidenceInterval(sb, { project, kind: 'point' });
    const t = span?.start ?? null;
    const minScore = Number.isFinite(sb?.parameters?.sceneThreshold)
      ? sb.parameters.sceneThreshold
      : DEFAULT_VISUAL_PARAMS.sceneThreshold;
    const isNear = t != null && t >= startTime - 0.5 && t <= (endTime ?? startTime) + 0.5;
    if (!isNear || (sb.score != null && sb.score < minScore)) continue;
    if (sb.id && resolvedNoisyIds.has(sb.id)) {
      ignoredNoisySceneCount += 1;
      continue;
    }
    if (!meaningfulSceneHit) {
      meaningfulSceneHit = { sb, time: t };
    }
  }

  if (meaningfulSceneHit) {
    reasons.push('Coincides with a visual scene change (may cover a slide/transition beat).');
    signals.push({
      kind: 'meaningful_scene_change',
      basis: 'deterministic',
      evidenceRefId: meaningfulSceneHit.sb.id ?? null,
      timelineStartSeconds: roundSec(meaningfulSceneHit.time),
      timelineEndSeconds: roundSec(meaningfulSceneHit.time),
      score: meaningfulSceneHit.sb.score ?? null
    });
    addRef(meaningfulSceneHit.sb.id ?? null);
  }
  if (ignoredNoisySceneCount > 0) {
    uncertainty.push(
      `Ignored ${ignoredNoisySceneCount} rapid visual-burst scene event(s) near this pause (likely scroll/animation churn, not a transition beat).`
    );
  }

  const hasSpeechCue = signals.some(s => s.basis === 'deterministic_pattern');
  const hasVisualCue = signals.some(s => s.kind === 'meaningful_scene_change');
  const methodClass = hasSpeechCue
    ? 'deterministic_pattern'
    : hasVisualCue
      ? 'deterministic'
      : 'deterministic_no_signal';

  const confidence =
    signals.length >= 2 || (hasSpeechCue && hasVisualCue)
      ? { level: 'medium', score: null, basis: 'multiple-local-context-signals' }
      : signals.length === 1
        ? { level: 'low', score: null, basis: `single-local-signal:${signals[0].kind}` }
        : { level: 'uncalibrated', score: null, basis: 'no-deliberate-pause-signal' };

  return {
    observationType: 'deliberate_pause_assessment',
    methodClass,
    likelyDeliberate: reasons.length > 0,
    reasons,
    signals,
    evidenceRefs,
    ignoredNoisySceneCount,
    confidence,
    uncertainty
  };
}

/**
 * Unicode-safe significant-word tokenizer preserving Latin accents, Devanagari,
 * Kannada, and other scripts (including combining marks and internal apostrophes).
 * English stop words are applied only when language is explicitly English or when
 * the input is pure ASCII with no non-English language specified.
 */
export function tokenizeSignificant(text, { language = null } = {}) {
  const normalized = String(text ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s'’]/gu, ' ');
  const lang = typeof language === 'string' && language.trim() ? language.trim().toLowerCase() : null;
  const isPureAscii = /^[\x00-\x7F\s]*$/.test(normalized);
  const applyEnglishStopWords =
    lang === 'en' || lang === 'english' || (lang === null && isPureAscii);

  return normalized
    .split(/\s+/)
    .map(w => w.replace(/^['’]+|['’]+$/g, ''))
    .filter(w => {
      if (!w) return false;
      const charLen = Array.from(w).length;
      if (charLen < 3) return false;
      if (applyEnglishStopWords && STOP_WORDS.has(w)) return false;
      return true;
    });
}

/**
 * Lexical redundancy vs deliberate recap detector (provider-independent, zero LLM).
 * Uses Unicode-safe Jaccard overlap over significant tokens and explicit recap phrase markers.
 * When `project` is supplied, maps timestamps canonically via `resolveEventTimeMapping`
 * without leaking offsets across sources or fabricating coordinates for unmapped entries.
 * Always produces review-only candidates with explicit uncertainty caveats.
 */
export function detectRepetitionAndRecaps(
  captions = [],
  { minTokens = 4, minJaccard = 0.6, maxLookbackSegments = 20, project = null, language = null } = {}
) {
  const findings = [];
  const normalized = captions
    .map(c => {
      const mapping = project ? resolveEventTimeMapping(c, { project, kind: 'interval' }) : null;
      const start = project
        ? mapping?.timelineStartSeconds ?? null
        : toFiniteOrNull(c.timelineStartSeconds ?? c.sourceStartSeconds);
      const end = project
        ? mapping?.timelineEndSeconds ?? null
        : toFiniteOrNull(c.timelineEndSeconds ?? c.sourceEndSeconds);
      const mappingStatus = project ? mapping?.status ?? 'source_only_unmapped' : 'legacy_direct';
      return {
        raw: c,
        text: String(c.text ?? '').trim(),
        tokens: new Set(tokenizeSignificant(c.text, { language })),
        start,
        end,
        mappingStatus,
        sourceStartSeconds: toFiniteOrNull(c.sourceStartSeconds),
        sourceEndSeconds: toFiniteOrNull(c.sourceEndSeconds)
      };
    })
    .filter(x => x.text && x.start != null && x.end != null && x.end >= x.start);

  for (let i = 1; i < normalized.length; i++) {
    const cur = normalized[i];
    if (cur.tokens.size < minTokens) continue;
    const isRecap = RECAP_PATTERNS.some(r => r.test(cur.text));

    const startIdx = Math.max(0, i - maxLookbackSegments);
    let best = null;
    for (let j = startIdx; j < i; j++) {
      const prev = normalized[j];
      if (prev.tokens.size < minTokens) continue;
      let shared = 0;
      for (const tok of cur.tokens) {
        if (prev.tokens.has(tok)) shared++;
      }
      const union = cur.tokens.size + prev.tokens.size - shared;
      if (union <= 0) continue;
      const jaccard = shared / union;
      if (jaccard >= minJaccard && (!best || jaccard > best.jaccard)) {
        best = { prev, jaccard: roundSec(jaccard), shared };
      }
    }

    if (best) {
      findings.push({
        kind: isRecap ? 'deliberate_recap' : 'possible_repetition',
        current: cur.raw,
        prior: best.prev.raw,
        jaccard: best.jaccard,
        sharedTokens: best.shared,
        isRecapCue: isRecap,
        sourceStartSeconds: cur.sourceStartSeconds,
        sourceEndSeconds: cur.sourceEndSeconds,
        timelineStartSeconds: roundSec(cur.start),
        timelineEndSeconds: roundSec(cur.end),
        timeMappingStatus: cur.mappingStatus,
        priorSourceStartSeconds: best.prev.sourceStartSeconds,
        priorSourceEndSeconds: best.prev.sourceEndSeconds,
        priorStartSeconds: roundSec(best.prev.start),
        priorEndSeconds: roundSec(best.prev.end)
      });
    }
  }
  return findings;
}

/**
 * Identifies rapid bursts of scene changes (e.g., scrolling, animations, cursor flicker)
 * so noisy visual churn is distinguished from meaningful section transitions.
 */
export function detectNoisySceneBursts(shotBoundaries = [], { windowSeconds = 3.0, minBurstCount = 3, project = null } = {}) {
  const noisyIds = new Set();
  const points = shotBoundaries
    .map(sb => {
      if (project?.edl?.segments?.length) {
        const span = resolveEvidenceInterval(sb, { project, kind: 'point' });
        return { id: sb.id, time: span?.start ?? null };
      }
      return {
        id: sb.id,
        time: toFiniteOrNull(sb.timelineTimeSeconds ?? sb.sourceTimeSeconds)
      };
    })
    .filter(p => p.id && p.time != null)
    .sort((a, b) => a.time - b.time);

  for (let i = 0; i < points.length; i++) {
    let count = 1;
    const members = [points[i].id];
    for (let j = i + 1; j < points.length; j++) {
      if (points[j].time - points[i].time <= windowSeconds) {
        count++;
        members.push(points[j].id);
      } else {
        break;
      }
    }
    if (count >= minBurstCount) {
      for (const id of members) noisyIds.add(id);
    }
  }
  return noisyIds;
}

function rectsOverlap(a, b) {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  );
}

/**
 * Checks whether a candidate graphic overlay would overlap the active Presenter PiP,
 * existing EDL graphics, or the caption safe area during the same time range.
 */
export function detectCompositionOverlapRisks({ actionType, startTime, endTime, edl }) {
  const risks = [];
  if (!edl || startTime == null || endTime == null) return risks;
  if (actionType !== 'add_callout' && actionType !== 'add_lower_third' && actionType !== 'add_highlight') {
    return risks;
  }

  const outW = edl.output?.width || 1920;
  const outH = edl.output?.height || 1080;
  const scale = outW / 1920;

  // Mirror `buildProposedEdl` default placement geometry
  const candidateBox =
    actionType === 'add_lower_third'
      ? {
          position: 'bottom-left',
          width: Math.max(240, Math.round(720 * Math.max(0.65, scale))),
          height: Math.max(76, Math.round(120 * Math.max(0.75, scale))),
          marginPx: Math.max(16, Math.round(32 * scale))
        }
      : actionType === 'add_highlight'
        ? {
            position: 'custom',
            width: Math.max(160, Math.round(420 * Math.max(0.6, scale))),
            height: Math.max(90, Math.round(220 * Math.max(0.6, scale))),
            x: Math.round((outW - Math.max(160, Math.round(420 * Math.max(0.6, scale)))) / 2),
            y: Math.round((outH - Math.max(90, Math.round(220 * Math.max(0.6, scale)))) / 2),
            marginPx: 0
          }
        : {
            position: 'top-right',
            width: Math.max(220, Math.round(520 * Math.max(0.65, scale))),
            height: Math.max(76, Math.round(120 * Math.max(0.75, scale))),
            marginPx: Math.max(16, Math.round(32 * scale))
          };
  const { x, y } = resolveGraphicPixelCoords(candidateBox, outW, outH);
  const candRect = { x, y, width: candidateBox.width, height: candidateBox.height };

  // 1. Presenter PiP overlap (respecting circular & rectangular geometry via single source of truth)
  for (const seg of edl.segments ?? []) {
    if (!seg.presenter?.visible) continue;
    const ov = Math.min(endTime, seg.timelineOut) - Math.max(startTime, seg.timelineIn);
    if (ov <= 0.05) continue;
    const pip = resolvePresenterPipGeometry(seg.presenter.placement ?? seg.presenterLayout, outW, outH);
    const pipRect = { x: pip.x, y: pip.y, width: pip.width, height: pip.height };
    if (rectsOverlap(candRect, pipRect)) {
      risks.push(`Default ${actionType} position (${candidateBox.position}) overlaps ${pip.shape} Presenter PiP in ${seg.id}.`);
    }
  }

  // 2. Existing EDL graphics overlap
  for (const g of edl.graphics ?? []) {
    const ov = Math.min(endTime, g.timelineOut) - Math.max(startTime, g.timelineIn);
    if (ov <= 0.05) continue;
    const gPos = resolveGraphicPixelCoords(g, outW, outH);
    const gRect = { x: gPos.x, y: gPos.y, width: g.width, height: g.height };
    if (rectsOverlap(candRect, gRect)) {
      risks.push(`Overlaps existing graphic "${g.id}" (${g.timelineIn}s-${g.timelineOut}s).`);
    }
  }

  // 3. Active caption box overlap
  if (Array.isArray(edl.captions) && edl.captions.length > 0) {
    const hasActiveCap = edl.captions.some(
      c => Math.min(endTime, c.timelineEndSeconds ?? c.timelineOut ?? 0) - Math.max(startTime, c.timelineStartSeconds ?? c.timelineIn ?? 0) > 0.05
    );
    if (hasActiveCap) {
      const capBox = resolveCaptionLayoutBox(edl.captionStyle ?? null, outW, outH, 2);
      if (rectsOverlap(candRect, { x: capBox.x, y: capBox.y, width: capBox.width, height: capBox.height })) {
        risks.push('Default placement intersects active caption safe zone; adjust graphic position before approving.');
      }
    }
  }

  return risks;
}

/**
 * Detects duplicate, overlapping, redundant-scope, and contradictory recommendations
 * across the entire candidate set without deleting items silently.
 */
export function detectRecommendationConflicts(recommendations = []) {
  const byId = new Map(recommendations.map(r => [r.id, []]));
  const destructive = new Set(['trim_pause', 'trim_freeze']);
  const additive = new Set(['add_callout', 'add_lower_third', 'add_highlight', 'add_chapter']);

  for (let i = 0; i < recommendations.length; i++) {
    for (let j = i + 1; j < recommendations.length; j++) {
      const a = recommendations[i];
      const b = recommendations[j];
      const aStart = toFiniteOrNull(a.startTime);
      const aEnd = toFiniteOrNull(a.endTime ?? a.startTime);
      const bStart = toFiniteOrNull(b.startTime);
      const bEnd = toFiniteOrNull(b.endTime ?? b.startTime);
      if (aStart == null || aEnd == null || bStart == null || bEnd == null) continue;

      const isPointA = aEnd <= aStart + 0.01;
      const isPointB = bEnd <= bStart + 0.01;
      const overlap =
        isPointA && isPointB
          ? Math.abs(aStart - bStart) <= 0.2
          : isPointA
            ? aStart >= bStart - 0.05 && aStart <= bEnd + 0.05
            : isPointB
              ? bStart >= aStart - 0.05 && bStart <= aEnd + 0.05
              : Math.min(aEnd, bEnd) - Math.max(aStart, bStart) > 0.05;
      if (!overlap) continue;

      let kind = null;
      let detail = null;

      if (
        (destructive.has(a.actionType) && additive.has(b.actionType)) ||
        (destructive.has(b.actionType) && additive.has(a.actionType))
      ) {
        kind = 'contradiction';
        detail = `Cut/trim candidate conflicts with additive overlay/chapter on the same interval.`;
      } else if (a.type === 'poor_pacing_density' || b.type === 'poor_pacing_density') {
        if (a.type === 'long_silence' || a.type === 'excessive_pause' || b.type === 'long_silence' || b.type === 'excessive_pause') {
          kind = 'redundant_scope';
          detail = `Broad pause-density recommendation spans an individual pause recommendation.`;
        }
      } else if (a.type === 'sync_uncertainty' && destructive.has(b.actionType)) {
        kind = 'blocked_by_sync';
        detail = `Verify stream synchronization before trimming this interval.`;
      } else if (b.type === 'sync_uncertainty' && destructive.has(a.actionType)) {
        kind = 'blocked_by_sync';
        detail = `Verify stream synchronization before trimming this interval.`;
      } else if (destructive.has(a.actionType) && destructive.has(b.actionType)) {
        kind = 'overlap';
        detail = `Multiple cut/trim candidates overlap; combine or choose one to avoid double-trimming.`;
      } else if (
        (a.actionType === 'add_callout' || a.actionType === 'add_lower_third' || a.actionType === 'add_highlight') &&
        (b.actionType === 'add_callout' || b.actionType === 'add_lower_third' || b.actionType === 'add_highlight')
      ) {
        kind = 'overlap';
        detail = `Multiple graphics overlap in time; verify visual density and screen placement.`;
      } else if (a.actionType === 'review_black' && destructive.has(b.actionType)) {
        kind = 'overlap';
        detail = `Black-frame inspection overlaps a pause/freeze candidate; inspect the visual issue first.`;
      } else if (b.actionType === 'review_black' && destructive.has(a.actionType)) {
        kind = 'overlap';
        detail = `Black-frame inspection overlaps a pause/freeze candidate; inspect the visual issue first.`;
      }

      if (kind) {
        byId.get(a.id).push({ recId: b.id, kind, detail: `${b.title}: ${detail}` });
        byId.get(b.id).push({ recId: a.id, kind, detail: `${a.title}: ${detail}` });
      }
    }
  }
  return byId;
}

/**
 * Computes a transparent, bounded deterministic priority index (0-100) for sorting review order.
 * Explicitly NOT an AI probability or subjective quality grade.
 */
export function computePriorityRanking(rec) {
  const factors = [];
  let score = 0;

  const sevBase = { high: 60, medium: 40, low: 22, info: 12 }[rec.severity] ?? 15;
  score += sevBase;
  factors.push({ factor: `severity:${rec.severity}`, delta: sevBase });

  const kindAdj = { verified: 15, inferred: 5, requires_review: 0 }[rec.findingKind] ?? 0;
  score += kindAdj;
  if (kindAdj !== 0) factors.push({ factor: `finding:${rec.findingKind}`, delta: kindAdj });

  const confLevel = rec.confidence?.level ?? 'uncalibrated';
  const confAdj = { high: 10, medium: 5, low: -5, uncalibrated: -5 }[confLevel] ?? -5;
  score += confAdj;
  factors.push({ factor: `confidence:${confLevel}`, delta: confAdj });

  const integrityTypes = new Set(['black_frame', 'audio_discontinuity', 'timeline_discontinuity', 'sync_uncertainty']);
  if (integrityTypes.has(rec.type)) {
    score += 10;
    factors.push({ factor: 'output_integrity_boost', delta: 10 });
  }

  const isDestructive = rec.actionType === 'trim_pause' || rec.actionType === 'trim_freeze';
  if (isDestructive && (rec.contextDependencies?.length ?? 0) > 0) {
    score -= 15;
    factors.push({ factor: 'context_dependency_penalty', delta: -15 });
  }
  if (isDestructive && rec.safeTrimWindow && rec.safeTrimWindow.safe === false) {
    score -= 15;
    factors.push({ factor: 'unsafe_trim_boundary_penalty', delta: -15 });
  }
  if (isDestructive && rec.deliberatePause?.likelyDeliberate) {
    score -= 12;
    factors.push({ factor: 'deliberate_pause_penalty', delta: -12 });
  }
  if (rec.noisyVisualBurst) {
    score -= 10;
    factors.push({ factor: 'noisy_scene_burst_penalty', delta: -10 });
  }
  if (rec.timeMapping?.status === 'source_only_unmapped' || rec.timeMapping?.status === 'outside_edl_trim') {
    score -= 10;
    factors.push({ factor: 'unmapped_timeline_penalty', delta: -10 });
  }
  if ((rec.conflictsWith?.length ?? 0) > 0) {
    score -= 5;
    factors.push({ factor: 'has_conflicts_penalty', delta: -5 });
  }

  const priorityIndex = Math.max(0, Math.min(100, Math.round(score)));
  const tier = priorityIndex >= 80 ? 'critical' : priorityIndex >= 60 ? 'high' : priorityIndex >= 35 ? 'medium' : 'low';

  return {
    priorityIndex,
    tier,
    isProbability: false,
    meaning: 'Deterministic review-order priority index (0-100); not an AI probability or editorial quality score.',
    factors
  };
}

/**
 * Generates clear, honest reasons when a recommendation run produces zero suggestions.
 */
export function buildNoRecommendationReasons({
  understanding,
  project,
  thresholds,
  silenceEnabled = true,
  whisperEnabled = true,
  visualEnabled = true
}) {
  const reasons = [];
  const pauses = (understanding?.audioEvents ?? []).filter(e => e.eventType === 'pause');
  const freezes = understanding?.freezes ?? [];
  const blacks = understanding?.blacks ?? [];
  const captions = understanding?.captions ?? [];

  if (!silenceEnabled && pauses.length === 0) {
    reasons.push('Silence detection is disabled for this project.');
  } else if (pauses.length === 0) {
    reasons.push('No pauses exceeded the silence detection threshold.');
  } else {
    const maxPause = Math.max(...pauses.map(p => Number(p.durationSeconds ?? 0)));
    if (maxPause < (thresholds?.excessPauseSeconds ?? 0.8)) {
      reasons.push(`Longest detected pause (${roundSec(maxPause)}s) is below the ${thresholds?.excessPauseSeconds ?? 0.8}s pacing review threshold.`);
    }
  }
  if (!visualEnabled && freezes.length === 0) {
    reasons.push('Visual analysis is disabled for this project.');
  } else if (freezes.length === 0) {
    reasons.push(`No static visual segments exceeded the ${thresholds?.freezeSeconds ?? 2.5}s freeze threshold.`);
  }
  if (visualEnabled && blacks.length === 0) {
    reasons.push('No black frames were detected in analyzed video sources.');
  }
  if (!whisperEnabled && captions.length === 0) {
    reasons.push('Whisper transcription is disabled for this project.');
  } else if (captions.length === 0) {
    reasons.push('No transcript captions available, so repetition/recap and context-dependency checks had no text input.');
  }
  if (!project?.sync?.results || Object.keys(project.sync.results).length === 0) {
    reasons.push('No synchronization uncertainty flags were present.');
  }
  if (reasons.length === 0) {
    reasons.push('All analyzed intervals fell within conservative quality thresholds; no edits are suggested.');
  }
  return reasons;
}

function toFiniteOrNull(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}
