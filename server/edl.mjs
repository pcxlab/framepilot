import { createHash, randomUUID } from 'node:crypto';
import { summarizeProductionSources } from './classification.mjs';
import {
  SYNC_STATUS,
  classifySyncVerification,
  extractInheritanceProvenance,
  selectSyncReference
} from './sync.mjs';
import { validateGraphics } from './graphics.mjs';
import { normalizeCaptionStyle, validateCaptions } from './captions.mjs';

export const EDL_SCHEMA_VERSION = '1.0.0';

export const OUTPUT_PRESETS = {
  'youtube-16x9': {
    id: 'youtube-16x9',
    label: 'YouTube long-form / tutorial (16:9)',
    width: 1920,
    height: 1080,
    aspectRatio: '16:9',
    frameRate: 30,
    container: 'mp4',
    videoCodec: 'libx264',
    audioCodec: 'aac',
    audioSampleRate: 48000,
    audioChannels: 2,
    audioChannelLayout: 'stereo'
  },
  'short-9x16': {
    id: 'short-9x16',
    label: 'Short-form vertical (9:16)',
    width: 1080,
    height: 1920,
    aspectRatio: '9:16',
    frameRate: 30,
    container: 'mp4',
    videoCodec: 'libx264',
    audioCodec: 'aac',
    audioSampleRate: 48000,
    audioChannels: 2,
    audioChannelLayout: 'stereo'
  },
  'archival-source': {
    id: 'archival-source',
    label: 'Match primary source aspect',
    width: null,
    height: null,
    aspectRatio: 'source',
    frameRate: 30,
    container: 'mp4',
    videoCodec: 'libx264',
    audioCodec: 'aac',
    audioSampleRate: 48000,
    audioChannels: 2,
    audioChannelLayout: 'stereo'
  }
};

export const PIP_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
export const PIP_SHAPES = ['rounded-rect', 'circle', 'rect'];
export const PIP_BORDER_LIMITS = { minWidthPx: 1, maxWidthPx: 24, minOpacity: 0.1, maxOpacity: 1 };
export const DEFAULT_PIP_BORDER = { enabled: false, color: '#FFFFFF', width: 4, opacity: 1 };
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Validates an optional circular Presenter PiP border configuration.
 * Returns `{ valid, errors, normalized }` where `normalized` is null when disabled/omitted.
 */
export function validatePipBorder(raw) {
  if (raw == null || raw === false) {
    return { valid: true, errors: [], normalized: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['pipBorder must be an object.'], normalized: null };
  }
  const errors = [];
  const enabled = Boolean(raw.enabled);
  const rawColor = raw.color ?? DEFAULT_PIP_BORDER.color;
  const rawWidth = raw.width ?? DEFAULT_PIP_BORDER.width;
  const rawOpacity = raw.opacity ?? DEFAULT_PIP_BORDER.opacity;

  if (typeof rawColor !== 'string' || !HEX_COLOR_RE.test(rawColor.trim())) {
    errors.push('pipBorder.color must be a 6-digit hex color (e.g. "#FFFFFF").');
  }
  const widthNum = Number(rawWidth);
  if (!Number.isFinite(widthNum) || widthNum < PIP_BORDER_LIMITS.minWidthPx || widthNum > PIP_BORDER_LIMITS.maxWidthPx) {
    errors.push(`pipBorder.width must be between ${PIP_BORDER_LIMITS.minWidthPx} and ${PIP_BORDER_LIMITS.maxWidthPx} px (1080p baseline).`);
  }
  const opacityNum = Number(rawOpacity);
  if (!Number.isFinite(opacityNum) || opacityNum < PIP_BORDER_LIMITS.minOpacity || opacityNum > PIP_BORDER_LIMITS.maxOpacity) {
    errors.push(`pipBorder.opacity must be between ${PIP_BORDER_LIMITS.minOpacity} and ${PIP_BORDER_LIMITS.maxOpacity}.`);
  }

  if (errors.length > 0) {
    return { valid: false, errors, normalized: null };
  }

  const normalized = {
    enabled,
    color: rawColor.trim().toUpperCase(),
    width: Math.round(widthNum),
    opacity: Number(opacityNum.toFixed(2))
  };
  return { valid: true, errors: [], normalized: enabled ? normalized : { ...normalized, enabled: false } };
}

/**
 * Scales a baseline circular border width (at 384px PiP diameter / 1080p 0.20 scale)
 * proportionally to the actual rendered circular PiP diameter, capped at 12% of diameter.
 */
export function resolveCircularBorderWidthPx(baseWidth, diameter) {
  const safeBase = Math.max(PIP_BORDER_LIMITS.minWidthPx, Math.min(PIP_BORDER_LIMITS.maxWidthPx, Number(baseWidth) || DEFAULT_PIP_BORDER.width));
  const scaled = Math.round(safeBase * (diameter / 384));
  const maxAllowed = Math.max(1, Math.floor(diameter * 0.12));
  return Math.max(1, Math.min(maxAllowed, scaled));
}
export const PRESENTER_MODES = ['pip', 'switch', 'presenter-only', 'screen-only'];
export const GAP_FALLBACK_MODES = ['secondary-presenter-pip', 'hold-screen-only', 'hide-pip'];
export const TRANSITION_STYLES = ['cut', 'crossfade'];

const MIN_SEGMENT_DURATION_SEC = 0.1;

/**
 * Provider-independent planner interface.
 * Future LLM adapters can implement `{ id, kind: 'model', label, generate(project, options) }`
 * and plug directly into `planProjectEdl` without changing UI or rendering code.
 */
export function createDeterministicEdlProvider() {
  return {
    id: 'deterministic-local',
    kind: 'deterministic',
    label: 'Deterministic Local Planner (no LLM)',
    generate: (project, options = {}) => buildDeterministicEdl(project, options)
  };
}

/**
 * Generates a versioned, reviewable EDL using the given planning provider.
 * Always resets approval to `pending` on any newly generated plan — never auto-approves.
 */
export async function planProjectEdl(project, options = {}, provider = createDeterministicEdlProvider()) {
  const previous = project?.edl ?? null;
  const nextVersion = (previous?.version ?? 0) + 1;
  const edl = await provider.generate(project, {
    ...options,
    version: nextVersion,
    previousEdl: previous
  });

  edl.planner = {
    providerId: provider.id,
    kind: provider.kind,
    label: provider.label,
    modelUsed: null
  };

  const hash = computeEdlHash(edl);
  edl.edlHash = hash;
  edl.inputFingerprint = computeProjectInputFingerprint(project);
  edl.stale = false;
  edl.staleReason = null;

  const validation = validateEdl(edl);
  edl.validation = validation;

  // Never auto-approve generated plans. Preserve audit info if a previous plan was approved.
  edl.approval = {
    status: previous?.approval?.status === 'approved' ? 'invalidated' : 'pending',
    version: nextVersion,
    edlHash: hash,
    decidedAt: null,
    note:
      previous?.approval?.status === 'approved'
        ? `Previous approval for v${previous.version} invalidated because EDL was updated to v${nextVersion}.`
        : null,
    previousApproval:
      previous?.approval?.status === 'approved' || previous?.approval?.status === 'rejected'
        ? {
            status: previous.approval.status,
            version: previous.approval.version,
            edlHash: previous.approval.edlHash,
            decidedAt: previous.approval.decidedAt,
            note: previous.approval.note ?? null
          }
        : previous?.approval?.previousApproval ?? null
  };

  const historyEntry = {
    planId: edl.planId,
    version: edl.version,
    edlHash: edl.edlHash,
    createdAt: edl.createdAt,
    plannerKind: edl.planner.kind,
    changeType: options.changeType ?? 'plan-generated',
    instruction: edl.instruction,
    strategySummary: edl.strategy.summary,
    totalDurationSeconds: edl.totalDurationSeconds,
    segmentCount: edl.segments.length,
    warningCount: edl.warnings.length,
    unresolvedCount: edl.unresolvedDecisions.length,
    approvalStatus: edl.approval.status
  };

  // Avoid appending duplicate history entries with identical content hashes.
  const prevHistory = Array.isArray(previous?.history) ? previous.history : [];
  const isDuplicateHash = prevHistory.length > 0 && prevHistory[0]?.edlHash === hash;
  const history = isDuplicateHash
    ? prevHistory
    : [historyEntry, ...prevHistory].slice(0, 12);
  edl.history = history;

  return edl;
}

