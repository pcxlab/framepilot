import type {
  EdlDocument,
  EngineRecommendation,
  FeatureRegistryEntry,
  IntelligenceDocument,
  IntelligenceJobStatus,
  Project,
  ProposedEdlDocument,
  SyncVerificationState,
  TranscriptSegment
} from './types';

export type RecommendationFilters = {
  category: string;
  severity: string;
  status: string;
  findingKind: string;
};

export function fmtTimecode(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '—';
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

export function computeIntelligenceOverview(
  project: Project | null,
  intelligence: IntelligenceDocument | null,
  recommendations: EngineRecommendation[],
  proposals: ProposedEdlDocument[]
) {
  const transcriptCount = intelligence?.transcription?.segments?.length ?? 0;
  const pauseCount = intelligence?.silence?.pauses?.length ?? 0;
  const speechCount = intelligence?.silence?.speechIntervals?.length ?? 0;
  const visualEvents = intelligence?.visualAnalysis?.events ?? [];
  const sceneCount = visualEvents.filter(e => e.type === 'scene_change').length;
  const freezeCount = visualEvents.filter(e => e.type === 'freeze').length;
  const blackCount = visualEvents.filter(e => e.type === 'black_frame').length;

  const approvedProposalCount = proposals.filter(p => p.status === 'approved').length;
  const appliedProposalCount = proposals.filter(p => p.status === 'applied').length;
  const approvedRecIds = new Set(
    proposals.filter(p => p.status === 'approved').flatMap(p => p.approvedRecommendationIds ?? [])
  );
  const appliedRecIds = new Set(
    proposals.filter(p => p.status === 'applied').flatMap(p => p.approvedRecommendationIds ?? [])
  );

  return {
    projectName: project?.name ?? '—',
    overallStatus: intelligence?.status ?? 'unavailable',
    transcriptAvailable: intelligence?.transcription?.status === 'ok',
    audioAvailable: intelligence?.silence?.status === 'ok' || intelligence?.transcription?.status === 'ok',
    visualAvailable: intelligence?.visualAnalysis?.status === 'complete' || intelligence?.visualAnalysis?.status === 'partial',
    audioSourceLabel: intelligence?.audioSource
      ? intelligence.audioSource.sourceLabel || `${intelligence.audioSource.mediaName} #${intelligence.audioSource.streamIndex}`
      : null,
    visualSourceCount: intelligence?.visualAnalysis?.sources?.length ?? 0,
    transcriptCount,
    pauseCount,
    speechCount,
    sceneCount,
    freezeCount,
    blackCount,
    totalRecommendations: recommendations.length,
    awaitingReviewCount: recommendations.filter(r => r.status === 'pending').length,
    approvedRecommendationCount: approvedRecIds.size,
    appliedRecommendationCount: appliedRecIds.size,
    approvedProposalCount,
    appliedProposalCount
  };
}

export function filterTranscriptSegments(
  segments: TranscriptSegment[],
  query: string
): TranscriptSegment[] {
  const q = query.trim().toLowerCase();
  if (!q) return segments;
  return segments.filter(seg => seg.text.toLowerCase().includes(q));
}

export function filterRecommendations(
  recommendations: EngineRecommendation[],
  filters: RecommendationFilters
): EngineRecommendation[] {
  return recommendations.filter(rec => {
    if (filters.category !== 'all' && rec.category !== filters.category) return false;
    if (filters.severity !== 'all' && rec.severity !== filters.severity) return false;
    if (filters.status !== 'all' && rec.status !== filters.status) return false;
    if (filters.findingKind !== 'all' && rec.findingKind !== filters.findingKind) return false;
    return true;
  });
}

export function getProposalSafetyState(
  proposal: ProposedEdlDocument,
  currentEdlHash: string | null | undefined,
  currentEdlVersion?: number | null
) {
  const isApplied = proposal.status === 'applied';
  const isApproved = proposal.status === 'approved';
  const isRejected = proposal.status === 'rejected';
  const baseVersion = proposal.baseEdl?.version;
  const hasValidBaseVersion = typeof baseVersion === 'number' && Number.isInteger(baseVersion) && baseVersion >= 0;
  const hasValidCurrentVersion =
    typeof currentEdlVersion === 'number' && Number.isInteger(currentEdlVersion) && currentEdlVersion >= 0;
  const hashMismatch = Boolean(currentEdlHash && proposal.baseEdl.edlHash !== currentEdlHash);
  const versionMismatch = Boolean(
    currentEdlVersion !== undefined &&
      currentEdlVersion !== null &&
      hasValidBaseVersion &&
      (!hasValidCurrentVersion || baseVersion !== currentEdlVersion)
  );
  const legacyMissingVersion = !isApplied && !hasValidBaseVersion;

  if (isApplied) {
    return { isStale: false, canApprove: false, canReject: false, canApply: false, reason: 'Proposal already applied.' };
  }
  if (legacyMissingVersion) {
    return {
      isStale: true,
      canApprove: false,
      canReject: true,
      canApply: false,
      reason: 'Legacy proposal is missing base EDL version metadata and cannot be approved or applied. Regenerate proposal against the current EDL.'
    };
  }
  if (hashMismatch) {
    return {
      isStale: true,
      canApprove: false,
      canReject: true,
      canApply: false,
      reason: `Base EDL hash changed (expected #${proposal.baseEdl.edlHash}, current #${currentEdlHash}). Regenerate proposal.`
    };
  }
  if (versionMismatch) {
    return {
      isStale: true,
      canApprove: false,
      canReject: true,
      canApply: false,
      reason: `Base EDL version changed (expected v${baseVersion}, current v${hasValidCurrentVersion ? currentEdlVersion : 'unknown'}) even though content hash #${proposal.baseEdl.edlHash} matches. Regenerate proposal.`
    };
  }
  if (isRejected) {
    return { isStale: false, canApprove: false, canReject: false, canApply: false, reason: 'Proposal was rejected.' };
  }
  if (isApproved) {
    return { isStale: false, canApprove: false, canReject: true, canApply: true, reason: null };
  }
  return {
    isStale: false,
    canApprove: true,
    canReject: true,
    canApply: false,
    reason: 'Explicit approval required before applying.'
  };
}

export function buildAppliedHistoryRows(edl: EdlDocument | null | undefined) {
  if (!edl?.history) return [];
  return edl.history
    .filter(h => (h as { changeType?: string }).changeType === 'proposal-applied' || Boolean((h as { proposalId?: string }).proposalId))
    .map(h => {
      const idx = edl.history.indexOf(h);
      const prev = idx >= 0 && idx + 1 < edl.history.length ? edl.history[idx + 1] : null;
      return {
        version: h.version,
        edlHash: h.edlHash,
        previousVersion: prev?.version ?? null,
        proposalId: (h as { proposalId?: string }).proposalId ?? null,
        approvalStatus: h.approvalStatus,
        createdAt: h.createdAt
      };
    });
}

export function formatExecutionModeLabel(rec: Pick<EngineRecommendation, 'actionSupported' | 'executionMode'>): {
  label: string;
  tone: 'supported' | 'review' | 'unsupported';
} {
  if (rec.actionSupported === false || rec.executionMode === 'unsupported') {
    return { label: 'Unsupported action', tone: 'unsupported' };
  }
  if (rec.executionMode === 'edl_graphic_patch') {
    return { label: 'Direct EDL graphic patch', tone: 'supported' };
  }
  return { label: 'Manual review only', tone: 'review' };
}

export function summarizeRecommendationSafety(rec: EngineRecommendation): string[] {
  const tags: string[] = [];
  if (rec.deliberatePause?.likelyDeliberate) tags.push('Possible deliberate pause');
  if ((rec.contextDependencies?.length ?? 0) > 0) tags.push(`${rec.contextDependencies!.length} context dep(s)`);
  if (rec.safeTrimWindow) {
    tags.push(
      rec.safeTrimWindow.safe
        ? `Safe trim: ${fmtTimecode(rec.safeTrimWindow.trimStartSeconds)}→${fmtTimecode(rec.safeTrimWindow.trimEndSeconds)}`
        : 'Cut unsafe (speech/padding)'
    );
  }
  if (rec.noisyVisualBurst) tags.push('Noisy visual burst');
  if (rec.timeMapping?.status === 'outside_edl_trim') tags.push('Outside EDL trim');
  if (rec.timeMapping?.status === 'source_only_unmapped') tags.push('Unmapped source time');
  if ((rec.conflictsWith?.length ?? 0) > 0) tags.push(`${rec.conflictsWith!.length} conflict(s)`);
  return tags;
}

export type IntelDisplayTone = 'neutral' | 'active' | 'ok' | 'warn' | 'error' | 'muted';

export type IntelJobDisplay = {
  state: 'idle' | 'preparing' | 'running' | 'cancelling' | 'completed' | 'partial' | 'failed' | 'cancelled';
  label: string;
  progressMode: 'determinate' | 'indeterminate' | 'none';
  percent: number | null;
  progressText: string;
  tone: IntelDisplayTone;
  sourceName: string | null;
  warningSummary: string | null;
  error: string | null;
  needsReview: boolean;
  canCancel: boolean;
  canRetry: boolean;
};

export type IntelComponentOutcome =
  | 'complete'
  | 'partial'
  | 'failed'
  | 'skipped'
  | 'pending'
  | 'no_audio'
  | 'no_video'
  | 'not_run'
  | 'stale'
  | 'disabled'
  | 'unavailable';

export type IntelComponentStatusDisplay = {
  featureId: string;
  effectiveStatus: IntelComponentOutcome;
  resultStatus: Exclude<IntelComponentOutcome, 'disabled' | 'unavailable'>;
  label: string;
  tone: IntelDisplayTone;
  enabled: boolean;
  available: boolean;
  hasHistoricalResults: boolean;
  stale: boolean;
  staleReason: string | null;
  error: string | null;
  note: string | null;
};

export type SyncProvenanceDisplay = {
  state: SyncVerificationState | 'unknown';
  label: string;
  detail: string;
  tone: 'ok' | 'info' | 'warn' | 'muted';
  verified: boolean;
};

export type IntelSourceRow = {
  id: string;
  kind: 'audio' | 'visual';
  mediaId: string;
  mediaName: string;
  displayLabel: string;
  streamId: string;
  streamIndex: number;
  selectionReason: string | null;
  provenance: SyncProvenanceDisplay;
  offsetSeconds: number | null;
  status: string;
  stale: boolean;
  staleReason: string | null;
  error: string | null;
};

function isValidPercent(val: number | null | undefined): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100;
}

