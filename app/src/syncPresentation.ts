import type {
  SyncDriftResult,
  SyncInheritanceProvenance,
  SyncMethod,
  SyncStreamResult,
  SyncVerificationState
} from './types';

export type SyncDisplayTone =
  | 'reference'
  | 'verified'
  | 'inherited'
  | 'manual'
  | 'needs_review'
  | 'unaligned'
  | 'pending';

export type SyncStreamDisplay = {
  verificationState: SyncVerificationState | 'pending';
  tone: SyncDisplayTone;
  badgeLabel: string;
  confidenceText: string;
  methodText: string;
  provenanceNotes: string[];
  evidenceNotes: string[];
  driftSummary: string | null;
  showCheckIcon: boolean;
};

export type SyncSummaryCounts = {
  aligned: number;
  needsReview: number;
  unaligned: number;
  manual: number;
  inherited: number;
};

const METHOD_LABELS: Record<SyncMethod, string> = {
  reference: 'Reference',
  'audio-waveform': 'Waveform FFT',
  'same-source': 'Same file (inherited)',
  timecode: 'Timecode',
  'metadata-timestamp': 'Creation time',
  manual: 'Manual entry',
  none: 'No match'
};

/**
 * Resolves the effective verification state strictly from backend-provided
 * `verificationState` (falling back identically to backend rules only if absent).
 */
export function resolveVerificationState(result: SyncStreamResult | null | undefined): SyncVerificationState | 'pending' {
  if (!result) return 'pending';
  if (result.verificationState) return result.verificationState;
  if (result.status === 'reference') return 'reference';
  if (result.status === 'not_synchronized') return 'unaligned';
  if (result.status === 'needs_review') return 'needs_review';
  if (result.manual || result.method === 'manual') return 'manual_unverified';
  if (result.method === 'same-source') return 'inherited_same_source';
  if (result.status === 'synchronized') return 'verified_auto';
  return 'unaligned';
}

export function resolveInheritance(
  result: SyncStreamResult | null | undefined,
  allResults: Record<string, SyncStreamResult>
): SyncInheritanceProvenance | null {
  if (!result) return null;
  if (result.inheritedFrom) return result.inheritedFrom;
  if (result.method !== 'same-source') return null;
  const ev = result.evidence ?? {};
  const anchorStreamId =
    typeof ev.anchorStreamId === 'string' ? ev.anchorStreamId : result.referenceStreamId ?? null;
  const anchor = anchorStreamId ? allResults[anchorStreamId] ?? null : null;
  const anchorMethod =
    typeof ev.anchorMethod === 'string' ? ev.anchorMethod : anchor?.method ?? null;
  const startTimeDeltaSeconds =
    typeof ev.startTimeDeltaSeconds === 'number' && Number.isFinite(ev.startTimeDeltaSeconds)
      ? ev.startTimeDeltaSeconds
      : null;
  const anchorVerified =
    typeof ev.anchorVerified === 'boolean'
      ? ev.anchorVerified
      : Boolean(
          anchor &&
            (anchor.status === 'reference' ||
              (anchor.status === 'synchronized' &&
                !anchor.manual &&
                anchor.method !== 'manual' &&
                anchor.method !== 'none'))
        );
  return {
    anchorStreamId,
    anchorMethod,
    startTimeDeltaSeconds,
    anchorVerified
  };
}