/**
 * Applies explicit user approval or rejection tied strictly to the exact EDL version and hash.
 */
export function applyEdlApproval(edl, { decision, version, edlHash, note = null }) {
  if (!edl) {
    throw new Error('No EDL exists for this project yet.');
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new Error('Approval decision must be "approved" or "rejected".');
  }
  if (Number(version) !== edl.version || edlHash !== edl.edlHash) {
    const err = new Error('EDL has changed since you loaded it. Refresh and review the latest version before approving.');
    err.statusCode = 409;
    throw err;
  }
  if (decision === 'approved' && edl.stale) {
    const err = new Error('EDL is stale due to project changes. Regenerate the EDL before approving.');
    err.statusCode = 409;
    throw err;
  }
  if (decision === 'approved' && edl.validation && !edl.validation.valid) {
    const err = new Error(`EDL cannot be approved while validation fails: ${edl.validation.errors.join('; ')}`);
    err.statusCode = 400;
    throw err;
  }

  const now = new Date().toISOString();
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 400) : null;

  edl.approval = {
    ...edl.approval,
    status: decision,
    version: edl.version,
    edlHash: edl.edlHash,
    decidedAt: now,
    note: cleanNote
  };

  if (Array.isArray(edl.history)) {
    const entry = edl.history.find(h => h.version === edl.version && h.edlHash === edl.edlHash);
    if (entry) entry.approvalStatus = decision;
  }

  return edl;
}

/**
 * Marks an existing EDL as stale and invalidates any prior approval when project
 * inputs (media, streams, sync results, preferences, instruction) change.
 */
export function invalidateEdlIfChanged(project, reason = 'Project inputs changed.') {
  const edl = project?.edl;
  if (!edl) return false;
  const currentFingerprint = computeProjectInputFingerprint(project);
  if (edl.inputFingerprint === currentFingerprint) {
    return false;
  }
  edl.stale = true;
  edl.staleReason = reason;
  if (edl.approval?.status === 'approved') {
    edl.approval = {
      status: 'invalidated',
      version: edl.version,
      edlHash: edl.edlHash,
      decidedAt: null,
      note: `Approval invalidated automatically: ${reason}`,
      previousApproval: {
        status: 'approved',
        version: edl.approval.version,
        edlHash: edl.approval.edlHash,
        decidedAt: edl.approval.decidedAt,
        note: edl.approval.note ?? null
      }
    };
    if (Array.isArray(edl.history)) {
      const entry = edl.history.find(h => h.version === edl.version && h.edlHash === edl.edlHash);
      if (entry) entry.approvalStatus = 'invalidated';
    }
  }
  return true;
}

/**
 * Core deterministic EDL builder. Uses only real project media, classifications,
 * synchronization offsets/statuses, preferences, and explicit user overrides.
 */