/**
 * Returns a truthful, UI-ready representation of an intelligence job without
 * fabricating percentages or reporting 100% on failed/cancelled runs.
 */
export function formatIntelJobStatus(job: IntelligenceJobStatus | null | undefined): IntelJobDisplay {
  if (!job) {
    return {
      state: 'idle',
      label: 'Idle',
      progressMode: 'none',
      percent: null,
      progressText: '',
      tone: 'neutral',
      sourceName: null,
      warningSummary: null,
      error: null,
      needsReview: false,
      canCancel: false,
      canRetry: false
    };
  }

  const kindLabel = job.kind === 'visual' ? 'Visual analysis' : 'Audio analysis';
  const sourceName = job.sourceName ?? null;
  const warningSummary = job.warningSummary ?? null;
  const error = job.error ?? null;
  const hasDeterminate = job.progressMode === 'determinate' && isValidPercent(job.percent);
  const roundedPercent = hasDeterminate ? Math.round(job.percent!) : null;

  if (job.status === 'running') {
    if (job.phase === 'cancelling') {
      return {
        state: 'cancelling',
        label: `Cancelling ${kindLabel.toLowerCase()}…`,
        progressMode: 'indeterminate',
        percent: null,
        progressText: 'In progress…',
        tone: 'warn',
        sourceName,
        warningSummary: null,
        error: null,
        needsReview: false,
        canCancel: false,
        canRetry: false
      };
    }
    if (job.phase === 'preparing') {
      return {
        state: 'preparing',
        label: `Preparing ${kindLabel.toLowerCase()}…`,
        progressMode: 'indeterminate',
        percent: null,
        progressText: 'In progress…',
        tone: 'active',
        sourceName,
        warningSummary: null,
        error: null,
        needsReview: false,
        canCancel: true,
        canRetry: false
      };
    }
    return {
      state: 'running',
      label: `${kindLabel} (${job.phase})`,
      progressMode: hasDeterminate ? 'determinate' : 'indeterminate',
      percent: roundedPercent,
      progressText: roundedPercent !== null ? `${roundedPercent}%` : 'In progress…',
      tone: 'active',
      sourceName,
      warningSummary: null,
      error: null,
      needsReview: false,
      canCancel: true,
      canRetry: false
    };
  }

  if (job.status === 'completed') {
    if (job.intelligenceStatus === 'partial') {
      return {
        state: 'partial',
        label: `${kindLabel} completed with warnings — review needed`,
        progressMode: hasDeterminate ? 'determinate' : 'none',
        percent: roundedPercent,
        progressText: roundedPercent !== null ? `${roundedPercent}%` : '',
        tone: 'warn',
        sourceName,
        warningSummary: warningSummary || 'One or more components failed; review warnings.',
        error,
        needsReview: true,
        canCancel: false,
        canRetry: true
      };
    }
    if (job.intelligenceStatus === 'skipped') {
      return {
        state: 'completed',
        label: `${kindLabel} skipped`,
        progressMode: 'none',
        percent: null,
        progressText: '',
        tone: 'muted',
        sourceName,
        warningSummary,
        error: null,
        needsReview: false,
        canCancel: false,
        canRetry: false
      };
    }
    return {
      state: 'completed',
      label: `${kindLabel} completed`,
      progressMode: hasDeterminate ? 'determinate' : 'none',
      percent: roundedPercent,
      progressText: roundedPercent !== null ? `${roundedPercent}%` : '',
      tone: 'ok',
      sourceName,
      warningSummary,
      error: null,
      needsReview: false,
      canCancel: false,
      canRetry: false
    };
  }

  // Failed or cancelled runs NEVER display 100%.
  const safeIncompletePercent = roundedPercent !== null && roundedPercent < 100 ? roundedPercent : null;
  if (job.status === 'failed') {
    return {
      state: 'failed',
      label: `${kindLabel} failed`,
      progressMode: safeIncompletePercent !== null ? 'determinate' : 'none',
      percent: safeIncompletePercent,
      progressText: safeIncompletePercent !== null ? `Stopped at ${safeIncompletePercent}%` : '',
      tone: 'error',
      sourceName,
      warningSummary,
      error: error || `${kindLabel} failed.`,
      needsReview: true,
      canCancel: false,
      canRetry: true
    };
  }

  return {
    state: 'cancelled',
    label: `${kindLabel} cancelled`,
    progressMode: safeIncompletePercent !== null ? 'determinate' : 'none',
    percent: safeIncompletePercent,
    progressText: safeIncompletePercent !== null ? `Stopped at ${safeIncompletePercent}%` : '',
    tone: 'muted',
    sourceName,
    warningSummary: null,
    error: null,
    needsReview: false,
    canCancel: false,
    canRetry: true
  };
}

