import type {
  EdlDocument,
  EngineRecommendation,
  IntelligenceDocument,
  Project,
  ProposedEdlDocument,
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
  currentEdlHash: string | null | undefined
) {
  const hashMismatch = Boolean(currentEdlHash && proposal.baseEdl.edlHash !== currentEdlHash);
  const isApplied = proposal.status === 'applied';
  const isApproved = proposal.status === 'approved';
  const isRejected = proposal.status === 'rejected';
  const isStale = !isApplied && hashMismatch;

  if (isApplied) {
    return { isStale: false, canApprove: false, canReject: false, canApply: false, reason: 'Proposal already applied.' };
  }
  if (isStale) {
    return {
      isStale: true,
      canApprove: false,
      canReject: true,
      canApply: false,
      reason: `Base EDL changed (expected #${proposal.baseEdl.edlHash}, current #${currentEdlHash}). Regenerate proposal.`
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