export function buildDeterministicEdl(project, options = {}) {
  const now = new Date().toISOString();
  const version = options.version ?? 1;
  const previousOverrides = options.previousEdl?.overrides ?? {};
  const userOverrides = {
    ...previousOverrides,
    ...(options.overrides ?? {})
  };
  const instruction = typeof options.instruction === 'string'
    ? options.instruction.trim().slice(0, 2000)
    : (project?.agentState?.instruction ?? '').trim().slice(0, 2000);

  const answers = project?.agentState?.answers ?? {};
  const hints = parseInstructionHints(instruction);
  const summary = summarizeProductionSources(project);
  const syncState = project?.sync ?? { results: {}, status: 'idle' };
  const syncResults = syncState.results ?? {};
  const effectiveRef = selectSyncReference(project);

  const streamLookup = new Map();
  for (const media of project?.media ?? []) {
    for (const stream of media.streams ?? []) {
      streamLookup.set(stream.id, { media, stream });
    }
  }

  const getEnabledEntry = streamId => {
    if (!streamId) return null;
    const entry = streamLookup.get(streamId);
    if (!entry || entry.stream.enabled === false) return null;
    return entry;
  };

  const warnings = [];
  const unresolvedDecisions = [];
  const decisionProvenance = {};

  // 1. Output settings (priority: explicit override > instruction > preference > default)
  const prefDelivery = answers['q-delivery-goal'] ?? '';
  let presetId = 'youtube-16x9';
  let outputProv = 'default';
  if (prefDelivery.toLowerCase().includes('9:16') || prefDelivery.toLowerCase().includes('vertical') || prefDelivery.toLowerCase().includes('short')) {
    presetId = 'short-9x16';
    outputProv = 'project-preference';
  } else if (prefDelivery.toLowerCase().includes('16:9') || prefDelivery.toLowerCase().includes('youtube')) {
    presetId = 'youtube-16x9';
    outputProv = 'project-preference';
  } else if (prefDelivery.toLowerCase().includes('archival')) {
    presetId = 'archival-source';
    outputProv = 'project-preference';
  }
  if (hints.presetId) {
    presetId = hints.presetId;
    outputProv = 'instruction';
  }
  if (userOverrides.outputPreset && OUTPUT_PRESETS[userOverrides.outputPreset]) {
    presetId = userOverrides.outputPreset;
    outputProv = 'user-override';
  }
  const preset = OUTPUT_PRESETS[presetId];
  decisionProvenance.outputSettings = outputProv;

  // 2. Source selections (respect enabled/excluded, classification, and overrides)
  const screenCandidates = collectCategoryEnabled(summary, 'screen', getEnabledEntry);
  const presenterCandidates = collectCategoryEnabled(summary, 'presenter', getEnabledEntry);
  const audioCandidates = collectCategoryEnabled(summary, 'audio', getEnabledEntry);

  const screenEntry =
    pickOverridden(userOverrides.screenStreamId, screenCandidates, getEnabledEntry, 'video') ??
    screenCandidates.find(e => e.stream.priority === 'primary') ??
    screenCandidates[0] ??
    null;

  const presenterPrimaryEntry =
    pickOverridden(userOverrides.presenterPrimaryStreamId, presenterCandidates, getEnabledEntry, 'video') ??
    presenterCandidates.find(e => e.stream.priority === 'primary') ??
    presenterCandidates[0] ??
    null;

  const presenterSecondaryEntries = presenterCandidates.filter(
    e => e.stream.id !== presenterPrimaryEntry?.stream.id
  );

  const primaryAudioEntry =
    pickOverridden(userOverrides.primaryAudioStreamId, audioCandidates, getEnabledEntry, 'audio') ??
    (hints.preferSecondaryAudio ? audioCandidates.find(e => e.stream.priority === 'secondary') : null) ??
    audioCandidates.find(e => e.stream.priority === 'primary') ??
    audioCandidates[0] ??
    null;

  const secondaryAudioEntries = audioCandidates.filter(
    e => e.stream.id !== primaryAudioEntry?.stream.id
  );

  decisionProvenance.primaryAudio = userOverrides.primaryAudioStreamId
    ? 'user-override'
    : hints.preferSecondaryAudio
      ? 'instruction'
      : 'classification-default';
  decisionProvenance.screenSource = userOverrides.screenStreamId ? 'user-override' : 'classification-default';
  decisionProvenance.presenterSource = userOverrides.presenterPrimaryStreamId ? 'user-override' : 'classification-default';

  // 3. Presenter composition & layout
  const prefVisual = `${answers['q-visual-priority'] ?? ''} ${answers['q-video-layout'] ?? ''}`.toLowerCase();
  let presenterMode = 'pip';
  let layoutProv = 'default';
  if (screenEntry && !presenterPrimaryEntry) {
    presenterMode = 'screen-only';
  } else if (!screenEntry && presenterPrimaryEntry) {
    presenterMode = 'presenter-only';
  } else if (prefVisual.includes('picture-in-picture') || prefVisual.includes('pip')) {
    presenterMode = 'pip';
    layoutProv = 'project-preference';
  } else if (prefVisual.includes('switch')) {
    presenterMode = 'switch';
    layoutProv = 'project-preference';
  }
  if (hints.presenterMode) {
    presenterMode = hints.presenterMode;
    layoutProv = 'instruction';
  }
  if (userOverrides.presenterMode && PRESENTER_MODES.includes(userOverrides.presenterMode)) {
    presenterMode = userOverrides.presenterMode;
    layoutProv = 'user-override';
  }
  decisionProvenance.presenterMode = layoutProv;

  const pipPosition =
    PIP_POSITIONS.includes(userOverrides.pipPosition)
      ? userOverrides.pipPosition
      : hints.pipPosition ?? 'bottom-right';
  const pipScale =
    typeof userOverrides.pipScale === 'number' && Number.isFinite(userOverrides.pipScale)
      ? Math.max(0.15, Math.min(0.45, Number(userOverrides.pipScale.toFixed(2))))
      : 0.26;
  const pipShape =
    PIP_SHAPES.includes(userOverrides.pipShape)
      ? userOverrides.pipShape
      : hints.pipShape ?? null;
  const pipBorderCheck = validatePipBorder(userOverrides.pipBorder);
  const pipBorder = pipBorderCheck.valid ? pipBorderCheck.normalized : null;
  const activeCircleBorder = pipShape === 'circle' && pipBorder?.enabled ? pipBorder : null;
  const gapFallback =
    GAP_FALLBACK_MODES.includes(userOverrides.gapFallback)
      ? userOverrides.gapFallback
      : hints.gapFallback ?? (presenterSecondaryEntries.length > 0 ? 'secondary-presenter-pip' : 'hold-screen-only');
  const transitionStyle =
    TRANSITION_STYLES.includes(userOverrides.transitionStyle)
      ? userOverrides.transitionStyle
      : 'crossfade';
  const transitionDuration = transitionStyle === 'crossfade' ? 0.25 : 0;
  const preserveSecondaryAudioBackup = userOverrides.includeSecondaryAudioAsBackup !== false;

  const outputSettings = {
    presetId: preset.id,
    label: preset.label,
    width: preset.width ?? screenEntry?.stream.width ?? presenterPrimaryEntry?.stream.width ?? 1920,
    height: preset.height ?? screenEntry?.stream.height ?? presenterPrimaryEntry?.stream.height ?? 1080,
    aspectRatio: preset.aspectRatio === 'source'
      ? computeAspectRatio(screenEntry?.stream.width ?? presenterPrimaryEntry?.stream.width, screenEntry?.stream.height ?? presenterPrimaryEntry?.stream.height)
      : preset.aspectRatio,
    frameRate: hints.frameRate ?? preset.frameRate,
    container: preset.container,
    videoCodec: preset.videoCodec,
    audioCodec: preset.audioCodec,
    audioSampleRate: primaryAudioEntry?.stream.sampleRate ?? preset.audioSampleRate,
    audioChannels: primaryAudioEntry?.stream.channels ?? preset.audioChannels,
    audioChannelLayout: primaryAudioEntry?.stream.channelLayout ?? preset.audioChannelLayout
  };

  // 4. Inspect real sync state for every active selected stream (never invent offsets!)
  const allConsidered = [
    screenEntry,
    presenterPrimaryEntry,
    ...presenterSecondaryEntries,
    primaryAudioEntry,
    ...secondaryAudioEntries
  ].filter(Boolean);

  const uniqueConsidered = Array.from(new Map(allConsidered.map(e => [e.stream.id, e])).values());
  const syncLookup = new Map();
  const syncStreamSummaries = [];

  for (const entry of uniqueConsidered) {
    const syncRes = syncResults[entry.stream.id] ?? null;
    syncLookup.set(entry.stream.id, syncRes);
    const verificationState = classifySyncVerification(syncRes);
    const inheritance = extractInheritanceProvenance(syncRes, syncResults);
    syncStreamSummaries.push({
      streamId: entry.stream.id,
      mediaId: entry.media.id,
      mediaName: entry.media.name,
      streamIndex: entry.stream.streamIndex,
      type: entry.stream.type,
      sourceLabel: entry.stream.sourceLabel ?? null,
      offsetSeconds: syncRes?.offsetSeconds ?? null,
      status: syncRes?.status ?? 'missing',
      verificationState,
      confidence: syncRes?.confidence ?? 0,
      verifiedConfidence:
        verificationState === 'manual_unverified' || verificationState === 'unaligned'
          ? null
          : verificationState === 'inherited_same_source' && inheritance && !inheritance.anchorVerified
            ? null
            : syncRes?.confidence ?? null,
      method: syncRes?.method ?? 'none',
      manual: Boolean(syncRes?.manual),
      ...(inheritance ? { inheritedFrom: inheritance } : {}),
      ...(syncRes?.evidence?.drift ? { drift: syncRes.evidence.drift } : {})
    });

    if (!syncRes) {
      warnings.push({
        id: `warn-missing-sync-${entry.stream.id}`,
        severity: 'warning',
        streamId: entry.stream.id,
        sourceName: entry.media.name,
        message: `${entry.media.name} #${entry.stream.streamIndex} has no saved synchronization result yet.`
      });
    } else if (syncRes.status === SYNC_STATUS.NOT_SYNCHRONIZED) {
      warnings.push({
        id: `warn-unsync-${entry.stream.id}`,
        severity: 'error',
        streamId: entry.stream.id,
        sourceName: entry.media.name,
        message: `${entry.media.name} #${entry.stream.streamIndex} is not synchronized. It cannot be placed on the timeline without a manual offset.`
      });
      unresolvedDecisions.push({
        id: `unres-unsync-${entry.stream.id}`,
        category: 'synchronization',
        streamId: entry.stream.id,
        prompt: `Provide a synchronization offset or exclude ${entry.media.name} #${entry.stream.streamIndex}.`,
        options: ['Adjust offset in Sync view', 'Exclude stream in Workspace', 'Proceed without this stream']
      });
    } else if (syncRes.status === SYNC_STATUS.NEEDS_REVIEW) {
      warnings.push({
        id: `warn-review-${entry.stream.id}`,
        severity: 'warning',
        streamId: entry.stream.id,
        sourceName: entry.media.name,
        message: `${entry.media.name} #${entry.stream.streamIndex} offset (${formatSigned(syncRes.offsetSeconds)}) has status Needs Review (confidence ${Math.round((syncRes.confidence ?? 0) * 100)}%, method ${syncRes.method}).`
      });
      unresolvedDecisions.push({
        id: `unres-review-${entry.stream.id}`,
        category: 'synchronization',
        streamId: entry.stream.id,
        prompt: `Confirm or adjust the uncertain ${formatSigned(syncRes.offsetSeconds)} offset for ${entry.media.name} #${entry.stream.streamIndex} before rendering.`,
        options: [
          'Keep estimated offset for draft review',
          'Hide this source during uncertain gaps',
          'Verify and set manual offset in Sync view'
        ]
      });
    } else if (verificationState === 'inherited_same_source' && inheritance && !inheritance.anchorVerified) {
      warnings.push({
        id: `warn-inherited-unverified-${entry.stream.id}`,
        severity: 'warning',
        streamId: entry.stream.id,
        sourceName: entry.media.name,
        message: `${entry.media.name} #${entry.stream.streamIndex} inherits alignment from ${inheritance.anchorStreamId ?? 'companion stream'}, which is not independently verified.`
      });
      unresolvedDecisions.push({
        id: `unres-inherited-unverified-${entry.stream.id}`,
        category: 'synchronization',
        streamId: entry.stream.id,
        prompt: `Verify the anchor stream alignment for ${entry.media.name} #${entry.stream.streamIndex} before rendering.`,
        options: [
          'Verify companion audio in Sync view',
          'Set manual offset in Sync view',
          'Keep inherited draft offset'
        ]
      });
    } else if (verificationState === 'manual_unverified') {
      warnings.push({
        id: `warn-manual-${entry.stream.id}`,
        severity: 'warning',
        streamId: entry.stream.id,
        sourceName: entry.media.name,
        message: `${entry.media.name} #${entry.stream.streamIndex} uses a manually entered offset (${formatSigned(syncRes.offsetSeconds)}). It is NOT independently verified by waveform/timecode analysis.`
      });
      unresolvedDecisions.push({
        id: `unres-manual-${entry.stream.id}`,
        category: 'synchronization',
        streamId: entry.stream.id,
        prompt: `Confirm the manual offset (${formatSigned(syncRes.offsetSeconds)}) for ${entry.media.name} #${entry.stream.streamIndex} or re-run automated verification in Sync view.`,
        options: [
          'Keep manual offset (user-accepted)',
          'Verify visually before rendering',
          'Reset to automatic sync in Sync view'
        ]
      });
    }
  }

  const derivedSync = deriveEdlSyncStatus(syncStreamSummaries, Boolean(syncState.stale));

  if (syncState.stale) {
    warnings.push({
      id: 'warn-sync-stale',
      severity: 'warning',
      streamId: null,
      sourceName: null,
      message: `Saved synchronization results are stale: ${syncState.staleReason ?? 'recalculate in Sync view.'}`
    });
  }

  if (!screenEntry && !presenterPrimaryEntry && !primaryAudioEntry) {
    warnings.push({
      id: 'warn-no-sources',
      severity: 'error',
      streamId: null,
      sourceName: null,
      message: 'No enabled Screen, Presenter, or Audio sources are available to assemble an EDL.'
    });
  }

  // 5. Compute timeline spans strictly from real offsets and stream durations
  const spanFor = entry => {
    if (!entry) return null;
    const duration = entry.stream.durationSeconds ?? entry.media.durationSeconds;
    if (duration == null || !Number.isFinite(duration) || duration <= 0) return null;
    const syncRes = syncLookup.get(entry.stream.id);
    if (!syncRes || typeof syncRes.offsetSeconds !== 'number' || syncRes.status === SYNC_STATUS.NOT_SYNCHRONIZED) {
      return null;
    }
    return {
      entry,
      syncRes,
      rawStart: syncRes.offsetSeconds,
      rawEnd: syncRes.offsetSeconds + duration,
      duration
    };
  };

  const activeSpans = [
    spanFor(screenEntry),
    spanFor(presenterPrimaryEntry),
    ...presenterSecondaryEntries.map(spanFor),
    spanFor(primaryAudioEntry)
  ].filter(Boolean);

  // If no synchronized spans exist, fall back cleanly to an empty EDL with explicit unresolved decision
  const rawTimelineStart = activeSpans.length > 0 ? Math.min(...activeSpans.map(s => s.rawStart)) : 0;
  const anchorShift = rawTimelineStart < 0 ? -rawTimelineStart : 0;

  // Prefer the continuous primary audio + screen timeline span; do not invent extra black tail for unconfirmed secondary video
  const coreSpans = [
    spanFor(screenEntry),
    spanFor(presenterPrimaryEntry),
    spanFor(primaryAudioEntry)
  ].filter(Boolean);

  const timelineEndRaw =
    coreSpans.length > 0
      ? Math.max(...coreSpans.map(s => s.rawEnd))
      : activeSpans.length > 0
        ? Math.max(...activeSpans.map(s => s.rawEnd))
        : 0;

  const timelineStartRaw =
    coreSpans.length > 0
      ? Math.min(...coreSpans.map(s => s.rawStart))
      : rawTimelineStart;

  const toTimeline = raw => roundTime(raw + anchorShift);
  const effectiveStart = toTimeline(timelineStartRaw);
  const effectiveEnd = toTimeline(timelineEndRaw);

  // Collect exact boundary timestamps strictly inside [effectiveStart, effectiveEnd]
  const rawBoundaries = [effectiveStart, effectiveEnd];
  for (const s of activeSpans) {
    const t0 = toTimeline(s.rawStart);
    const t1 = toTimeline(s.rawEnd);
    if (t0 > effectiveStart + MIN_SEGMENT_DURATION_SEC && t0 < effectiveEnd - MIN_SEGMENT_DURATION_SEC) {
      rawBoundaries.push(t0);
    }
    if (t1 > effectiveStart + MIN_SEGMENT_DURATION_SEC && t1 < effectiveEnd - MIN_SEGMENT_DURATION_SEC) {
      rawBoundaries.push(t1);
    }
  }

  rawBoundaries.sort((a, b) => a - b);
  const boundaries = [];
  for (const b of rawBoundaries) {
    if (boundaries.length === 0 || b - boundaries[boundaries.length - 1] >= MIN_SEGMENT_DURATION_SEC) {
      boundaries.push(roundTime(b));
    }
  }
  if (boundaries.length > 0 && boundaries[boundaries.length - 1] < effectiveEnd) {
    boundaries[boundaries.length - 1] = roundTime(effectiveEnd);
  }

  const coversAt = (span, tMid) => {
    if (!span) return false;
    return toTimeline(span.rawStart) <= tMid && tMid <= toTimeline(span.rawEnd);
  };

  const screenSpan = spanFor(screenEntry);
  const presenterPrimarySpan = spanFor(presenterPrimaryEntry);
  const presenterSecondarySpans = presenterSecondaryEntries.map(spanFor).filter(Boolean);
  const primaryAudioSpan = spanFor(primaryAudioEntry);

  const segmentOverrides = userOverrides.segments ?? {};
  const segments = [];

  for (let i = 0; i < boundaries.length - 1; i++) {
    const tIn = boundaries[i];
    const tOut = boundaries[i + 1];
    const dur = roundTime(tOut - tIn);
    if (dur < MIN_SEGMENT_DURATION_SEC) continue;
    const tMid = (tIn + tOut) / 2;
    const id = `segment-${String(segments.length + 1).padStart(2, '0')}`;
    const segOverride = segmentOverrides[id] ?? {};

    const hasScreen = coversAt(screenSpan, tMid);
    const hasPresenterPrimary = coversAt(presenterPrimarySpan, tMid);
    const coveringSecondary = presenterSecondarySpans.find(s => coversAt(s, tMid)) ?? null;
    const hasPrimaryAudio = coversAt(primaryAudioSpan, tMid);

    // Choose base video and presenter overlay
    let baseSpan = null;
    let presenterSpan = null;
    let presenterRole = 'none';
    let layout = 'screen-full';
    const segWarnings = [];

    if (presenterMode === 'presenter-only') {
      baseSpan = hasPresenterPrimary ? presenterPrimarySpan : coveringSecondary ?? (hasScreen ? screenSpan : null);
      layout = baseSpan ? 'presenter-full' : 'gap';
      if (!hasPresenterPrimary && coveringSecondary) {
        segWarnings.push('Primary presenter unavailable; using secondary presenter source.');
      }
    } else if (presenterMode === 'screen-only') {
      baseSpan = hasScreen ? screenSpan : hasPresenterPrimary ? presenterPrimarySpan : coveringSecondary;
      layout = hasScreen ? 'screen-full' : baseSpan ? 'presenter-full' : 'gap';
    } else if (presenterMode === 'switch') {
      if (hasPresenterPrimary && !hasScreen) {
        baseSpan = presenterPrimarySpan;
        layout = 'presenter-full';
      } else if (hasScreen) {
        baseSpan = screenSpan;
        layout = 'screen-full';
        if (hasPresenterPrimary) {
          segWarnings.push('Switch mode selected: manual angle-cut points are not automated in this milestone; defaulting to Screen Primary.');
        }
      } else {
        baseSpan = coveringSecondary;
        layout = baseSpan ? 'presenter-full' : 'gap';
      }
    } else {
      // PiP mode (default when Screen + Presenter are present)
      if (hasScreen) {
        baseSpan = screenSpan;
        if (hasPresenterPrimary) {
          presenterSpan = presenterPrimarySpan;
          presenterRole = 'primary';
          layout = 'screen-with-pip';
        } else if (coveringSecondary && gapFallback === 'secondary-presenter-pip') {
          presenterSpan = coveringSecondary;
          presenterRole = 'secondary-fallback';
          layout = 'screen-with-pip';
          segWarnings.push(
            `Primary presenter unavailable; falling back to secondary presenter (${coveringSecondary.entry.media.name} #${coveringSecondary.entry.stream.streamIndex}).`
          );
        } else {
          layout = 'screen-full';
          if (!hasPresenterPrimary) {
            segWarnings.push(
              presenterSecondaryEntries.length > 0
                ? 'Presenter unavailable — Screen Primary remains full-frame (secondary presenter retained in project; not used in this composition).'
                : 'Presenter unavailable — Screen Primary remains full-frame.'
            );
          }
        }
      } else if (hasPresenterPrimary) {
        baseSpan = presenterPrimarySpan;
        layout = 'presenter-full';
        segWarnings.push('Primary screen unavailable; showing Primary presenter full frame.');
      } else if (coveringSecondary) {
        baseSpan = coveringSecondary;
        layout = 'presenter-full';
        segWarnings.push('Primary sources unavailable; falling back to secondary presenter.');
      } else {
        layout = 'gap';
        segWarnings.push('No synchronized video source covers this segment.');
      }
    }

    // Per-segment user toggle for presenter PiP visibility
    let presenterVisible = Boolean(presenterSpan);
    if (typeof segOverride.presenterVisible === 'boolean') {
      presenterVisible = segOverride.presenterVisible && Boolean(presenterSpan);
      if (!presenterVisible && layout === 'screen-with-pip') {
        layout = 'screen-full';
      }
    }

    if (presenterSpan && presenterSpan.syncRes.status === SYNC_STATUS.NEEDS_REVIEW) {
      segWarnings.push(
        `Affected by uncertain sync: ${presenterSpan.entry.media.name} #${presenterSpan.entry.stream.streamIndex} (${formatSigned(presenterSpan.syncRes.offsetSeconds)}, Needs Review).`
      );
    } else if (presenterSpan && classifySyncVerification(presenterSpan.syncRes) === 'manual_unverified') {
      segWarnings.push(
        `Uses manually entered offset (not independently verified): ${presenterSpan.entry.media.name} #${presenterSpan.entry.stream.streamIndex} (${formatSigned(presenterSpan.syncRes.offsetSeconds)}).`
      );
    }
    if (baseSpan && baseSpan.syncRes.status === SYNC_STATUS.NEEDS_REVIEW) {
      segWarnings.push(
        `Affected by uncertain sync: ${baseSpan.entry.media.name} #${baseSpan.entry.stream.streamIndex} (${formatSigned(baseSpan.syncRes.offsetSeconds)}, Needs Review).`
      );
    } else if (baseSpan && classifySyncVerification(baseSpan.syncRes) === 'manual_unverified') {
      segWarnings.push(
        `Uses manually entered offset (not independently verified): ${baseSpan.entry.media.name} #${baseSpan.entry.stream.streamIndex} (${formatSigned(baseSpan.syncRes.offsetSeconds)}).`
      );
    }

    const segTransitionIn =
      i === 0
        ? { type: 'none', durationSeconds: 0 }
        : segOverride.transitionIn && TRANSITION_STYLES.includes(segOverride.transitionIn)
          ? { type: segOverride.transitionIn, durationSeconds: segOverride.transitionIn === 'crossfade' ? transitionDuration : 0 }
          : { type: transitionStyle, durationSeconds: transitionDuration };

    const audioTrack = hasPrimaryAudio
      ? (() => {
          const rawIn = tIn - toTimeline(primaryAudioSpan.rawStart);
          const rawOut = tOut - toTimeline(primaryAudioSpan.rawStart);
          const srcIn = clampSourceIn(rawIn, primaryAudioSpan.duration);
          const srcOut = clampSourceOut(rawOut, primaryAudioSpan.duration, srcIn);
          return {
            mediaId: primaryAudioSpan.entry.media.id,
            mediaName: primaryAudioSpan.entry.media.name,
            streamId: primaryAudioSpan.entry.stream.id,
            streamIndex: primaryAudioSpan.entry.stream.streamIndex,
            sourceLabel: primaryAudioSpan.entry.stream.sourceLabel ?? null,
            sourceDurationSeconds: primaryAudioSpan.duration,
            sourceIn: srcIn,
            sourceOut: srcOut,
            offsetSeconds: primaryAudioSpan.syncRes.offsetSeconds,
            syncStatus: primaryAudioSpan.syncRes.status,
            verificationState: classifySyncVerification(primaryAudioSpan.syncRes),
            ...(extractInheritanceProvenance(primaryAudioSpan.syncRes, syncResults)
              ? { inheritedFrom: extractInheritanceProvenance(primaryAudioSpan.syncRes, syncResults) }
              : {}),
            gainDb: 0,
            muted: false,
            role: 'primary-continuous'
          };
        })()
      : {
          mediaId: null,
          mediaName: null,
          streamId: null,
          streamIndex: null,
          sourceLabel: null,
          sourceDurationSeconds: null,
          sourceIn: null,
          sourceOut: null,
          offsetSeconds: null,
          syncStatus: 'missing',
          verificationState: 'unaligned',
          gainDb: 0,
          muted: true,
          role: 'silence'
        };

    const segLabel = buildSegmentLabel(layout, hasPresenterPrimary, presenterRole, i, boundaries.length - 1, gapFallback);
    const segReason = buildSegmentReason(layout, hasPresenterPrimary, presenterRole, i, boundaries.length - 1, gapFallback);

    const videoTrack = baseSpan
      ? (() => {
          const rawIn = tIn - toTimeline(baseSpan.rawStart);
          const rawOut = tOut - toTimeline(baseSpan.rawStart);
          const srcIn = clampSourceIn(rawIn, baseSpan.duration);
          const srcOut = clampSourceOut(rawOut, baseSpan.duration, srcIn);
          return {
            mediaId: baseSpan.entry.media.id,
            mediaName: baseSpan.entry.media.name,
            streamId: baseSpan.entry.stream.id,
            streamIndex: baseSpan.entry.stream.streamIndex,
            category: baseSpan.entry.stream.category,
            priority: baseSpan.entry.stream.priority,
            sourceLabel: baseSpan.entry.stream.sourceLabel ?? null,
            sourceDurationSeconds: baseSpan.duration,
            sourceIn: srcIn,
            sourceOut: srcOut,
            offsetSeconds: baseSpan.syncRes.offsetSeconds,
            syncStatus: baseSpan.syncRes.status,
            verificationState: classifySyncVerification(baseSpan.syncRes),
            ...(extractInheritanceProvenance(baseSpan.syncRes, syncResults)
              ? { inheritedFrom: extractInheritanceProvenance(baseSpan.syncRes, syncResults) }
              : {}),
            syncConfidence: baseSpan.syncRes.confidence,
            syncMethod: baseSpan.syncRes.method,
            scaleMode: 'contain'
          };
        })()
      : null;

    const presenterTrack = presenterSpan
      ? (() => {
          const rawIn = tIn - toTimeline(presenterSpan.rawStart);
          const rawOut = tOut - toTimeline(presenterSpan.rawStart);
          const srcIn = clampSourceIn(rawIn, presenterSpan.duration);
          const srcOut = clampSourceOut(rawOut, presenterSpan.duration, srcIn);
          return {
            visible: presenterVisible,
            role: presenterRole,
            mediaId: presenterSpan.entry.media.id,
            mediaName: presenterSpan.entry.media.name,
            streamId: presenterSpan.entry.stream.id,
            streamIndex: presenterSpan.entry.stream.streamIndex,
            sourceLabel: presenterSpan.entry.stream.sourceLabel ?? null,
            sourceDurationSeconds: presenterSpan.duration,
            sourceIn: srcIn,
            sourceOut: srcOut,
            offsetSeconds: presenterSpan.syncRes.offsetSeconds,
            syncStatus: presenterSpan.syncRes.status,
            verificationState: classifySyncVerification(presenterSpan.syncRes),
            ...(extractInheritanceProvenance(presenterSpan.syncRes, syncResults)
              ? { inheritedFrom: extractInheritanceProvenance(presenterSpan.syncRes, syncResults) }
              : {}),
            syncConfidence: presenterSpan.syncRes.confidence,
            syncMethod: presenterSpan.syncRes.method,
            placement: {
              position: pipPosition,
              widthRatio: pipScale,
              marginPx: 28,
              ...(pipShape === 'circle'
                ? {
                    shape: 'circle',
                    borderRadiusPx: 999,
                    ...(activeCircleBorder ? { border: activeCircleBorder } : {})
                  }
                : pipShape === 'rect'
                  ? { shape: 'rect', borderRadiusPx: 0 }
                  : { borderRadiusPx: 12 })
            }
          };
        })()
      : null;

    segments.push({
      id,
      index: segments.length + 1,
      label: segLabel,
      segmentationBasis: 'source-availability',
      reason: segReason,
      timelineIn: tIn,
      timelineOut: tOut,
      durationSeconds: dur,
      layout,
      video: videoTrack,
      presenter: presenterTrack,
      audio: audioTrack,
      transitionIn: segTransitionIn,
      warnings: segWarnings
    });
  }

  const totalDurationSeconds = segments.length > 0 ? roundTime(segments[segments.length - 1].timelineOut - segments[0].timelineIn) : 0;

  // Build concise, factual strategy summary
  const strategyParts = [];
  if (screenEntry && presenterPrimaryEntry && presenterMode === 'pip') {
    strategyParts.push(`Screen Primary (${labelEntry(screenEntry)}) with Presenter PiP (${pipPosition}, ${Math.round(pipScale * 100)}%)`);
  } else if (screenEntry) {
    strategyParts.push(`Screen Primary (${labelEntry(screenEntry)})`);
  } else if (presenterPrimaryEntry) {
    strategyParts.push(`Presenter Primary (${labelEntry(presenterPrimaryEntry)})`);
  }
  if (primaryAudioEntry) {
    strategyParts.push(`continuous ${labelEntry(primaryAudioEntry)} audio bed`);
  }
  if (presenterSecondaryEntries.length > 0) {
    if (presenterMode === 'pip' && gapFallback === 'secondary-presenter-pip') {
      strategyParts.push(`secondary presenter (${presenterSecondaryEntries.map(labelEntry).join(', ')}) retained for gaps`);
    } else {
      strategyParts.push(`secondary presenter (${presenterSecondaryEntries.map(labelEntry).join(', ')}) retained in project; not used in this composition`);
    }
  }
  if (secondaryAudioEntries.length > 0) {
    strategyParts.push(`secondary audio (${secondaryAudioEntries.map(labelEntry).join(', ')}) retained as backup`);
  }

  const edl = {
    schemaVersion: EDL_SCHEMA_VERSION,
    planId: randomUUID(),
    projectId: project?.id ?? 'unknown',
    projectName: project?.name ?? 'Untitled project',
    version,
    createdAt: now,
    instruction,
    output: outputSettings,
    totalDurationSeconds,
    timelineStartSeconds: segments.length > 0 ? segments[0].timelineIn : 0,
    timelineAnchorShiftSeconds: roundTime(anchorShift),
    segmentationBasis: 'source-availability',
    synchronization: {
      referenceStreamId: effectiveRef?.stream.id ?? syncState.referenceStreamId ?? null,
      referenceSourceName: effectiveRef?.media.name ?? syncState.referenceSourceName ?? null,
      referenceStreamIndex: effectiveRef?.stream.streamIndex ?? syncState.referenceStreamIndex ?? null,
      referenceMode: effectiveRef?.mode ?? syncState.referenceMode ?? null,
      syncStatus: derivedSync.status,
      syncStatusReason: derivedSync.reason,
      hasManualOffsets: syncStreamSummaries.some(s => s.verificationState === 'manual_unverified'),
      hasInheritedStreams: syncStreamSummaries.some(s => s.verificationState === 'inherited_same_source'),
      hasUnverifiedStreams: syncStreamSummaries.some(
        s =>
          s.verificationState !== 'reference' &&
          s.verificationState !== 'verified_auto' &&
          !(s.verificationState === 'inherited_same_source' && s.inheritedFrom?.anchorVerified)
      ),
      stale: Boolean(syncState.stale),
      lastRunAt: syncState.lastRunAt ?? null,
      streams: syncStreamSummaries
    },
    sources: {
      screen: screenEntry ? serializeRef(screenEntry, syncLookup.get(screenEntry.stream.id)) : null,
      presenterPrimary: presenterPrimaryEntry ? serializeRef(presenterPrimaryEntry, syncLookup.get(presenterPrimaryEntry.stream.id)) : null,
      presenterSecondary: presenterSecondaryEntries.map(e => serializeRef(e, syncLookup.get(e.stream.id))),
      audioPrimary: primaryAudioEntry ? serializeRef(primaryAudioEntry, syncLookup.get(primaryAudioEntry.stream.id)) : null,
      audioSecondary: secondaryAudioEntries.map(e => serializeRef(e, syncLookup.get(e.stream.id)))
    },
    audioPlan: {
      continuous: Boolean(primaryAudioSpan),
      primary: primaryAudioEntry ? serializeRef(primaryAudioEntry, syncLookup.get(primaryAudioEntry.stream.id)) : null,
      backupSources: secondaryAudioEntries.map(e => ({
        ...serializeRef(e, syncLookup.get(e.stream.id)),
        handling: preserveSecondaryAudioBackup ? 'muted-standby' : 'excluded-from-mix',
        gainDb: 0,
        muted: true
      }))
    },
    strategy: {
      summary: strategyParts.length > 0 ? `${strategyParts.join(' · ')}.` : 'No synchronized media sources available for planning.',
      presenterMode,
      pipPosition,
      pipScale,
      ...(pipShape ? { pipShape } : {}),
      ...(activeCircleBorder ? { pipBorder: activeCircleBorder } : {}),
      gapFallback,
      transitionStyle,
      transitionDurationSeconds: transitionDuration,
      provenance: decisionProvenance
    },
    overrides: {
      outputPreset: presetId,
      presenterMode,
      pipPosition,
      pipScale,
      ...(pipShape ? { pipShape } : {}),
      ...(pipBorder ? { pipBorder } : {}),
      gapFallback,
      transitionStyle,
      primaryAudioStreamId: userOverrides.primaryAudioStreamId ?? null,
      screenStreamId: userOverrides.screenStreamId ?? null,
      presenterPrimaryStreamId: userOverrides.presenterPrimaryStreamId ?? null,
      includeSecondaryAudioAsBackup: preserveSecondaryAudioBackup,
      segments: segmentOverrides,
      ...(Array.isArray(userOverrides.graphics) ? { graphics: userOverrides.graphics } : {}),
      ...(Array.isArray(userOverrides.captions) ? { captions: userOverrides.captions } : {}),
      ...(userOverrides.captionStyle ? { captionStyle: normalizeCaptionStyle(userOverrides.captionStyle) } : {})
    },
    ...(Array.isArray(userOverrides.graphics) && userOverrides.graphics.length > 0
      ? { graphics: userOverrides.graphics }
      : {}),
    ...(Array.isArray(userOverrides.captions) && userOverrides.captions.length > 0
      ? { captions: userOverrides.captions }
      : {}),
    segments,
    warnings,
    unresolvedDecisions
  };

  return edl;
}