type FeatureStatusInput = Pick<FeatureRegistryEntry, 'id' | 'enabled' | 'available' | 'ready'> & {
  reason?: string | null;
};

/**
 * Separates current feature enablement/availability from historical run outcome,
 * ensuring stale, partial, failed, skipped, disabled, or unavailable results never
 * appear as cleanly complete.
 */
export function formatIntelComponentStatus(
  doc: IntelligenceDocument | null | undefined,
  feature: FeatureStatusInput | null | undefined
): IntelComponentStatusDisplay {
  const featureId = feature?.id ?? 'unknown';
  const enabled = feature ? Boolean(feature.enabled) : true;
  const available = feature ? Boolean(feature.available) : true;

  let rawStatus: string | null = null;
  let error: string | null = null;
  let stale = false;
  let staleReason: string | null = null;
  let hasHistoricalResults = false;

  if (featureId === 'silence-detection') {
    const comp = doc?.silence ?? null;
    rawStatus = comp?.status ?? (doc?.status === 'no_audio' ? 'no_audio' : null);
    error = comp?.error ?? null;
    stale = Boolean(doc?.stale);
    staleReason = doc?.staleReason ?? null;
    hasHistoricalResults = comp?.status === 'ok';
  } else if (featureId === 'whisper-transcription') {
    const comp = doc?.transcription ?? null;
    rawStatus = comp?.status ?? (doc?.status === 'no_audio' ? 'no_audio' : null);
    error = comp?.error ?? null;
    stale = Boolean(doc?.stale);
    staleReason = doc?.staleReason ?? null;
    hasHistoricalResults = comp?.status === 'ok';
  } else if (featureId === 'visual-analysis') {
    const comp = doc?.visualAnalysis ?? null;
    rawStatus = comp?.status ?? null;
    error = comp?.error ?? null;
    stale = Boolean(comp?.stale);
    staleReason = comp?.staleReason ?? null;
    hasHistoricalResults = comp?.status === 'complete' || comp?.status === 'partial';
  }

  let resultStatus: Exclude<IntelComponentOutcome, 'disabled' | 'unavailable'> = 'not_run';
  if (rawStatus === 'failed') resultStatus = 'failed';
  else if (rawStatus === 'partial') resultStatus = 'partial';
  else if (rawStatus === 'skipped') resultStatus = 'skipped';
  else if (rawStatus === 'pending') resultStatus = 'pending';
  else if (rawStatus === 'no_audio') resultStatus = 'no_audio';
  else if (rawStatus === 'no_video') resultStatus = 'no_video';
  else if (rawStatus === 'ok' || rawStatus === 'complete') resultStatus = stale ? 'stale' : 'complete';

  if (!enabled) {
    return {
      featureId,
      effectiveStatus: 'disabled',
      resultStatus,
      label: hasHistoricalResults ? 'Disabled (results preserved)' : 'Disabled',
      tone: 'muted',
      enabled,
      available,
      hasHistoricalResults,
      stale,
      staleReason,
      error,
      note: hasHistoricalResults
        ? stale && staleReason
          ? `Previously generated results are preserved (read-only) and may be stale: ${staleReason}`
          : 'Previously generated results are preserved (read-only).'
        : 'New runs are disabled for this project.'
    };
  }

  if (!available) {
    return {
      featureId,
      effectiveStatus: 'unavailable',
      resultStatus,
      label: hasHistoricalResults ? 'Unavailable (results preserved)' : 'Unavailable',
      tone: 'warn',
      enabled,
      available,
      hasHistoricalResults,
      stale,
      staleReason,
      error,
      note: feature?.reason || 'Required dependency is unavailable.'
    };
  }

  const map: Record<Exclude<IntelComponentOutcome, 'disabled' | 'unavailable'>, { label: string; tone: IntelDisplayTone; note: string | null }> = {
    complete: { label: 'Complete', tone: 'ok', note: null },
    partial: { label: 'Partial — review warnings', tone: 'warn', note: error || 'One or more sources failed.' },
    failed: { label: 'Failed', tone: 'error', note: error || 'Analysis failed.' },
    stale: { label: 'Stale — rerun recommended', tone: 'warn', note: staleReason || 'Source metadata changed since last run.' },
    skipped: { label: 'Skipped', tone: 'muted', note: null },
    pending: { label: 'Pending', tone: 'active', note: null },
    no_audio: { label: 'No audio stream', tone: 'muted', note: 'No enabled audio stream found in this project.' },
    no_video: { label: 'No video stream', tone: 'muted', note: 'No enabled video stream found in this project.' },
    not_run: { label: 'Not run', tone: 'neutral', note: null }
  };

  const entry = map[resultStatus];
  return {
    featureId,
    effectiveStatus: resultStatus,
    resultStatus,
    label: entry.label,
    tone: entry.tone,
    enabled,
    available,
    hasHistoricalResults,
    stale,
    staleReason,
    error,
    note: entry.note
  };
}