export function formatSyncStreamDisplay(
  result: SyncStreamResult | null | undefined,
  streamType: string,
  allResults: Record<string, SyncStreamResult>,
  streamLabelsById: Record<string, string> = {}
): SyncStreamDisplay {
  const state = resolveVerificationState(result);
  if (!result || state === 'pending') {
    return {
      verificationState: 'pending',
      tone: 'pending',
      badgeLabel: 'NOT RUN',
      confidenceText: '—',
      methodText: '—',
      provenanceNotes: [],
      evidenceNotes: [],
      driftSummary: null,
      showCheckIcon: false
    };
  }

  const inheritance = resolveInheritance(result, allResults);
  const provenanceNotes: string[] = [];
  const evidenceNotes: string[] = [];
  const ev = result.evidence ?? {};
  const drift: SyncDriftResult | null =
    result.drift ?? (ev.drift && typeof ev.drift === 'object' ? (ev.drift as SyncDriftResult) : null);

  // Use backend `verifiedConfidence` exclusively; never show 100% for manual/unverified offsets.
  const verifiedConf =
    result.verifiedConfidence !== undefined
      ? result.verifiedConfidence
      : state === 'manual_unverified' || state === 'unaligned'
        ? null
        : state === 'inherited_same_source' && inheritance && !inheritance.anchorVerified
          ? null
          : result.confidence;

  const confidenceText =
    verifiedConf != null && result.method !== 'none'
      ? `${Math.round(verifiedConf * 100)}%`
      : '—';

  if (result.method === 'audio-waveform') {
    const parts: string[] = [];
    if (typeof ev.coarseOffsetSeconds === 'number') {
      const rPart = typeof ev.coarseCorrelation === 'number' ? `, r=${ev.coarseCorrelation}` : '';
      const zPart = typeof ev.coarseZScore === 'number' ? `, z=${ev.coarseZScore}` : '';
      parts.push(`Coarse ${formatSignedSeconds(ev.coarseOffsetSeconds)}${rPart}${zPart}`);
    }
    if (typeof ev.fineOffsetSeconds === 'number') {
      const rPart = typeof ev.fineCorrelation === 'number' ? `, r=${ev.fineCorrelation}` : '';
      const zPart = typeof ev.fineZScore === 'number' ? `, z=${ev.fineZScore}` : '';
      const polPart = ev.polarityInverted ? ', inverted polarity' : '';
      parts.push(`Fine ${formatSignedSeconds(ev.fineOffsetSeconds)}${rPart}${zPart}${polPart}`);
    }
    if (parts.length > 0) evidenceNotes.push(parts.join(' · '));
  }

  let tone: SyncDisplayTone = 'unaligned';
  let badgeLabel = 'NOT SYNCED';
  let methodText = METHOD_LABELS[result.method] ?? result.method;
  let showCheckIcon = false;

  if (state === 'reference') {
    tone = 'reference';
    badgeLabel = 'REFERENCE';
    showCheckIcon = true;
    if (typeof ev.selectionMode === 'string') {
      provenanceNotes.push(`Selected as timeline zero reference (${ev.selectionMode}).`);
    }
  } else if (state === 'verified_auto') {
    tone = 'verified';
    badgeLabel = result.method === 'audio-waveform' ? 'WAVEFORM VERIFIED' : 'VERIFIED AUTO';
    showCheckIcon = true;
    if (result.method === 'audio-waveform') {
      provenanceNotes.push('Independently verified by local audio waveform cross-correlation.');
    }
  } else if (state === 'inherited_same_source') {
    const anchorRes = inheritance?.anchorStreamId ? allResults[inheritance.anchorStreamId] ?? null : null;
    const anchorLabel =
      (inheritance?.anchorStreamId && streamLabelsById[inheritance.anchorStreamId]) ||
      (anchorRes ? `${anchorRes.mediaName} #${anchorRes.streamIndex}` : inheritance?.anchorStreamId ?? 'companion stream');
    const anchorIsAudio = anchorRes?.type === 'audio' || inheritance?.anchorMethod === 'audio-waveform';
    const deltaStr =
      inheritance?.startTimeDeltaSeconds != null
        ? `start-time delta ${formatSignedSeconds(inheritance.startTimeDeltaSeconds)}`
        : 'same source container';

    if (inheritance?.anchorVerified) {
      tone = 'inherited';
      badgeLabel = anchorIsAudio ? 'INHERITED — VERIFIED AUDIO' : 'INHERITED — SAME FILE';
      showCheckIcon = true;
      methodText = 'Same file (inherited)';
      provenanceNotes.push(
        `Inherited from ${anchorLabel} (${inheritance.anchorMethod ?? 'verified'} · ${deltaStr}).`
      );
    } else {
      tone = 'needs_review';
      badgeLabel = 'INHERITED — UNVERIFIED';
      methodText = 'Same file (unverified anchor)';
      provenanceNotes.push(
        `Inherited from ${anchorLabel}, which is not independently verified (${deltaStr}).`
      );
    }

    if (streamType === 'video') {
      provenanceNotes.push('Not independently visually verified (no lip-sync/optical analysis).');
    }
  } else if (state === 'manual_unverified') {
    tone = 'manual';
    badgeLabel = 'MANUAL — UNVERIFIED';
    methodText = 'Manual entry (unverified)';
    provenanceNotes.push('Manually entered offset — not independently verified by waveform/timecode analysis.');
  } else if (state === 'needs_review') {
    tone = 'needs_review';
    badgeLabel = 'NEEDS REVIEW';
    if (result.method === 'metadata-timestamp') {
      provenanceNotes.push('Estimated from container timestamp metadata — verify visually or enter manual offset.');
    }
  } else {
    tone = 'unaligned';
    badgeLabel = 'NOT SYNCED';
  }

  const driftSummary = drift?.summary ?? null;

  return {
    verificationState: state,
    tone,
    badgeLabel,
    confidenceText,
    methodText,
    provenanceNotes,
    evidenceNotes,
    driftSummary,
    showCheckIcon
  };
}

export function computeSyncSummaryCounts(
  streamIds: string[],
  results: Record<string, SyncStreamResult>
): SyncSummaryCounts {
  let aligned = 0;
  let needsReview = 0;
  let unaligned = 0;
  let manual = 0;
  let inherited = 0;

  for (const id of streamIds) {
    const r = results[id];
    if (!r) continue;
    const state = resolveVerificationState(r);
    if (state === 'reference' || state === 'verified_auto') {
      aligned++;
    } else if (state === 'inherited_same_source') {
      inherited++;
      const inh = resolveInheritance(r, results);
      if (inh?.anchorVerified) {
        aligned++;
      } else {
        needsReview++;
      }
    } else if (state === 'manual_unverified') {
      manual++;
      needsReview++;
    } else if (state === 'needs_review') {
      needsReview++;
    } else {
      unaligned++;
    }
  }

  return { aligned, needsReview, unaligned, manual, inherited };
}

function formatSignedSeconds(seconds: number): string {
  const sign = seconds > 0 ? '+' : seconds < 0 ? '−' : '';
  return `${sign}${Math.abs(seconds).toFixed(3)}s`;
}