/**
 * Validates structural and timeline integrity of a generated EDL.
 */
export function validateEdl(edl) {
  const errors = [];
  if (!edl || typeof edl !== 'object') {
    return { valid: false, errors: ['EDL must be an object.'] };
  }
  if (edl.schemaVersion !== EDL_SCHEMA_VERSION) {
    errors.push(`Unsupported EDL schemaVersion "${edl.schemaVersion}". Expected "${EDL_SCHEMA_VERSION}".`);
  }
  if (!edl.planId) errors.push('Missing planId.');
  if (!edl.projectId) errors.push('Missing projectId.');
  if (!edl.output || !edl.output.width || !edl.output.height) {
    errors.push('Output settings must define width and height.');
  }
  if (!Array.isArray(edl.segments)) {
    errors.push('segments must be an array.');
    return { valid: false, errors };
  }

  let prevOut = null;
  for (const seg of edl.segments) {
    if (!seg.id) errors.push('Segment is missing id.');
    if (typeof seg.timelineIn !== 'number' || typeof seg.timelineOut !== 'number') {
      errors.push(`${seg.id}: timelineIn/timelineOut must be numbers.`);
      continue;
    }
    if (seg.timelineIn < 0) errors.push(`${seg.id}: timelineIn cannot be negative (${seg.timelineIn}).`);
    if (seg.timelineOut <= seg.timelineIn) {
      errors.push(`${seg.id}: timelineOut (${seg.timelineOut}) must be greater than timelineIn (${seg.timelineIn}).`);
    }
    if (prevOut !== null && seg.timelineIn < prevOut - 0.002) {
      errors.push(`${seg.id}: overlaps previous segment (${seg.timelineIn} < ${prevOut}).`);
    }
    if (seg.video) {
      if (seg.video.sourceOut <= seg.video.sourceIn || seg.video.sourceIn < 0) {
        errors.push(`${seg.id}: invalid video source range [${seg.video.sourceIn}, ${seg.video.sourceOut}].`);
      }
      if (typeof seg.video.sourceDurationSeconds === 'number' && seg.video.sourceOut > seg.video.sourceDurationSeconds) {
        errors.push(
          `${seg.id}: video sourceOut (${seg.video.sourceOut}s) exceeds actual duration (${seg.video.sourceDurationSeconds}s).`
        );
      }
    }
    if (seg.presenter && seg.presenter.visible) {
      if (seg.presenter.sourceOut <= seg.presenter.sourceIn || seg.presenter.sourceIn < 0) {
        errors.push(`${seg.id}: invalid presenter source range [${seg.presenter.sourceIn}, ${seg.presenter.sourceOut}].`);
      }
      if (typeof seg.presenter.sourceDurationSeconds === 'number' && seg.presenter.sourceOut > seg.presenter.sourceDurationSeconds) {
        errors.push(
          `${seg.id}: presenter sourceOut (${seg.presenter.sourceOut}s) exceeds actual duration (${seg.presenter.sourceDurationSeconds}s).`
        );
      }
    }
    if (seg.audio && !seg.audio.muted) {
      if (seg.audio.sourceOut <= seg.audio.sourceIn || seg.audio.sourceIn < 0) {
        errors.push(`${seg.id}: invalid audio source range [${seg.audio.sourceIn}, ${seg.audio.sourceOut}].`);
      }
      if (typeof seg.audio.sourceDurationSeconds === 'number' && seg.audio.sourceOut > seg.audio.sourceDurationSeconds) {
        errors.push(
          `${seg.id}: audio sourceOut (${seg.audio.sourceOut}s) exceeds actual duration (${seg.audio.sourceDurationSeconds}s).`
        );
      }
    }
    prevOut = seg.timelineOut;
  }

  if (edl.totalDurationSeconds < 0) {
    errors.push('totalDurationSeconds cannot be negative.');
  }

  if (edl.overrides?.pipBorder !== undefined) {
    const borderCheck = validatePipBorder(edl.overrides.pipBorder);
    if (!borderCheck.valid) {
      errors.push(...borderCheck.errors);
    }
  }
  for (const seg of edl.segments ?? []) {
    if (seg.presenter?.placement?.border !== undefined) {
      const segBorderCheck = validatePipBorder(seg.presenter.placement.border);
      if (!segBorderCheck.valid) {
        errors.push(...segBorderCheck.errors.map(e => `${seg.id}: ${e}`));
      }
    }
  }

  if (edl.graphics !== undefined) {
    const gfxValidation = validateGraphics(edl.graphics, edl.totalDurationSeconds);
    if (!gfxValidation.valid) {
      errors.push(...gfxValidation.errors);
    }
  }

  if (edl.captions !== undefined) {
    const capValidation = validateCaptions(edl.captions, edl.totalDurationSeconds);
    if (!capValidation.valid) {
      errors.push(...capValidation.errors);
    }
  }

  return { valid: errors.length === 0, errors };
}