/**
 * Canonical user-facing sync provenance wording aligned with `syncPresentation.ts`.
 * Never claims inherited video was independently visually verified or manual offsets are verified.
 */
export function formatSyncProvenanceLabel(
  verificationState: SyncVerificationState | string | null | undefined
): SyncProvenanceDisplay {
  switch (verificationState) {
    case 'reference':
      return {
        state: 'reference',
        label: 'Reference',
        detail: 'Selected as timeline zero reference stream.',
        tone: 'ok',
        verified: true
      };
    case 'verified_auto':
      return {
        state: 'verified_auto',
        label: 'Waveform verified',
        detail: 'Independently verified by local audio waveform cross-correlation.',
        tone: 'ok',
        verified: true
      };
    case 'inherited_same_source':
      return {
        state: 'inherited_same_source',
        label: 'Inherited — verified audio',
        detail: 'Inherits verified audio alignment from the same source file; not independently visually verified.',
        tone: 'info',
        verified: false
      };
    case 'manual_unverified':
      return {
        state: 'manual_unverified',
        label: 'Manual — unverified',
        detail: 'Manually entered offset — not independently verified.',
        tone: 'warn',
        verified: false
      };
    case 'needs_review':
      return {
        state: 'needs_review',
        label: 'Needs review',
        detail: 'Insufficient or ambiguous alignment evidence — review required.',
        tone: 'warn',
        verified: false
      };
    case 'unaligned':
      return {
        state: 'unaligned',
        label: 'Unaligned',
        detail: 'No established timeline alignment.',
        tone: 'muted',
        verified: false
      };
    default:
      return {
        state: 'unknown',
        label: 'Unknown provenance',
        detail: 'Synchronization verification state is unavailable.',
        tone: 'muted',
        verified: false
      };
  }
}

