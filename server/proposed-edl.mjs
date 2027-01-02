import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { computeEdlHash, validateEdl } from './edl.mjs';
import { validateGraphics } from './graphics.mjs';
import { SUPPORTED_PROPOSED_ACTIONS, resolveEventTimeMapping } from './editing-quality.mjs';
import { DEFAULT_VISUAL_PARAMS } from './visual-intel.mjs';
import { atomicWriteJson } from './process-utils.mjs';

export const PROPOSED_EDL_SCHEMA_VERSION = '1.0.0';

/**
 * Deterministic deduplication key for a proposal against a specific base EDL snapshot
 * and sorted set of approved recommendation IDs.
 */
export function computeProposalKey({ projectId, baseEdlVersion, baseEdlHash, approvedRecommendationIds = [] }) {
  const payload = JSON.stringify({
    projectId: projectId ?? 'unknown',
    baseEdlVersion: baseEdlVersion ?? 0,
    baseEdlHash: baseEdlHash ?? '',
    approvedRecommendationIds: [...new Set(approvedRecommendationIds)].sort()
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Evaluates visual/screen activity independently from audio silence using existing
 * `visualAnalysis` events (projected onto the EDL timeline when available).
 * Never invents a new detector and keeps uncertain/missing evidence conservative.
 */
export function assessVisualActivityDuringSilence({
  startTime,
  endTime,
  rec = null,
  intelligence = null,
  project = null
}) {
  if (rec?.deliberatePause?.likelyDeliberate || (rec?.contextDependencies?.length ?? 0) > 0) {
    return {
      classification: 'natural_pause',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount: 0,
      freezeCovered: false,
      blackCovered: false,
      reason: rec.deliberatePause?.likelyDeliberate
        ? `Protected natural/deliberate pause: ${rec.deliberatePause.reasons.join(' ')}`
        : 'Protected pause adjacent to context-dependent narration.'
    };
  }

  if (rec?.safeTrimWindow && rec.safeTrimWindow.safe === false) {
    return {
      classification: 'natural_pause',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount: 0,
      freezeCovered: false,
      blackCovered: false,
      reason: rec.safeTrimWindow.reason || 'Speech boundary or padding protection prevents safe automatic trim.'
    };
  }

  if (rec?.timeMapping?.status === 'outside_edl_trim' || rec?.timeMapping?.status === 'source_only_unmapped') {
    return {
      classification: 'uncertain',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount: 0,
      freezeCovered: false,
      blackCovered: false,
      reason: rec.timeMapping.note || 'Interval is unmapped or outside the active EDL trim range.'
    };
  }

  const va = intelligence?.visualAnalysis ?? null;
  if (!va || !Array.isArray(va.events)) {
    return {
      classification: 'uncertain',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount: 0,
      freezeCovered: false,
      blackCovered: false,
      reason: 'Visual analysis evidence is unavailable; cannot confirm whether meaningful screen activity occurs during silence.'
    };
  }
  if (va.stale || va.status === 'failed' || va.status === 'partial') {
    return {
      classification: 'uncertain',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount: 0,
      freezeCovered: false,
      blackCovered: false,
      reason: va.stale
        ? `Visual analysis is stale (${va.staleReason || 'video source changed'}); review manually before trimming.`
        : `Visual analysis status is "${va.status}"; insufficient certainty for automatic trim.`
    };
  }

  const mapTime = (ev, kind) => {
    if (project?.edl?.segments?.length) {
      const m = resolveEventTimeMapping(ev, { project, kind });
      if (m.status === 'outside_edl_trim' || m.timelineStartSeconds == null) return null;
      return {
        start: m.timelineStartSeconds,
        end: kind === 'point' ? m.timelineStartSeconds : (m.timelineEndSeconds ?? m.timelineStartSeconds)
      };
    }
    const s = Number(ev.timelineStartSeconds ?? ev.sourceStartSeconds);
    const e = kind === 'point' ? s : Number(ev.timelineEndSeconds ?? ev.sourceEndSeconds ?? s);
    return Number.isFinite(s) && Number.isFinite(e) ? { start: s, end: e } : null;
  };

  let sceneChangeCount = 0;
  let freezeCovered = false;
  let blackCovered = false;

  for (const ev of va.events) {
    if (ev.type === 'scene_change') {
      const pt = mapTime(ev, 'point');
      const minScore = Number.isFinite(ev.parameters?.sceneThreshold)
        ? ev.parameters.sceneThreshold
        : DEFAULT_VISUAL_PARAMS.sceneThreshold;
      if (pt && pt.start >= startTime && pt.start <= endTime && (ev.score == null || ev.score >= minScore)) {
        sceneChangeCount++;
      }
    } else if (ev.type === 'freeze') {
      const span = mapTime(ev, 'interval');
      if (span && span.start <= startTime + 0.15 && span.end >= endTime - 0.15) {
        freezeCovered = true;
      }
    } else if (ev.type === 'black_frame') {
      const span = mapTime(ev, 'interval');
      if (span && span.start <= startTime + 0.15 && span.end >= endTime - 0.15) {
        blackCovered = true;
      }
    }
  }

  // Inspect localized screen-activity signal (typing, code edits, subtle UI transitions, cursor cues).
  // Missing, failed, partial, disabled, stale, preserved-from-prior-run, unmapped, or conflicting
  // localized evidence must NEVER be treated as proof of inactivity or authorize trimEligible=true.
  const la = va.localizedActivity ?? null;
  let laBlockReason = null;
  if (!la || typeof la !== 'object') {
    laBlockReason = 'Localized screen-activity evidence is missing; cannot confirm whether subtle screen activity occurs during silence.';
  } else if (la.stale === true) {
    laBlockReason = `Localized screen-activity evidence is stale${la.staleReason ? ` (${la.staleReason})` : ''}; re-run visual analysis before trimming.`;
  } else if (la.preservedFromPriorRun === true) {
    laBlockReason = 'Localized screen-activity detector was disabled on the latest run (historical intervals preserved only); cannot treat prior scan as current evidence.';
  } else if (la.status !== 'complete') {
    laBlockReason = `Localized screen-activity status is "${la.status ?? 'unknown'}"${la.error ? ` (${la.error})` : ''}; insufficient certainty to authorize trimming.`;
  } else if (!Array.isArray(la.intervals)) {
    laBlockReason = 'Localized screen-activity intervals are missing or malformed; insufficient certainty to authorize trimming.';
  }

  let localizedMeaningfulCount = 0;
  let localizedCursorCueCount = 0;
  const localizedKinds = new Set();

  if (la && Array.isArray(la.intervals)) {
    for (const iv of la.intervals) {
      if (!iv || typeof iv !== 'object') {
        if (!laBlockReason) laBlockReason = 'Localized screen-activity interval entry is malformed; review manually before trimming.';
        continue;
      }
      // Validate raw interval bounds and detect explicit unmapped/conflicting timeline coordinates
      const hasRawBounds =
        typeof iv.sourceStartSeconds === 'number' &&
        Number.isFinite(iv.sourceStartSeconds) &&
        typeof iv.sourceEndSeconds === 'number' &&
        Number.isFinite(iv.sourceEndSeconds) &&
        iv.sourceStartSeconds >= 0 &&
        iv.sourceEndSeconds >= iv.sourceStartSeconds;
      const hasTlStart = iv.timelineStartSeconds !== undefined;
      const hasTlEnd = iv.timelineEndSeconds !== undefined;
      const explicitNullTl = iv.timelineStartSeconds === null || iv.timelineEndSeconds === null;
      const invalidTlBounds =
        (hasTlStart && iv.timelineStartSeconds !== null && (typeof iv.timelineStartSeconds !== 'number' || !Number.isFinite(iv.timelineStartSeconds))) ||
        (hasTlEnd && iv.timelineEndSeconds !== null && (typeof iv.timelineEndSeconds !== 'number' || !Number.isFinite(iv.timelineEndSeconds))) ||
        (typeof iv.timelineStartSeconds === 'number' && typeof iv.timelineEndSeconds === 'number' && iv.timelineEndSeconds < iv.timelineStartSeconds);

      let span = null;
      if (project?.edl?.segments?.length) {
        const m = resolveEventTimeMapping(iv, { project, kind: 'interval' });
        if (m.status === 'source_only_unmapped') {
          if (!laBlockReason) laBlockReason = 'Localized screen-activity evidence is unmapped to the active EDL timeline; review manually before trimming.';
        } else if (m.status !== 'outside_edl_trim') {
          if (m.timelineStartSeconds == null || m.timelineEndSeconds == null) {
            if (!laBlockReason) laBlockReason = 'Localized screen-activity evidence could not be mapped to the EDL timeline; review manually before trimming.';
          } else {
            // Detect conflict between persisted timeline coords and live EDL projection
            if (
              typeof iv.timelineStartSeconds === 'number' &&
              typeof iv.timelineEndSeconds === 'number' &&
              (Math.abs(iv.timelineStartSeconds - m.timelineStartSeconds) > 0.05 ||
                Math.abs(iv.timelineEndSeconds - m.timelineEndSeconds) > 0.05)
            ) {
              if (!laBlockReason) laBlockReason = 'Localized screen-activity timeline coordinates conflict with the current EDL mapping; re-project or re-run analysis before trimming.';
            }
            span = { start: m.timelineStartSeconds, end: m.timelineEndSeconds };
          }
        }
      } else {
        if (!hasRawBounds || explicitNullTl || invalidTlBounds) {
          if (!laBlockReason) laBlockReason = 'Localized screen-activity evidence has unmapped or invalid timeline coordinates; review manually before trimming.';
        } else {
          const s = Number(iv.timelineStartSeconds ?? iv.sourceStartSeconds);
          const e = Number(iv.timelineEndSeconds ?? iv.sourceEndSeconds);
          span = { start: s, end: e };
        }
      }

      if (invalidTlBounds && !laBlockReason) {
        laBlockReason = 'Localized screen-activity evidence has conflicting/invalid timeline bounds; review manually before trimming.';
      }
      if (!span) continue;
      if (span.end > startTime && span.start < endTime) {
        if (iv.meaningful === true && (iv.kind === 'persistent_localized_change' || iv.kind === 'subtle_ui_change')) {
          localizedMeaningfulCount++;
          localizedKinds.add(iv.kind);
        } else if (iv.kind === 'cursor_only' && iv.supportingCueOnly !== false) {
          localizedCursorCueCount++;
        }
      }
    }
  }

  if (sceneChangeCount > 0 && (freezeCovered || blackCovered)) {
    return {
      classification: 'uncertain',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount,
      localizedActivityCount: localizedMeaningfulCount,
      cursorCueCount: localizedCursorCueCount,
      freezeCovered,
      blackCovered,
      reason: `Conflicting visual signals (${sceneChangeCount} scene change(s) inside a detected freeze/black interval); review manually.`
    };
  }

  if (sceneChangeCount > 0 || localizedMeaningfulCount > 0) {
    const parts = [];
    if (sceneChangeCount > 0) parts.push(`${sceneChangeCount} scene change(s)`);
    if (localizedMeaningfulCount > 0) {
      parts.push(`${localizedMeaningfulCount} localized activity interval(s) [${[...localizedKinds].join(', ')}]`);
    }
    return {
      classification: 'meaningful_visual_demo',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount,
      localizedActivityCount: localizedMeaningfulCount,
      cursorCueCount: localizedCursorCueCount,
      freezeCovered,
      blackCovered,
      reason: `Detected ${parts.join(' and ')} during silence; protected as possible on-screen demonstration/action.`
    };
  }

  const cursorNote =
    localizedCursorCueCount > 0
      ? ` Note: ${localizedCursorCueCount} small pointer-like cursor cue(s) observed (supporting cue only, not proof of meaningful content).`
      : '';

  // Hard gate: unusable localized-activity evidence MUST remain uncertain and non-trim-eligible,
  // even when `safeTrimWindow.safe === true` and `visualAnalysis.status === 'complete'`.
  if (laBlockReason) {
    return {
      classification: 'uncertain',
      trimEligible: false,
      requiresManualReview: true,
      sceneChangeCount: 0,
      localizedActivityCount: 0,
      cursorCueCount: localizedCursorCueCount,
      localizedActivityStatus: la?.status ?? 'missing',
      freezeCovered,
      blackCovered,
      reason: `${laBlockReason}${cursorNote}`
    };
  }

  const eligible = rec?.safeTrimWindow ? rec.safeTrimWindow.safe === true : false;
  return {
    classification: eligible ? 'dead_air_candidate' : 'uncertain',
    trimEligible: eligible,
    requiresManualReview: true,
    sceneChangeCount: 0,
    localizedActivityCount: 0,
    cursorCueCount: localizedCursorCueCount,
    localizedActivityStatus: la.status,
    freezeCovered,
    blackCovered,
    reason: eligible
      ? blackCovered
        ? `Covered by detected black frame with no scene changes or localized activity and safe speech boundaries — eligible reviewable dead-air trim candidate (requires explicit approval).${cursorNote}`
        : `No coarse scene changes or localized screen activity detected (at ${la.parameters?.sampleFps ?? 2} fps grid diff; changes below threshold are not ruled out) and speech boundaries are safe — reviewable dead-air candidate only (requires manual visual check and explicit approval).${cursorNote}`
      : `No coarse scene changes or localized activity detected, but a verified safe trim window is absent; remains review-only.${cursorNote}`
  };
}

export class ProposedEdlError extends Error {
  constructor(message, statusCode = 400, code = 'PROPOSED_EDL_ERROR') {
    super(message);
    this.name = 'ProposedEdlError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Computes a deterministic structural diff between an approved base EDL and a proposed EDL.
 */
export function computeEdlDiff(baseEdl, proposedEdl, operations = []) {
  const baseGfx = new Map((baseEdl?.graphics ?? []).map(g => [g.id, g]));
  const propGfx = new Map((proposedEdl?.graphics ?? []).map(g => [g.id, g]));

  const graphicsAdded = [];
  const graphicsRemoved = [];
  const graphicsModified = [];

  for (const [id, g] of propGfx.entries()) {
    if (!baseGfx.has(id)) {
      graphicsAdded.push(id);
    } else if (JSON.stringify(baseGfx.get(id)) !== JSON.stringify(g)) {
      graphicsModified.push(id);
    }
  }
  for (const id of baseGfx.keys()) {
    if (!propGfx.has(id)) {
      graphicsRemoved.push(id);
    }
  }

  const baseSegs = JSON.stringify(baseEdl?.segments ?? []);
  const propSegs = JSON.stringify(proposedEdl?.segments ?? []);
  const segmentsChanged = baseSegs !== propSegs;

  const baseDur = Number(baseEdl?.totalDurationSeconds ?? 0);
  const propDur = Number(proposedEdl?.totalDurationSeconds ?? 0);
  const totalDurationDeltaSeconds = Number((propDur - baseDur).toFixed(3));

  const cutCandidates = operations
    .filter(op => op.actionType === 'trim_pause' || op.actionType === 'trim_freeze' || op.actionType === 'review_black')
    .map(op => op.id);
  const chaptersAdded = operations
    .filter(op => op.actionType === 'add_chapter')
    .map(op => op.id);

  const hasChanges =
    baseEdl?.edlHash !== proposedEdl?.edlHash ||
    graphicsAdded.length > 0 ||
    graphicsRemoved.length > 0 ||
    graphicsModified.length > 0 ||
    segmentsChanged ||
    operations.length > 0;

  return {
    baseEdlHash: baseEdl?.edlHash ?? null,
    proposedEdlHash: proposedEdl?.edlHash ?? null,
    hasChanges,
    graphicsAdded,
    graphicsRemoved,
    graphicsModified,
    segmentsChanged,
    totalDurationDeltaSeconds,
    cutCandidates,
    chaptersAdded,
    operationsCount: operations.length,
    summary: hasChanges
      ? [
          graphicsAdded.length ? `+${graphicsAdded.length} graphic(s)` : null,
          graphicsModified.length ? `~${graphicsModified.length} graphic(s)` : null,
          graphicsRemoved.length ? `-${graphicsRemoved.length} graphic(s)` : null,
          cutCandidates.length ? `${cutCandidates.length} cut/review candidate(s)` : null,
          chaptersAdded.length ? `${chaptersAdded.length} chapter suggestion(s)` : null
        ]
          .filter(Boolean)
          .join(' · ') || 'Proposed EDL differs from base.'
      : 'No changes proposed.'
  };
}

/**
 * Validates that a proposed-EDL document obeys strict schema and no-auto-apply guarantees.
 */
export function validateProposedEdlDocument(proposal) {
  const errors = [];
  if (!proposal || typeof proposal !== 'object') {
    return { valid: false, errors: ['Proposal must be an object.'] };
  }
  if (proposal.schemaVersion !== PROPOSED_EDL_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion "${proposal.schemaVersion}". Expected "${PROPOSED_EDL_SCHEMA_VERSION}".`);
  }
  if (!proposal.proposalId || typeof proposal.proposalId !== 'string') {
    errors.push('proposalId is required.');
  }
  if (!proposal.projectId || typeof proposal.projectId !== 'string') {
    errors.push('projectId is required.');
  }
  if (proposal.status !== 'pending_approval') {
    errors.push(`Proposal status must be "pending_approval" (got "${proposal.status}"). Proposals cannot auto-approve or auto-apply.`);
  }
  const g = proposal.guarantees;
  if (
    !g ||
    g.noAutoApply !== true ||
    g.readOnlyOnBaseEdl !== true ||
    g.requiresExplicitApproval !== true ||
    g.baseEdlModified !== false
  ) {
    errors.push('guarantees must enforce { noAutoApply: true, readOnlyOnBaseEdl: true, requiresExplicitApproval: true, baseEdlModified: false }.');
  }
  if (!proposal.baseEdl || typeof proposal.baseEdl.edlHash !== 'string' || typeof proposal.baseEdl.version !== 'number') {
    errors.push('baseEdl must specify numeric version and edlHash.');
  }
  if (!Array.isArray(proposal.operations)) {
    errors.push('operations must be an array.');
  } else {
    for (let i = 0; i < proposal.operations.length; i++) {
      const op = proposal.operations[i];
      if (!op || op.appliedToBase !== false) {
        errors.push(`operations[${i}].appliedToBase must be false.`);
      }
      if (!op || !op.recommendationId || !op.actionType) {
        errors.push(`operations[${i}] must define recommendationId and actionType.`);
      }
      if (op?.target) {
        const ts = op.target.timelineStartSeconds;
        const te = op.target.timelineEndSeconds;
        if (typeof ts === 'number' && typeof te === 'number' && (!Number.isFinite(ts) || !Number.isFinite(te) || ts < 0 || te < ts)) {
          errors.push(`operations[${i}].target has invalid timeline range (${ts} -> ${te}).`);
        }
      }
    }
  }
  if (!proposal.proposedEdl || typeof proposal.proposedEdl !== 'object') {
    errors.push('proposedEdl is required.');
    return { valid: false, errors };
  }
  if (proposal.proposedEdl.approval?.status !== 'pending') {
    errors.push(`proposedEdl.approval.status must be "pending" (got "${proposal.proposedEdl.approval?.status}").`);
  }
  const edlCheck = validateEdl(proposal.proposedEdl);
  if (!edlCheck.valid) {
    errors.push(...edlCheck.errors.map(e => `proposedEdl: ${e}`));
  }
  if (!proposal.diff || typeof proposal.diff !== 'object') {
    errors.push('diff object is required.');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Generates a read-only proposed EDL from explicitly approved recommendations.
 * Deep-clones `baseEdl` and NEVER modifies the base/approved EDL or applies anything automatically.
 */
export function buildProposedEdl({
  project,
  baseEdl,
  recommendations = [],
  approvedRecommendationIds = [],
  intelligence = null,
  upstreamStatus = null
}) {
  if (!baseEdl || typeof baseEdl !== 'object') {
    throw new ProposedEdlError('A base EDL is required to generate a proposal.', 400, 'NO_BASE_EDL');
  }
  if (!Array.isArray(recommendations)) {
    throw new ProposedEdlError('recommendations must be an array.', 400, 'INVALID_RECOMMENDATIONS');
  }
  if (!Array.isArray(approvedRecommendationIds)) {
    throw new ProposedEdlError('approvedRecommendationIds must be an array.', 400, 'INVALID_APPROVED_IDS');
  }

  const approvedSet = new Set(approvedRecommendationIds);
  const approvedRecs = recommendations.filter(r => r && approvedSet.has(r.id));
  const missingIds = [...approvedSet].filter(id => !approvedRecs.some(r => r.id === id));
  if (missingIds.length > 0) {
    throw new ProposedEdlError(
      `Approved recommendation ID(s) not found in recommendations list: ${missingIds.join(', ')}.`,
      400,
      'UNKNOWN_RECOMMENDATION_ID'
    );
  }

  // Deep clone — mathematically guarantees caller's baseEdl is never mutated
  const proposedEdl = structuredClone(baseEdl);
  const baseHash = baseEdl.edlHash ?? computeEdlHash(baseEdl);
  const totalDur = Math.max(0.5, Number(proposedEdl.totalDurationSeconds) || 0);
  const outW = proposedEdl.output?.width || 1920;
  const outH = proposedEdl.output?.height || 1080;
  const scale = outW / 1920;

  const existingGfx = Array.isArray(proposedEdl.graphics) ? [...proposedEdl.graphics] : [];
  const usedIds = new Set(existingGfx.map(g => g.id));
  const nextGfxId = prefix => {
    let n = 1;
    while (usedIds.has(`${prefix}-${n}`)) n++;
    const id = `${prefix}-${n}`;
    usedIds.add(id);
    return id;
  };

  const operations = [];
  let graphicsChanged = false;

  for (let i = 0; i < approvedRecs.length; i++) {
    const rec = approvedRecs[i];
    const actionType = rec.actionType ?? '';
    if (!Object.hasOwn(SUPPORTED_PROPOSED_ACTIONS, actionType)) {
      throw new ProposedEdlError(
        `Unsupported actionType "${actionType}" for recommendation "${rec.id}". Allowed actions: ${Object.keys(SUPPORTED_PROPOSED_ACTIONS).join(', ')}.`,
        400,
        'UNSUPPORTED_ACTION_TYPE'
      );
    }
    const opId = `op-${String(i + 1).padStart(4, '0')}`;
    const rawStart = rec.where?.timelineStartSeconds ?? 0;
    const rawEndVal = rec.where?.timelineEndSeconds;
    if (!Number.isFinite(Number(rawStart)) || Number(rawStart) < 0) {
      throw new ProposedEdlError(
        `Invalid timelineStartSeconds (${rawStart}) for recommendation "${rec.id}".`,
        400,
        'INVALID_OPERATION_RANGE'
      );
    }
    if (rawEndVal != null && (!Number.isFinite(Number(rawEndVal)) || Number(rawEndVal) < Number(rawStart))) {
      throw new ProposedEdlError(
        `Invalid timelineEndSeconds (${rawEndVal}) for recommendation "${rec.id}" (must be >= ${rawStart}).`,
        400,
        'INVALID_OPERATION_RANGE'
      );
    }
    const start = clampTime(rawStart, 0, Math.max(0, totalDur - 0.5));
    const rawEnd = rawEndVal ?? start + 3.0;
    const end = clampTime(Math.max(start + 0.5, rawEnd), start + 0.5, totalDur);

    const firstEv = Array.isArray(rec.evidence) && rec.evidence.length > 0 ? rec.evidence[0] : null;
    const sourceRange = firstEv && (firstEv.sourceStartSeconds != null || firstEv.sourceId)
      ? {
          sourceId: firstEv.sourceId ?? null,
          streamId: firstEv.streamId ?? null,
          sourceStartSeconds: firstEv.sourceStartSeconds ?? null,
          sourceEndSeconds: firstEv.sourceEndSeconds ?? null
        }
      : null;

    if (rec.actionType === 'add_callout' || rec.actionType === 'add_lower_third' || rec.actionType === 'add_highlight') {
      const type =
        rec.actionType === 'add_lower_third'
          ? 'lower-third'
          : rec.actionType === 'add_highlight'
            ? 'highlight'
            : 'callout';
      const id = nextGfxId(`prop-${type}`);
      const graphic =
        type === 'lower-third'
          ? {
              id, type, timelineIn: start, timelineOut: end,
              width: Math.max(240, Math.round(720 * Math.max(0.65, scale))),
              height: Math.max(76, Math.round(120 * Math.max(0.75, scale))),
              position: 'bottom-left', marginPx: Math.max(16, Math.round(32 * scale)), zIndex: 30,
              props: { title: cleanText(rec.title, 'Presenter'), subtitle: cleanText(rec.rationale, ''), accentColor: '#a9ec66', backgroundColor: 'rgba(18, 20, 23, 0.92)', textColor: '#f4f6f8', animation: 'slide' }
            }
          : type === 'highlight'
            ? {
                id, type, timelineIn: start, timelineOut: end,
                width: Math.max(160, Math.round(420 * Math.max(0.6, scale))),
                height: Math.max(90, Math.round(220 * Math.max(0.6, scale))),
                position: 'custom',
                x: Math.round((outW - Math.max(160, Math.round(420 * Math.max(0.6, scale)))) / 2),
                y: Math.round((outH - Math.max(90, Math.round(220 * Math.max(0.6, scale)))) / 2),
                marginPx: 0, zIndex: 20,
                props: { label: cleanText(rec.title, 'HIGHLIGHT').slice(0, 40), color: '#a9ec66', backgroundColor: 'rgba(169, 236, 102, 0.14)', strokeWidth: 5, borderRadius: 12, animation: 'pulse' }
              }
            : {
                id, type, timelineIn: start, timelineOut: end,
                width: Math.max(220, Math.round(520 * Math.max(0.65, scale))),
                height: Math.max(76, Math.round(120 * Math.max(0.75, scale))),
                position: 'top-right', marginPx: Math.max(16, Math.round(32 * scale)), zIndex: 25,
                props: { title: cleanText(rec.title, 'Note').slice(0, 80), body: cleanText(rec.rationale, ''), badge: 'PROPOSED', accentColor: '#a9ec66', backgroundColor: 'rgba(20, 23, 27, 0.94)', textColor: '#f4f6f8', animation: 'pop' }
              };

      existingGfx.push(graphic);
      graphicsChanged = true;
      operations.push({
        id: opId,
        recommendationId: rec.id,
        actionType: rec.actionType,
        description: `Add proposed ${type} overlay "${id}" (${start}s → ${end}s).`,
        rationale: rec.rationale ?? '',
        target: { section: 'graphics', id, timelineStartSeconds: start, timelineEndSeconds: end },
        ...(sourceRange ? { sourceRange } : {}),
        ...(Array.isArray(rec.evidence) ? { evidence: rec.evidence } : {}),
        ...(rec.confidence ? { confidence: rec.confidence } : {}),
        ...(rec.findingKind ? { findingKind: rec.findingKind } : {}),
        ...(Array.isArray(rec.risks) && rec.risks.length > 0 ? { risks: rec.risks } : {}),
        ...(rec.expectedEffect ? { expectedEffect: rec.expectedEffect } : {}),
        ...(rec.reviewGuidance ? { reviewGuidance: rec.reviewGuidance } : {}),
        requiresManualReview: true,
        before: null,
        after: graphic,
        appliedToBase: false
      });
    } else {
      // Non-destructive editorial review operations (cuts, blacks, chapters) do not silently rewrite synced segment offsets.
      const visualActivityAssessment =
        rec.actionType === 'trim_pause' || rec.actionType === 'trim_freeze'
          ? assessVisualActivityDuringSilence({ startTime: start, endTime: end, rec, intelligence, project })
          : null;
      operations.push({
        id: opId,
        recommendationId: rec.id,
        actionType: rec.actionType,
        description: `Review/apply "${rec.title}" (${start}s → ${end}s) during manual timeline refinement.`,
        rationale: rec.rationale ?? '',
        target: { section: 'timeline', id: null, timelineStartSeconds: start, timelineEndSeconds: end },
        ...(sourceRange ? { sourceRange } : {}),
        ...(Array.isArray(rec.evidence) ? { evidence: rec.evidence } : {}),
        ...(rec.confidence ? { confidence: rec.confidence } : {}),
        ...(rec.findingKind ? { findingKind: rec.findingKind } : {}),
        ...(rec.safeTrimWindow ? { safeTrimWindow: rec.safeTrimWindow } : {}),
        ...(visualActivityAssessment ? { visualActivityAssessment } : {}),
        ...(Array.isArray(rec.risks) && rec.risks.length > 0 ? { risks: rec.risks } : {}),
        ...(rec.expectedEffect ? { expectedEffect: rec.expectedEffect } : {}),
        ...(rec.reviewGuidance ? { reviewGuidance: rec.reviewGuidance } : {}),
        requiresManualReview: true,
        before: null,
        after: { actionType: rec.actionType, title: rec.title, timelineStartSeconds: start, timelineEndSeconds: end },
        appliedToBase: false
      });
    }
  }

  if (graphicsChanged) {
    const gfxCheck = validateGraphics(existingGfx, proposedEdl.totalDurationSeconds);
    if (!gfxCheck.valid) {
      throw new ProposedEdlError(`Proposed graphics failed validation: ${gfxCheck.errors.join('; ')}`, 400, 'INVALID_PROPOSED_GRAPHICS');
    }
    proposedEdl.graphics = gfxCheck.normalized;
    proposedEdl.overrides = { ...(proposedEdl.overrides ?? {}), graphics: gfxCheck.normalized };
  }

  proposedEdl.version = (baseEdl.version ?? 0) + 1;
  proposedEdl.planId = randomUUID();
  proposedEdl.createdAt = new Date().toISOString();
  proposedEdl.edlHash = computeEdlHash(proposedEdl);
  proposedEdl.validation = validateEdl(proposedEdl);
  proposedEdl.approval = {
    status: 'pending',
    version: proposedEdl.version,
    edlHash: proposedEdl.edlHash,
    decidedAt: null,
    note: `Proposed EDL derived from approved recommendations against v${baseEdl.version} (#${baseHash}). Requires explicit user approval before application.`,
    previousApproval: baseEdl.approval?.status === 'approved'
      ? {
          status: baseEdl.approval.status,
          version: baseEdl.approval.version,
          edlHash: baseEdl.approval.edlHash,
          decidedAt: baseEdl.approval.decidedAt,
          note: baseEdl.approval.note ?? null
        }
      : null
  };

  const diff = computeEdlDiff(baseEdl, proposedEdl, operations);

  const projectId = project?.id ?? baseEdl.projectId ?? 'unknown';
  const proposalKey = computeProposalKey({
    projectId,
    baseEdlVersion: baseEdl.version ?? 0,
    baseEdlHash: baseHash,
    approvedRecommendationIds: [...approvedSet]
  });
  const evidenceSnapshot = upstreamStatus
    ? structuredClone(upstreamStatus)
    : intelligence
      ? {
          source: 'intelligence_sidecar',
          analyzedAt: intelligence.analyzedAt ?? null,
          audioStatus: intelligence.status ?? null,
          visualStatus: intelligence.visualAnalysis?.status ?? null,
          stale: Boolean(intelligence.stale || intelligence.visualAnalysis?.stale),
          partial:
            intelligence.status === 'partial' ||
            intelligence.visualAnalysis?.status === 'partial' ||
            intelligence.silence?.status === 'failed' ||
            intelligence.transcription?.status === 'failed',
          languageCompatibility: intelligence.transcription?.languageCompatibility ?? null,
          warnings: [
            intelligence.stale ? (intelligence.staleReason || 'Audio intelligence is stale.') : null,
            intelligence.visualAnalysis?.stale ? (intelligence.visualAnalysis.staleReason || 'Visual analysis is stale.') : null,
            intelligence.transcription?.languageCompatibility?.warning ?? null
          ].filter(Boolean)
        }
      : null;

  const proposal = {
    schemaVersion: PROPOSED_EDL_SCHEMA_VERSION,
    proposalId: randomUUID(),
    proposalKey,
    projectId,
    createdAt: new Date().toISOString(),
    baseEdl: {
      version: baseEdl.version ?? 0,
      edlHash: baseHash,
      approvalStatus: baseEdl.approval?.status ?? 'pending'
    },
    ...(evidenceSnapshot ? { evidenceSnapshot } : {}),
    status: 'pending_approval',
    guarantees: {
      noAutoApply: true,
      readOnlyOnBaseEdl: true,
      requiresExplicitApproval: true,
      baseEdlModified: false
    },
    approvedRecommendationIds: [...approvedSet],
    operations,
    diff,
    proposedEdl
  };

  const check = validateProposedEdlDocument(proposal);
  proposal.validation = check;
  if (!check.valid) {
    throw new ProposedEdlError(`Generated proposal failed validation: ${check.errors.join('; ')}`, 500, 'INVALID_PROPOSAL');
  }

  return proposal;
}

function hasValidBaseEdlVersion(val) {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0;
}

/**
 * Shared staleness check binding every proposal to BOTH its recorded base EDL
 * content hash and base EDL version. Legacy proposals missing `baseEdl.version`
 * are treated conservatively as stale so they can never be approved or applied
 * silently against an unknown EDL version.
 */
export function evaluateProposalStaleness(proposal, currentEdl) {
  if (!proposal || typeof proposal !== 'object') {
    return { stale: true, reason: 'missing_proposal', message: 'Proposal is required.' };
  }
  const baseHash =
    typeof proposal.baseEdl?.edlHash === 'string' && proposal.baseEdl.edlHash.trim()
      ? proposal.baseEdl.edlHash.trim()
      : null;
  const baseVersion = proposal.baseEdl?.version;

  if (!baseHash) {
    return {
      stale: true,
      reason: 'missing_base_hash',
      message: 'Proposal is missing base EDL hash metadata. Regenerate proposal against the latest EDL.'
    };
  }
  if (!hasValidBaseEdlVersion(baseVersion)) {
    return {
      stale: true,
      reason: 'legacy_missing_base_version',
      message: 'Legacy proposal is missing base EDL version metadata and cannot be approved or applied. Regenerate proposal against the current EDL.'
    };
  }
  if (!currentEdl || typeof currentEdl !== 'object') {
    return {
      stale: true,
      reason: 'missing_current_edl',
      message: 'Current EDL is unavailable to verify proposal freshness.'
    };
  }

  const currentHash = typeof currentEdl.edlHash === 'string' && currentEdl.edlHash.trim()
    ? currentEdl.edlHash.trim()
    : null;
  const currentVersion = currentEdl.version;

  if (currentHash !== baseHash) {
    return {
      stale: true,
      reason: 'hash_mismatch',
      message: `Base EDL hash has changed since proposal was generated (expected #${baseHash}, found #${currentHash ?? 'none'}). Regenerate proposal against the latest EDL.`
    };
  }
  if (!hasValidBaseEdlVersion(currentVersion) || currentVersion !== baseVersion) {
    return {
      stale: true,
      reason: 'version_mismatch',
      message: `Base EDL version has changed since proposal was generated (expected v${baseVersion}, found v${hasValidBaseEdlVersion(currentVersion) ? currentVersion : 'unknown'}) even though content hash #${baseHash} matches. Regenerate proposal against the latest EDL.`
    };
  }
  return { stale: false, reason: null, message: null };
}

/**
 * Records explicit user approval or rejection on a pending proposal, bound strictly
 * to the exact `proposalId`, `baseEdlHash`, and `baseEdlVersion`.
 */
export function approveProposal(proposal, { decision, proposalId, baseEdlHash, baseEdlVersion, currentEdl, note = null }) {
  if (!proposal || typeof proposal !== 'object') {
    throw new ProposedEdlError('Proposal is required.', 400, 'NO_PROPOSAL');
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new ProposedEdlError('Decision must be "approved" or "rejected".', 400, 'INVALID_DECISION');
  }
  if (proposalId && proposalId !== proposal.proposalId) {
    throw new ProposedEdlError('Proposal ID mismatch. Refresh before approving.', 409, 'PROPOSAL_MISMATCH');
  }
  if (proposal.status === 'applied') {
    throw new ProposedEdlError('Proposal has already been applied.', 409, 'ALREADY_APPLIED');
  }
  if (baseEdlHash && baseEdlHash !== proposal.baseEdl?.edlHash) {
    throw new ProposedEdlError('Base EDL hash mismatch. Regenerate proposal against the latest EDL.', 409, 'STALE_PROPOSAL');
  }
  if (baseEdlVersion !== undefined && baseEdlVersion !== null && baseEdlVersion !== proposal.baseEdl?.version) {
    throw new ProposedEdlError('Base EDL version mismatch. Regenerate proposal against the latest EDL.', 409, 'STALE_PROPOSAL');
  }
  if (decision === 'approved') {
    if (!hasValidBaseEdlVersion(proposal.baseEdl?.version)) {
      throw new ProposedEdlError(
        'Legacy proposal is missing base EDL version metadata and cannot be approved or applied. Regenerate proposal against the current EDL.',
        409,
        'STALE_PROPOSAL'
      );
    }
    if (currentEdl !== undefined) {
      const staleness = evaluateProposalStaleness(proposal, currentEdl);
      if (staleness.stale) {
        throw new ProposedEdlError(staleness.message, 409, 'STALE_PROPOSAL');
      }
    }
  }
  const now = new Date().toISOString();
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 400) : null;
  const updated = structuredClone(proposal);
  updated.status = decision;
  updated.approval = {
    status: decision,
    proposalId: updated.proposalId,
    baseEdlVersion: hasValidBaseEdlVersion(updated.baseEdl?.version) ? updated.baseEdl.version : null,
    baseEdlHash: updated.baseEdl?.edlHash ?? null,
    proposedEdlHash: updated.proposedEdl?.edlHash ?? null,
    decidedAt: now,
    note: cleanNote
  };
  return updated;
}

/**
 * Safely applies an explicitly approved proposal to create a NEW EDL version.
 * Never mutates the existing approved EDL object, preserves full version history,
 * leaves `project.sync` untouched, and preserves existing saved graphics.
 */
export function applyApprovedProposal({ project, proposal }) {
  if (!project?.edl) {
    throw new ProposedEdlError('Project has no base EDL to apply against.', 400, 'NO_BASE_EDL');
  }
  if (!proposal || typeof proposal !== 'object') {
    throw new ProposedEdlError('Proposal is required.', 400, 'NO_PROPOSAL');
  }
  if (proposal.status === 'applied') {
    throw new ProposedEdlError('Proposal has already been applied.', 409, 'ALREADY_APPLIED');
  }
  if (proposal.status !== 'approved' || proposal.approval?.status !== 'approved') {
    throw new ProposedEdlError(
      `Proposal must be explicitly approved before application (current status: "${proposal.status}").`,
      409,
      'PROPOSAL_NOT_APPROVED'
    );
  }

  if (proposal.projectId && project.id && proposal.projectId !== project.id) {
    throw new ProposedEdlError(
      'Proposal belongs to a different project and cannot be applied here.',
      409,
      'PROJECT_MISMATCH'
    );
  }
  const currentEdl = project.edl;
  const staleness = evaluateProposalStaleness(proposal, currentEdl);
  if (staleness.stale) {
    throw new ProposedEdlError(staleness.message, 409, 'STALE_PROPOSAL');
  }
  if (
    proposal.approval?.baseEdlVersion !== undefined &&
    proposal.approval.baseEdlVersion !== proposal.baseEdl.version
  ) {
    throw new ProposedEdlError(
      `Proposal approval version mismatch (approved v${proposal.approval.baseEdlVersion}, base v${proposal.baseEdl.version}). Regenerate proposal against the latest EDL.`,
      409,
      'STALE_PROPOSAL'
    );
  }
  if (
    proposal.approval?.baseEdlHash !== undefined &&
    proposal.approval.baseEdlHash !== proposal.baseEdl.edlHash
  ) {
    throw new ProposedEdlError(
      `Proposal approval hash mismatch (approved #${proposal.approval.baseEdlHash}, base #${proposal.baseEdl.edlHash}). Regenerate proposal against the latest EDL.`,
      409,
      'STALE_PROPOSAL'
    );
  }

  const allowedRecIds = new Set(proposal.approvedRecommendationIds ?? []);
  for (const op of proposal.operations ?? []) {
    if (!allowedRecIds.has(op.recommendationId)) {
      throw new ProposedEdlError(
        `Disallowed operation referencing unapproved recommendation "${op.recommendationId}".`,
        400,
        'DISALLOWED_OPERATION'
      );
    }
  }

  // Deep clone — current approved EDL stays strictly immutable
  const prevHistory = Array.isArray(currentEdl.history) ? structuredClone(currentEdl.history) : [];
  const nextEdl = structuredClone(proposal.proposedEdl);
  const nextVersion = (currentEdl.version ?? 0) + 1;
  const now = new Date().toISOString();

  // Preserve existing base graphics even if a custom proposal omitted them
  if (Array.isArray(currentEdl.graphics) && currentEdl.graphics.length > 0 && !Array.isArray(nextEdl.graphics)) {
    nextEdl.graphics = structuredClone(currentEdl.graphics);
  }
  if (Array.isArray(currentEdl.graphics) && currentEdl.graphics.length > 0 && Array.isArray(nextEdl.graphics)) {
    const existingIds = new Set(nextEdl.graphics.map(g => g.id));
    for (const g of currentEdl.graphics) {
      if (!existingIds.has(g.id)) {
        nextEdl.graphics.push(structuredClone(g));
      }
    }
  }

  // Preserve existing sync records verbatim
  if (currentEdl.synchronization) {
    nextEdl.synchronization = structuredClone(currentEdl.synchronization);
  }

  nextEdl.version = nextVersion;
  nextEdl.planId = randomUUID();
  nextEdl.createdAt = now;
  nextEdl.edlHash = computeEdlHash(nextEdl);
  nextEdl.validation = validateEdl(nextEdl);
  if (!nextEdl.validation.valid) {
    throw new ProposedEdlError(
      `Applied EDL failed validation: ${nextEdl.validation.errors.join('; ')}`,
      400,
      'INVALID_APPLIED_EDL'
    );
  }

  // Record lineage without auto-approving the newly generated EDL for rendering
  nextEdl.appliedFromProposal = {
    proposalId: proposal.proposalId,
    baseVersion: currentEdl.version,
    baseEdlHash: currentEdl.edlHash,
    proposalApprovedAt: proposal.approval.decidedAt,
    approvedRecommendationIds: [...allowedRecIds]
  };
  nextEdl.approval = {
    status: 'pending',
    version: nextVersion,
    edlHash: nextEdl.edlHash,
    decidedAt: null,
    note: `Created from explicitly approved proposal ${proposal.proposalId} against v${currentEdl.version}. Review and approve before rendering.`,
    previousApproval:
      currentEdl.approval?.status === 'approved' || currentEdl.approval?.status === 'rejected'
        ? structuredClone(currentEdl.approval)
        : currentEdl.approval?.previousApproval ?? null
  };

  // Ensure the prior approved EDL entry is preserved in history
  const hasCurrentInHistory = prevHistory.some(h => h.version === currentEdl.version && h.edlHash === currentEdl.edlHash);
  const preservedHistory = hasCurrentInHistory
    ? prevHistory
    : [
        {
          planId: currentEdl.planId,
          version: currentEdl.version,
          edlHash: currentEdl.edlHash,
          createdAt: currentEdl.createdAt,
          plannerKind: currentEdl.planner?.kind ?? 'deterministic',
          changeType: 'preserved-approved',
          instruction: currentEdl.instruction ?? '',
          strategySummary: currentEdl.strategy?.summary ?? '',
          totalDurationSeconds: currentEdl.totalDurationSeconds,
          segmentCount: currentEdl.segments?.length ?? 0,
          warningCount: currentEdl.warnings?.length ?? 0,
          unresolvedCount: currentEdl.unresolvedDecisions?.length ?? 0,
          approvalStatus: currentEdl.approval?.status ?? 'pending'
        },
        ...prevHistory
      ];

  const newEntry = {
    planId: nextEdl.planId,
    version: nextEdl.version,
    edlHash: nextEdl.edlHash,
    createdAt: nextEdl.createdAt,
    plannerKind: nextEdl.planner?.kind ?? 'deterministic',
    changeType: 'proposal-applied',
    proposalId: proposal.proposalId,
    instruction: nextEdl.instruction ?? '',
    strategySummary: nextEdl.strategy?.summary ?? '',
    totalDurationSeconds: nextEdl.totalDurationSeconds,
    segmentCount: nextEdl.segments?.length ?? 0,
    warningCount: nextEdl.warnings?.length ?? 0,
    unresolvedCount: nextEdl.unresolvedDecisions?.length ?? 0,
    approvalStatus: nextEdl.approval.status
  };
  nextEdl.history = [newEntry, ...preservedHistory].slice(0, 24);

  const appliedProposal = structuredClone(proposal);
  appliedProposal.status = 'applied';
  appliedProposal.applied = {
    appliedAt: now,
    newEdlVersion: nextEdl.version,
    newEdlHash: nextEdl.edlHash,
    baseEdlVersion: currentEdl.version,
    baseEdlHash: currentEdl.edlHash
  };

  return { newEdl: nextEdl, proposal: appliedProposal };
}

export async function loadProjectProposals(workspaceDir, projectId) {
  const fp = path.join(workspaceDir, projectId, 'proposals.json');
  try {
    const raw = JSON.parse(await fs.readFile(fp, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export async function saveProjectProposals(workspaceDir, projectId, proposals) {
  const dir = path.join(workspaceDir, projectId);
  await fs.mkdir(dir, { recursive: true });
  const fp = path.join(dir, 'proposals.json');
  await atomicWriteJson(fp, proposals);
  return proposals;
}

function clampTime(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Number(Math.max(min, Math.min(max, n)).toFixed(3));
}

function cleanText(val, fallback = '') {
  return typeof val === 'string' && val.trim() ? val.trim().slice(0, 180) : fallback;
}