export function computeEdlHash(edl) {
  const payload = {
    schemaVersion: edl.schemaVersion,
    projectId: edl.projectId,
    instruction: edl.instruction,
    output: edl.output,
    totalDurationSeconds: edl.totalDurationSeconds,
    timelineStartSeconds: edl.timelineStartSeconds,
    sources: edl.sources,
    audioPlan: edl.audioPlan,
    strategy: edl.strategy,
    overrides: edl.overrides,
    segments: edl.segments,
    ...(Array.isArray(edl.graphics) && edl.graphics.length > 0 ? { graphics: edl.graphics } : {}),
    ...(Array.isArray(edl.captions) && edl.captions.length > 0 ? { captions: edl.captions } : {})
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

export function computeProjectInputFingerprint(project) {
  const payload = {
    instruction: project?.agentState?.instruction ?? '',
    answers: project?.agentState?.answers ?? {},
    media: (project?.media ?? []).map(m => ({
      id: m.id,
      durationSeconds: m.durationSeconds,
      streams: (m.streams ?? []).map(s => ({
        id: s.id,
        enabled: s.enabled,
        category: s.category,
        priority: s.priority,
        syncReference: s.syncReference,
        sourceLabel: s.sourceLabel,
        durationSeconds: s.durationSeconds
      }))
    })),
    sync: project?.sync
      ? {
          referenceStreamId: project.sync.referenceStreamId,
          status: project.sync.status,
          results: Object.values(project.sync.results ?? {})
            .map(r => ({
              streamId: r.streamId,
              offsetSeconds: r.offsetSeconds,
              status: r.status,
              method: r.method
            }))
            .sort((a, b) => a.streamId.localeCompare(b.streamId))
        }
      : null
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function parseInstructionHints(text) {
  const lower = (text || '').toLowerCase();
  const hints = {};
  if (/\b(9:16|vertical|shorts?|reels?|tiktok)\b/.test(lower)) hints.presetId = 'short-9x16';
  else if (/\b(16:9|youtube|tutorial|widescreen|landscape)\b/.test(lower)) hints.presetId = 'youtube-16x9';
  if (/\b60\s*fps\b/.test(lower)) hints.frameRate = 60;
  else if (/\b30\s*fps\b/.test(lower)) hints.frameRate = 30;

  if (/\b(no pip|hide presenter|screen only|without presenter)\b/.test(lower)) hints.presenterMode = 'screen-only';
  else if (/\b(presenter only|full presenter|camera only|no screen)\b/.test(lower)) hints.presenterMode = 'presenter-only';
  else if (/\b(switch|alternate|cut between)\b/.test(lower)) hints.presenterMode = 'switch';
  else if (/\b(pip|picture[- ]in[- ]picture|overlay)\b/.test(lower)) hints.presenterMode = 'pip';

  if (/\btop[- ]left\b/.test(lower)) hints.pipPosition = 'top-left';
  else if (/\btop[- ]right\b/.test(lower)) hints.pipPosition = 'top-right';
  else if (/\bbottom[- ]left\b/.test(lower)) hints.pipPosition = 'bottom-left';
  else if (/\bbottom[- ]right\b/.test(lower)) hints.pipPosition = 'bottom-right';
  if (/\bcirc(?:ular|le)\b/.test(lower)) hints.pipShape = 'circle';

  if (/\b(hold screen|hide pip)\b/.test(lower)) hints.gapFallback = 'hold-screen-only';
  if (/\b(use secondary audio|nokia audio|backup audio)\b/.test(lower)) hints.preferSecondaryAudio = true;
  return hints;
}

function collectCategoryEnabled(summary, category, getEnabledEntry) {
  const cat = summary.categories[category];
  if (!cat) return [];
  const refs = [...(cat.primary ? [cat.primary] : []), ...(cat.secondaries ?? [])];
  return refs.map(r => getEnabledEntry(r.streamId)).filter(Boolean);
}

function pickOverridden(streamId, candidates, getEnabledEntry, expectedType) {
  if (!streamId) return null;
  const entry = getEnabledEntry(streamId);
  if (!entry || entry.stream.type !== expectedType) return null;
  return candidates.find(c => c.stream.id === streamId) ?? entry;
}

function serializeRef(entry, syncRes) {
  return {
    mediaId: entry.media.id,
    mediaName: entry.media.name,
    streamId: entry.stream.id,
    streamIndex: entry.stream.streamIndex,
    type: entry.stream.type,
    category: entry.stream.category ?? null,
    priority: entry.stream.priority ?? null,
    sourceLabel: entry.stream.sourceLabel ?? null,
    durationSeconds: entry.stream.durationSeconds ?? entry.media.durationSeconds ?? null,
    offsetSeconds: syncRes?.offsetSeconds ?? null,
    syncStatus: syncRes?.status ?? 'missing',
    verificationState: classifySyncVerification(syncRes),
    syncConfidence: syncRes?.confidence ?? 0,
    syncMethod: syncRes?.method ?? 'none'
  };
}

function labelEntry(entry) {
  return entry.stream.sourceLabel || `${entry.media.name} #${entry.stream.streamIndex}`;
}

function deriveEdlSyncStatus(streamSummaries, stale) {
  if (streamSummaries.length === 0) {
    return { status: 'idle', reason: 'No active streams to synchronize.' };
  }
  const unaligned = streamSummaries.filter(s => s.verificationState === 'unaligned').length;
  const needsReview = streamSummaries.filter(s => s.verificationState === 'needs_review').length;
  const manualUnverified = streamSummaries.filter(s => s.verificationState === 'manual_unverified').length;
  const inheritedUnverified = streamSummaries.filter(
    s => s.verificationState === 'inherited_same_source' && !s.inheritedFrom?.anchorVerified
  ).length;
  const inheritedVerified = streamSummaries.filter(
    s => s.verificationState === 'inherited_same_source' && s.inheritedFrom?.anchorVerified
  ).length;

  const reasons = [];
  if (stale) reasons.push('saved synchronization results are stale');
  if (unaligned > 0) reasons.push(`${unaligned} stream(s) unaligned`);
  if (needsReview > 0) reasons.push(`${needsReview} stream(s) flagged Needs Review`);
  if (manualUnverified > 0) reasons.push(`${manualUnverified} stream(s) use manually entered offsets (not independently verified)`);
  if (inheritedUnverified > 0) reasons.push(`${inheritedUnverified} stream(s) inherit from an unverified anchor`);

  if (reasons.length > 0) {
    return { status: 'needs_review', reason: reasons.join('; ') + '.' };
  }
  if (inheritedVerified > 0) {
    return {
      status: 'verified',
      reason: `All active streams aligned (${inheritedVerified} inherited from verified same-source anchors; not independently verified visually).`
    };
  }
  return { status: 'verified', reason: 'All active streams are aligned to the reference using independently verified evidence.' };
}

function buildSegmentLabel(layout, hasPresenterPrimary, presenterRole, idx, total, gapFallback = 'secondary-presenter-pip') {
  if (layout === 'screen-with-pip' && presenterRole === 'primary') {
    return 'Screen Primary — full-frame · Primary Presenter PiP — available';
  }
  if (layout === 'screen-with-pip' && presenterRole === 'secondary-fallback') {
    return 'Screen + Secondary Presenter PiP (fallback)';
  }
  if (layout === 'screen-full' && !hasPresenterPrimary) {
    if (gapFallback !== 'secondary-presenter-pip') {
      return 'Presenter unavailable — Screen Primary remains full-frame';
    }
    if (idx === 0) return 'Opening — Presenter unavailable (Screen only)';
    if (idx === total - 1) return 'Closing — Presenter unavailable (Screen only)';
    return 'Screen only — Presenter unavailable';
  }
  if (layout === 'screen-full') return 'Screen Primary — full-frame';
  if (layout === 'presenter-full') return 'Presenter only — Screen unavailable';
  return 'No synchronized video source';
}

function buildSegmentReason(layout, hasPresenterPrimary, presenterRole, idx, total, gapFallback = 'secondary-presenter-pip') {
  if (layout === 'screen-with-pip' && presenterRole === 'primary') {
    return 'Screen Primary full-frame with Primary Presenter PiP overlay while primary presenter is available (not AI scene detection).';
  }
  if (layout === 'screen-with-pip' && presenterRole === 'secondary-fallback') {
    return 'Derived from gap-fallback rule because Primary Presenter is unavailable during this range (not AI scene detection).';
  }
  if (layout === 'screen-full' && !hasPresenterPrimary) {
    if (gapFallback !== 'secondary-presenter-pip') {
      return 'Composition policy holds Screen Primary full-frame whenever Primary Presenter is unavailable (secondary presenter not used; not an editorial intro/outro).';
    }
    if (idx === 0 || idx === total - 1) {
      return 'Derived from source availability: no presenter stream covers this boundary range (not an editorial intro/outro).';
    }
    return 'Derived from source availability: Screen Primary held without presenter overlay.';
  }
  if (layout === 'screen-full') {
    return 'Screen Primary full-frame composition.';
  }
  if (layout === 'presenter-full') {
    return 'Derived from source availability: Screen Primary unavailable during this range.';
  }
  return 'No synchronized video stream covers this interval.';
}

function computeAspectRatio(w, h) {
  if (!w || !h) return '16:9';
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(w, h);
  return `${Math.round(w / d)}:${Math.round(h / d)}`;
}

function clampSourceIn(val, maxDur) {
  return floorTime(Math.max(0, Math.min(maxDur, val)));
}

function clampSourceOut(val, maxDur, minIn = 0) {
  // Floor upper bound to milliseconds so sourceOut never rounds UP past actual media duration.
  const floored = floorTime(Math.min(maxDur, val));
  return Math.max(minIn, floored);
}

function floorTime(n) {
  return Math.floor((n + 1e-12) * 1000) / 1000;
}

function roundTime(n) {
  return Math.round(n * 1000) / 1000;
}

function formatSigned(sec) {
  if (sec == null || !Number.isFinite(sec)) return 'unaligned';
  const sign = sec > 0 ? '+' : sec < 0 ? '−' : '';
  return `${sign}${Math.abs(sec).toFixed(3)}s`;
}