/**
 * Produces compact source summary rows strictly from grounded fields in an intelligence document.
 * Never fabricates rows or infers verification from filenames.
 */
export function buildIntelSourceRows(intelligence: IntelligenceDocument | null | undefined): IntelSourceRow[] {
  if (!intelligence || typeof intelligence !== 'object') return [];
  const rows: IntelSourceRow[] = [];

  const audioSrc = intelligence.audioSource;
  if (audioSrc && typeof audioSrc.mediaId === 'string' && typeof audioSrc.streamId === 'string') {
    const audioErrors = [
      intelligence.silence?.error ? `silence: ${intelligence.silence.error}` : null,
      intelligence.transcription?.error ? `transcription: ${intelligence.transcription.error}` : null
    ].filter(Boolean);
    const offset = intelligence.syncMapping?.offsetSeconds;
    rows.push({
      id: `audio:${audioSrc.streamId}`,
      kind: 'audio',
      mediaId: audioSrc.mediaId,
      mediaName: audioSrc.mediaName || audioSrc.mediaId,
      displayLabel: audioSrc.sourceLabel || `${audioSrc.mediaName || audioSrc.mediaId} #${audioSrc.streamIndex}`,
      streamId: audioSrc.streamId,
      streamIndex: audioSrc.streamIndex,
      selectionReason: audioSrc.selectionReason ?? null,
      provenance: formatSyncProvenanceLabel(intelligence.syncMapping?.verificationState),
      offsetSeconds: typeof offset === 'number' && Number.isFinite(offset) ? offset : null,
      status: intelligence.status ?? 'unknown',
      stale: Boolean(intelligence.stale),
      staleReason: intelligence.staleReason ?? null,
      error: audioErrors.length > 0 ? audioErrors.join(' | ') : null
    });
  }

  const va = intelligence.visualAnalysis;
  if (va && Array.isArray(va.sources)) {
    for (const src of va.sources) {
      if (!src || typeof src.mediaId !== 'string' || typeof src.streamId !== 'string') continue;
      const offset = src.syncMapping?.offsetSeconds;
      rows.push({
        id: `visual:${src.streamId}`,
        kind: 'visual',
        mediaId: src.mediaId,
        mediaName: src.mediaName || src.mediaId,
        displayLabel: src.sourceLabel || `${src.mediaName || src.mediaId} #${src.streamIndex}`,
        streamId: src.streamId,
        streamIndex: src.streamIndex,
        selectionReason: src.selectionReason ?? null,
        provenance: formatSyncProvenanceLabel(src.syncMapping?.verificationState),
        offsetSeconds: typeof offset === 'number' && Number.isFinite(offset) ? offset : null,
        status: va.status ?? 'unknown',
        stale: Boolean(va.stale),
        staleReason: va.staleReason ?? null,
        error: va.error ?? null
      });
    }
  }

  return rows;
}

export type IntelTabKey = 'overview' | 'transcript' | 'visual' | 'audio' | 'semantic' | 'recommendations' | 'proposals';

export type EditingIntelligenceFocusTarget = {
  tab?: IntelTabKey;
  proposalId?: string;
  recId?: string;
};

export type EdlRangeFocusTarget = {
  startSeconds: number;
  endSeconds: number;
  label: string;
  source: 'recommendation' | 'proposal';
  refId: string;
};

/**
 * Returns EDL segments overlapping `[startSeconds, endSeconds]` using the existing
 * EDL segment timeline without creating a competing timeline model.
 */
export function findMatchingEdlSegments(
  edl: EdlDocument | null | undefined,
  startSeconds: number | null | undefined,
  endSeconds?: number | null
) {
  if (!edl?.segments?.length || typeof startSeconds !== 'number' || !Number.isFinite(startSeconds)) {
    return [];
  }
  const s = Math.max(0, startSeconds);
  const e =
    typeof endSeconds === 'number' && Number.isFinite(endSeconds) && endSeconds >= s
      ? endSeconds
      : s;
  return edl.segments.filter(seg => {
    if (s === e) return s >= seg.timelineIn && s <= seg.timelineOut;
    return seg.timelineOut > s && seg.timelineIn < e;
  });
}

/**
 * Finds proposals that reference a given recommendation ID, newest first.
 */
export function findProposalsForRecommendation(
  proposals: ProposedEdlDocument[],
  recId: string
): ProposedEdlDocument[] {
  if (!recId || !Array.isArray(proposals)) return [];
  return proposals
    .filter(
      p =>
        (Array.isArray(p.approvedRecommendationIds) && p.approvedRecommendationIds.includes(recId)) ||
        (Array.isArray(p.operations) && p.operations.some(op => op.recommendationId === recId))
    )
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

/**
 * Clear, consistent proposal lifecycle label including staleness (version or hash mismatch).
 */
export function formatProposalStatusBadge(
  proposal: ProposedEdlDocument,
  safety: ReturnType<typeof getProposalSafetyState>
): { label: string; tagClass: string; isStale: boolean } {
  if (proposal.status === 'applied') {
    return { label: 'APPLIED', tagClass: 'tag-complete', isStale: false };
  }
  if (safety.isStale) {
    const prior =
      proposal.status === 'approved'
        ? 'WAS APPROVED'
        : proposal.status === 'rejected'
          ? 'WAS REJECTED'
          : 'WAS PENDING';
    return { label: `STALE · ${prior}`, tagClass: 'tag-rejected', isStale: true };
  }
  if (proposal.status === 'approved') {
    return { label: 'APPROVED', tagClass: 'tag-complete', isStale: false };
  }
  if (proposal.status === 'rejected') {
    return { label: 'REJECTED', tagClass: 'tag-rejected', isStale: false };
  }
  return { label: 'PENDING REVIEW', tagClass: 'tag-needs_input', isStale: false };
}

export type EditingIntelligenceSummary = {
  analysisStatus: 'not_run' | 'complete' | 'partial' | 'failed' | 'stale' | 'no_audio';
  analysisLabel: string;
  analysisTone: IntelDisplayTone;
  languageWarning: string | null;
  recEnabled: boolean;
  recTotal: number;
  recPending: number;
  recReviewed: number;
  recDismissed: number;
  proposalTotal: number;
  proposalPending: number;
  proposalApproved: number;
  proposalStale: number;
  proposalRejected: number;
  proposalApplied: number;
};

/**
 * Compact, grounded summary of intelligence, recommendations, and proposals
 * for display inside the EDL editing view without duplicating backend logic.
 */
export function buildEditingIntelligenceSummary(input: {
  intelligence: IntelligenceDocument | null;
  recommendations: EngineRecommendation[];
  proposals: ProposedEdlDocument[];
  currentEdlHash: string | null | undefined;
  currentEdlVersion: number | null | undefined;
  recEnabled: boolean;
}): EditingIntelligenceSummary {
  const { intelligence, recommendations, proposals, currentEdlHash, currentEdlVersion, recEnabled } = input;
  const va = intelligence?.visualAnalysis ?? null;
  const hasAny = Boolean(intelligence);
  const isStale = Boolean(intelligence?.stale || va?.stale);
  const isFailed =
    intelligence?.status === 'failed' ||
    (intelligence?.silence?.status === 'failed' && intelligence?.transcription?.status === 'failed');
  const isPartial =
    intelligence?.status === 'partial' ||
    va?.status === 'partial' ||
    intelligence?.silence?.status === 'failed' ||
    intelligence?.transcription?.status === 'failed' ||
    va?.status === 'failed';

  let analysisStatus: EditingIntelligenceSummary['analysisStatus'] = 'not_run';
  let analysisLabel = 'Not run';
  let analysisTone: IntelDisplayTone = 'neutral';

  if (hasAny) {
    if (isStale) {
      analysisStatus = 'stale';
      analysisLabel = 'Stale';
      analysisTone = 'warn';
    } else if (intelligence?.status === 'no_audio' && !va) {
      analysisStatus = 'no_audio';
      analysisLabel = 'No audio';
      analysisTone = 'muted';
    } else if (isFailed) {
      analysisStatus = 'failed';
      analysisLabel = 'Failed';
      analysisTone = 'error';
    } else if (isPartial) {
      analysisStatus = 'partial';
      analysisLabel = 'Partial';
      analysisTone = 'warn';
    } else {
      analysisStatus = 'complete';
      analysisLabel = 'Complete';
      analysisTone = 'ok';
    }
  }

  let recPending = 0;
  let recReviewed = 0;
  let recDismissed = 0;
  for (const r of recommendations) {
    if (r.status === 'reviewed') recReviewed++;
    else if (r.status === 'dismissed') recDismissed++;
    else recPending++;
  }

  let proposalPending = 0;
  let proposalApproved = 0;
  let proposalStale = 0;
  let proposalRejected = 0;
  let proposalApplied = 0;
  for (const p of proposals) {
    const safety = getProposalSafetyState(p, currentEdlHash, currentEdlVersion);
    if (p.status === 'applied') proposalApplied++;
    else if (safety.isStale) proposalStale++;
    else if (p.status === 'approved') proposalApproved++;
    else if (p.status === 'rejected') proposalRejected++;
    else proposalPending++;
  }

  return {
    analysisStatus,
    analysisLabel,
    analysisTone,
    languageWarning: intelligence?.transcription?.languageCompatibility?.warning ?? null,
    recEnabled,
    recTotal: recommendations.length,
    recPending,
    recReviewed,
    recDismissed,
    proposalTotal: proposals.length,
    proposalPending,
    proposalApproved,
    proposalStale,
    proposalRejected,
    proposalApplied
  };
}
