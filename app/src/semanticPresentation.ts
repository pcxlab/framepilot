import type {
  EngineRecommendation,
  IntelligenceDocument,
  RecommendationUpstreamSemanticStatus,
  SemanticActiveJob,
  SemanticAnalysisResponse,
  SemanticClassification,
  SemanticConfidence,
  SemanticEnvelope,
  SemanticEvent,
  SemanticEventType,
  SemanticProviderInfo,
  SemanticStatusResponse
} from './types';
import type { IntelDisplayTone } from './intelligencePresentation';

export type SemanticEventFilter = 'all' | SemanticClassification;

export type SemanticProviderDisplay = {
  state:
    | 'not_configured'
    | 'external_consent_required'
    | 'unavailable'
    | 'ready_local'
    | 'ready_cloud'
    | 'mock_only';
  configuredProviderId: string | null;
  providerLabel: string;
  kindLabel: string;
  isMock: boolean;
  configured: boolean;
  ready: boolean;
  externalDataTransfer: boolean;
  externalConsentGranted: boolean;
  requiresExternalConsent: boolean;
  hasApiKey: boolean;
  model: string | null;
  baseUrlHost: string | null;
  supportedLanguages: string[];
  capabilities: string[];
  missingPrerequisites: string[];
  tone: IntelDisplayTone;
  badgeLabel: string;
  privacyNotice: string;
  verificationNotice: string;
};

export type SemanticLifecycleDisplay = {
  state:
    | 'running'
    | 'complete'
    | 'partial'
    | 'failed'
    | 'stale'
    | 'unsupported'
    | 'corrupt'
    | 'invalid'
    | 'not_configured'
    | 'unavailable'
    | 'idle';
  label: string;
  tone: IntelDisplayTone;
  summary: string;
  isTrustedRealEvidence: boolean;
  isMockEvidence: boolean;
  hasLastValid: boolean;
  lastValidSummary: string | null;
  changedComponents: string[];
  errorDetail: string | null;
  actionHint: string | null;
  canCancel: boolean;
};

export type SemanticRunGate = {
  canRun: boolean;
  reason: string | null;
};

const EVENT_TYPE_LABELS: Record<SemanticEventType, string> = {
  topic_boundary: 'Topic boundary (review only)',
  repeated_explanation: 'Repeated explanation',
  false_start: 'False start',
  restart_retake: 'Restart / retake',
  mistake_correction: 'Mistake / correction',
  redundant_candidate: 'Redundant candidate',
  meaningful_pause: 'Meaningful pause',
  unnecessary_pause_candidate: 'Pause trim candidate',
  preserve_marker: 'Preserve marker',
  uncertain_interpretation: 'Uncertain interpretation'
};

const CLASSIFICATION_LABELS: Record<SemanticClassification, { label: string; tone: IntelDisplayTone }> = {
  preserve: { label: 'Protective', tone: 'ok' },
  review: { label: 'Review only', tone: 'active' },
  candidate_trim: { label: 'Trim candidate', tone: 'warn' },
  uncertain: { label: 'Uncertain', tone: 'warn' }
};

function fmtSec(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '—';
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`;
}

export function formatSemanticEventTypeLabel(eventType: SemanticEventType | string): string {
  return EVENT_TYPE_LABELS[eventType as SemanticEventType] ?? eventType.replace(/_/g, ' ');
}

export function formatSemanticClassification(classification: SemanticClassification): {
  label: string;
  tone: IntelDisplayTone;
} {
  return CLASSIFICATION_LABELS[classification] ?? { label: classification, tone: 'muted' };
}

export function formatSemanticConfidenceLabel(confidence: SemanticConfidence | null | undefined): string {
  if (!confidence) return 'uncalibrated';
  if (confidence.level === 'uncalibrated' || confidence.score === null || !Number.isFinite(confidence.score)) {
    return confidence.level === 'uncalibrated' ? 'uncalibrated' : `${confidence.level} (unscored)`;
  }
  return `${Math.round(confidence.score * 100)}% (${confidence.level})`;
}

export function formatSemanticEventTimes(
  event: Pick<
    SemanticEvent,
    'sourceStartSeconds' | 'sourceEndSeconds' | 'timelineStartSeconds' | 'timelineEndSeconds' | 'timeMappingStatus'
  >
): {
  sourceLabel: string;
  timelineLabel: string;
  hasValidTimelineJump: boolean;
  jumpSeconds: number | null;
} {
  const sourceLabel = `src ${fmtSec(event.sourceStartSeconds)}→${fmtSec(event.sourceEndSeconds)}`;
  const isMapped =
    event.timeMappingStatus === 'mapped' &&
    typeof event.timelineStartSeconds === 'number' &&
    Number.isFinite(event.timelineStartSeconds) &&
    typeof event.timelineEndSeconds === 'number' &&
    Number.isFinite(event.timelineEndSeconds);

  if (isMapped) {
    return {
      sourceLabel,
      timelineLabel: `tl ${fmtSec(event.timelineStartSeconds)}→${fmtSec(event.timelineEndSeconds)}`,
      hasValidTimelineJump: true,
      jumpSeconds: event.timelineStartSeconds
    };
  }
  if (event.timeMappingStatus === 'outside_edl_trim') {
    return {
      sourceLabel,
      timelineLabel: 'outside EDL trim',
      hasValidTimelineJump: false,
      jumpSeconds: null
    };
  }
  return {
    sourceLabel,
    timelineLabel: 'source only (unmapped)',
    hasValidTimelineJump: false,
    jumpSeconds: null
  };
}

export function resolveSelectedSemanticProvider(
  status: SemanticStatusResponse | null | undefined
): SemanticProviderInfo | null {
  if (!status?.providers?.length) return null;
  if (status.configuredProviderId) {
    const match = status.providers.find(p => p.id === status.configuredProviderId);
    if (match) return match;
  }
  return status.providers[0] ?? null;
}

function isEnvelopeRealComplete(env: SemanticEnvelope | null | undefined): boolean {
  if (!env) return false;
  if (env.status !== 'complete') return false;
  if (env.provider?.kind === 'mock' || env.provider?.isMock === true) return false;
  return true;
}

export function formatSemanticProviderStatus(
  status: SemanticStatusResponse | null | undefined,
  analysis?: SemanticAnalysisResponse | null
): SemanticProviderDisplay {
  const selected = resolveSelectedSemanticProvider(status);
  const configuredId = status?.configuredProviderId ?? null;
  const activeTrusted =
    analysis?.state === 'current' && analysis?.stale === false && isEnvelopeRealComplete(analysis.current);
  const verificationNotice = activeTrusted
    ? 'Current run returned complete non-mock semantic evidence.'
    : 'Real-provider inference has not been verified for this project yet.';

  if (!status || !selected) {
    return {
      state: 'unavailable',
      configuredProviderId: configuredId,
      providerLabel: 'Unavailable',
      kindLabel: 'None',
      isMock: false,
      configured: false,
      ready: false,
      externalDataTransfer: false,
      externalConsentGranted: false,
      requiresExternalConsent: false,
      hasApiKey: false,
      model: null,
      baseUrlHost: null,
      supportedLanguages: [],
      capabilities: [],
      missingPrerequisites: ['Semantic provider status unavailable.'],
      tone: 'muted',
      badgeLabel: 'Unavailable',
      privacyNotice: 'No provider configured. Transcript text stays local.',
      verificationNotice
    };
  }

  const isMock = selected.kind === 'mock';
  const kindLabel = !configuredId || !selected.configured
    ? 'Unconfigured'
    : selected.kind === 'local-llm'
      ? 'Local LLM'
      : selected.kind === 'cloud-llm'
        ? 'Cloud / external LLM'
        : selected.kind === 'mock'
          ? 'Mock / test only'
          : selected.kind === 'deterministic'
            ? 'Deterministic'
            : 'Unknown';

  const capabilityLabels = Object.entries(selected.capabilities ?? {})
    .filter(([, enabled]) => Boolean(enabled))
    .map(([key]) => key.replace(/([A-Z])/g, ' $1').trim().toLowerCase());

  const externalConsentGranted = Boolean(selected.externalConsentGranted);
  const requiresExternalConsent = Boolean(selected.externalDataTransfer && !externalConsentGranted);
  const missing = selected.missingPrerequisites ?? [];

  let state: SemanticProviderDisplay['state'];
  let tone: IntelDisplayTone;
  let badgeLabel: string;

  if (!configuredId || !selected.configured) {
    state = 'not_configured';
    tone = 'muted';
    badgeLabel = 'Not configured';
  } else if (isMock) {
    state = 'mock_only';
    tone = 'warn';
    badgeLabel = 'Mock / test only';
  } else if (selected.externalDataTransfer && (!externalConsentGranted || !selected.ready)) {
    state = requiresExternalConsent ? 'external_consent_required' : 'unavailable';
    tone = 'warn';
    badgeLabel = requiresExternalConsent ? 'Consent required' : 'Not ready';
  } else if (!selected.ready) {
    state = 'unavailable';
    tone = 'warn';
    badgeLabel = 'Not ready';
  } else if (selected.externalDataTransfer) {
    state = 'ready_cloud';
    tone = 'active';
    badgeLabel = 'Configured (cloud)';
  } else {
    state = 'ready_local';
    tone = 'ok';
    badgeLabel = 'Configured (local)';
  }

  const privacyNotice = selected.externalDataTransfer
    ? externalConsentGranted
      ? 'External endpoint enabled: compact, redacted transcript excerpts may leave this machine when you run analysis.'
      : 'External endpoint requires explicit backend consent (FRAMEPILOT_SEMANTIC_ALLOW_EXTERNAL=1) and API key before transcript text can leave this machine.'
    : 'Local / offline boundary: no transcript text leaves this machine.';

  return {
    state,
    configuredProviderId: configuredId,
    providerLabel: selected.label || selected.id,
    kindLabel,
    isMock,
    configured: Boolean(configuredId && selected.configured),
    ready: Boolean(configuredId && selected.ready),
    externalDataTransfer: Boolean(selected.externalDataTransfer),
    externalConsentGranted,
    requiresExternalConsent,
    hasApiKey: Boolean(selected.hasApiKey),
    model: selected.model ?? null,
    baseUrlHost: selected.baseUrlHost ?? null,
    supportedLanguages: selected.supportedLanguages ?? [],
    capabilities: capabilityLabels,
    missingPrerequisites: missing,
    tone,
    badgeLabel,
    privacyNotice,
    verificationNotice
  };
}

export function formatSemanticLifecycleStatus(
  status: SemanticStatusResponse | null | undefined,
  analysis: SemanticAnalysisResponse | null | undefined,
  activeJob: SemanticActiveJob | null | undefined
): SemanticLifecycleDisplay {
  const providerDisplay = formatSemanticProviderStatus(status, analysis);
  const lastValid = analysis?.lastValid ?? null;
  const hasLastValid = Boolean(lastValid);
  const lastValidSummary = lastValid
    ? `Prior complete run preserved (${lastValid.analysisRunId.slice(0, 8)}, ${lastValid.provider.kind}, ${lastValid.semanticEvents.length} event(s)).`
    : null;
  const changedComponents = analysis?.changedComponents ?? [];

  if (activeJob && activeJob.status === 'running') {
    return {
      state: 'running',
      label: 'Running',
      tone: 'active',
      summary: `Semantic analysis is running with provider "${activeJob.providerId}" (run ${activeJob.analysisRunId.slice(0, 8)}).`,
      isTrustedRealEvidence: false,
      isMockEvidence: false,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: null,
      actionHint: 'No progress percentage is reported by the backend until the request completes.',
      canCancel: true
    };
  }

  const loadState = analysis?.state ?? status?.semanticState?.state ?? 'missing';
  const currentEnv = analysis?.current ?? null;
  const isMock = Boolean(
    currentEnv?.provider?.kind === 'mock' || currentEnv?.provider?.isMock === true
  );
  const currentError =
    currentEnv?.error ??
    (analysis?.errors?.length
      ? analysis.errors
          .map(e => (typeof e === 'string' ? e : e?.message || e?.code || 'Validation error'))
          .join('; ')
      : null);

  if (loadState === 'corrupt') {
    return {
      state: 'corrupt',
      label: 'Corrupt sidecar',
      tone: 'error',
      summary: 'The saved semantic.json sidecar could not be parsed safely.',
      isTrustedRealEvidence: false,
      isMockEvidence: false,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: currentError,
      actionHint: 'Run semantic analysis explicitly after confirming provider readiness to regenerate a valid sidecar.',
      canCancel: false
    };
  }

  if (loadState === 'unsupported_version') {
    return {
      state: 'unsupported',
      label: 'Unsupported schema',
      tone: 'warn',
      summary: 'Saved semantic evidence uses an unsupported schema or envelope version.',
      isTrustedRealEvidence: false,
      isMockEvidence: false,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: currentError,
      actionHint: 'Re-run semantic analysis explicitly to produce schema-current evidence.',
      canCancel: false
    };
  }

  if (loadState === 'invalid') {
    return {
      state: 'invalid',
      label: 'Invalid sidecar',
      tone: 'error',
      summary: 'Saved semantic evidence failed strict schema validation and is not trusted.',
      isTrustedRealEvidence: false,
      isMockEvidence: false,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: currentError,
      actionHint: 'Inspect validation errors or re-run semantic analysis once provider output is valid.',
      canCancel: false
    };
  }

  if (loadState === 'stale' || analysis?.stale === true) {
    return {
      state: 'stale',
      label: 'Stale',
      tone: 'warn',
      summary:
        analysis?.staleReason ||
        status?.semanticState?.staleReason ||
        'Sources, sync, transcript, or EDL changed since the last semantic run.',
      isTrustedRealEvidence: false,
      isMockEvidence: isMock,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: null,
      actionHint: 'Stale evidence is excluded from trim protection trust. Run semantic analysis explicitly to refresh.',
      canCancel: false
    };
  }

  if (loadState === 'failed') {
    return {
      state: 'failed',
      label: 'Failed',
      tone: 'error',
      summary: 'The latest semantic analysis run failed.',
      isTrustedRealEvidence: false,
      isMockEvidence: isMock,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: currentError,
      actionHint: 'Check provider configuration, transcript availability, and language compatibility before retrying.',
      canCancel: false
    };
  }

  if (loadState === 'partial') {
    return {
      state: 'partial',
      label: 'Partial',
      tone: 'warn',
      summary: `Latest run saved ${currentEnv?.semanticEvents.length ?? 0} valid event(s)${currentEnv?.rejectedEvents?.length ? ` (${currentEnv.rejectedEvents.length} rejected)` : ''}. Partial runs are not promoted to lastValid.`,
      isTrustedRealEvidence: false,
      isMockEvidence: isMock,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: currentError,
      actionHint: 'Review valid events carefully; prior complete lastValid evidence remains preserved if present.',
      canCancel: false
    };
  }

  if (loadState === 'current') {
    if (isMock) {
      return {
        state: 'complete',
        label: 'Mock / test data',
        tone: 'warn',
        summary: `Showing ${currentEnv?.semanticEvents.length ?? 0} mock/test semantic event(s). Not genuine AI inference and excluded from trusted recommendations.`,
        isTrustedRealEvidence: false,
        isMockEvidence: true,
        hasLastValid,
        lastValidSummary,
        changedComponents,
        errorDetail: null,
        actionHint: 'Configure a real local or opt-in cloud semantic provider to produce trusted evidence.',
        canCancel: false
      };
    }
    return {
      state: 'complete',
      label: 'Complete',
      tone: 'ok',
      summary: `Complete semantic analysis (${currentEnv?.semanticEvents.length ?? 0} validated event(s)) from ${currentEnv?.provider.id ?? 'provider'} (${currentEnv?.provider.kind ?? 'unknown'}).`,
      isTrustedRealEvidence: true,
      isMockEvidence: false,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: null,
      actionHint: 'Events remain advisory evidence only — autoApply is disabled.',
      canCancel: false
    };
  }

  if (providerDisplay.state === 'not_configured') {
    return {
      state: 'not_configured',
      label: 'Not configured',
      tone: 'muted',
      summary: 'No semantic provider is configured on the backend.',
      isTrustedRealEvidence: false,
      isMockEvidence: false,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: null,
      actionHint: 'Set FRAMEPILOT_SEMANTIC_PROVIDER, FRAMEPILOT_SEMANTIC_BASE_URL, and FRAMEPILOT_SEMANTIC_MODEL to enable semantic analysis.',
      canCancel: false
    };
  }

  if (providerDisplay.state === 'external_consent_required' || providerDisplay.state === 'unavailable') {
    return {
      state: 'unavailable',
      label: providerDisplay.badgeLabel,
      tone: 'warn',
      summary: providerDisplay.missingPrerequisites.length
        ? `Provider prerequisites missing: ${providerDisplay.missingPrerequisites.join('; ')}.`
        : 'Configured semantic provider is currently unavailable.',
      isTrustedRealEvidence: false,
      isMockEvidence: false,
      hasLastValid,
      lastValidSummary,
      changedComponents,
      errorDetail: null,
      actionHint: providerDisplay.privacyNotice,
      canCancel: false
    };
  }

  return {
    state: 'idle',
    label: 'Not analyzed',
    tone: 'muted',
    summary: 'No semantic analysis has been run for this project yet.',
    isTrustedRealEvidence: false,
    isMockEvidence: false,
    hasLastValid,
    lastValidSummary,
    changedComponents,
    errorDetail: null,
    actionHint: 'Semantic analysis never starts automatically. Click "Run semantic analysis" when ready.',
    canCancel: false
  };
}

export function canTriggerSemanticRun(
  status: SemanticStatusResponse | null | undefined,
  activeJob: SemanticActiveJob | null | undefined,
  intelligence: IntelligenceDocument | null | undefined,
  busy: boolean
): SemanticRunGate {
  if (busy) return { canRun: false, reason: 'Semantic request already in progress.' };
  if (activeJob?.status === 'running') {
    return { canRun: false, reason: 'Semantic analysis is already running for this project.' };
  }
  const provider = formatSemanticProviderStatus(status);
  if (!provider.configured) {
    return { canRun: false, reason: 'No semantic provider configured on the backend.' };
  }
  if (provider.requiresExternalConsent) {
    return { canRun: false, reason: 'External endpoint blocked until backend consent (FRAMEPILOT_SEMANTIC_ALLOW_EXTERNAL=1) is granted.' };
  }
  if (!provider.ready) {
    return { canRun: false, reason: provider.missingPrerequisites[0] || 'Semantic provider is not ready.' };
  }
  if (!intelligence || intelligence.stale) {
    return { canRun: false, reason: 'Run current audio intelligence (transcription) before semantic analysis.' };
  }
  const transcript = intelligence.transcription;
  if (!transcript || transcript.status !== 'ok' || (transcript.segments?.length ?? 0) === 0) {
    return { canRun: false, reason: 'A usable transcript with segments is required before semantic analysis.' };
  }
  if (transcript.languageCompatibility?.status === 'mismatch') {
    return {
      canRun: false,
      reason: transcript.languageCompatibility.warning || 'Whisper model/language mismatch prevents reliable semantic analysis.'
    };
  }
  return { canRun: true, reason: null };
}

export function filterSemanticEvents(
  events: SemanticEvent[],
  filter: SemanticEventFilter
): SemanticEvent[] {
  if (filter === 'all') return events;
  return events.filter(ev => ev.classification === filter);
}

export function formatSemanticErrorGuidance(err: unknown): string {
  const e = err as { message?: string; code?: string } | null;
  const code = e?.code ?? '';
  const msg = e?.message || 'Semantic analysis request failed.';
  switch (code) {
    case 'PROVIDER_UNCONFIGURED':
      return `${msg} Configure FRAMEPILOT_SEMANTIC_PROVIDER, _BASE_URL, and _MODEL on the backend.`;
    case 'EXTERNAL_CONSENT_REQUIRED':
      return `${msg} Set FRAMEPILOT_SEMANTIC_ALLOW_EXTERNAL=1 and FRAMEPILOT_SEMANTIC_API_KEY only if you approve external transcript transfer.`;
    case 'UNSUPPORTED_LANGUAGE':
      return `${msg} Re-run transcription with a compatible multilingual Whisper model before semantic analysis.`;
    case 'AUTH_FAILED':
      return 'Provider authentication failed. Verify backend API credentials without sharing keys in logs or UI.';
    case 'RATE_LIMITED':
      return 'Provider rate-limited the request (HTTP 429). Wait briefly and retry explicitly.';
    case 'TIMEOUT':
      return 'Semantic provider timed out before completing. Retry explicitly or raise FRAMEPILOT_SEMANTIC_TIMEOUT_MS.';
    case 'CANCELLED':
      return 'Semantic analysis cancelled. Previously saved complete results remain preserved.';
    case 'STALE_INPUT_DURING_ANALYSIS':
      return 'Project inputs changed while analysis was running. Result was discarded to protect freshness and lastValid was preserved.';
    case 'JOB_ALREADY_RUNNING':
      return 'A semantic analysis job is already active for this project.';
    case 'MOCK_OUTPUT_REJECTED':
      return 'Mock provider output cannot be persisted as real semantic evidence.';
    case 'PROVIDER_UNAVAILABLE':
      return `${msg} Confirm the local server or endpoint is reachable.`;
    default:
      return msg;
  }
}

export function summarizeUpstreamSemanticStatus(
  sem: RecommendationUpstreamSemanticStatus | null | undefined
): { label: string; tone: IntelDisplayTone; detail: string } | null {
  if (!sem) return null;
  if (sem.isMock) {
    return {
      label: 'Semantic: mock/test (untrusted)',
      tone: 'warn',
      detail: 'Mock semantic fixtures are excluded from trusted recommendations and trim protection.'
    };
  }
  if (sem.trusted) {
    return {
      label: `Semantic: trusted (${sem.providerKind ?? 'verified'})`,
      tone: 'ok',
      detail: `Provider ${sem.providerId ?? 'unknown'}${sem.analysisRunId ? ` · run ${sem.analysisRunId.slice(0, 8)}` : ''}. Advisory evidence only; autoApply disabled.`
    };
  }
  if (sem.stale) {
    return {
      label: 'Semantic: stale (untrusted)',
      tone: 'warn',
      detail: sem.staleReason || 'Semantic evidence is stale and excluded from trusted recommendation generation.'
    };
  }
  return {
    label: `Semantic: ${String(sem.state || 'unavailable').replace(/_/g, ' ')}`,
    tone: sem.state === 'failed' || sem.state === 'corrupt' ? 'error' : 'muted',
    detail: 'Deterministic recommendations remain active without trusted semantic evidence.'
  };
}

export function summarizeSemanticRecommendationBadges(rec: EngineRecommendation): Array<{
  label: string;
  tone: IntelDisplayTone;
  title?: string;
}> {
  const badges: Array<{ label: string; tone: IntelDisplayTone; title?: string }> = [];
  if (rec.semanticProtection?.blocked) {
    badges.push({
      label: `Semantic protected (${rec.semanticProtection.code.replace(/^SEMANTIC_/, '').replace(/_/g, ' ').toLowerCase()})`,
      tone: 'warn',
      title: rec.semanticProtection.reason
    });
  }
  if (rec.semanticProvenance) {
    const prov = rec.semanticProvenance;
    badges.push({
      label: prov.isMock
        ? `Mock semantic: ${formatSemanticEventTypeLabel(prov.eventType)}`
        : `Semantic: ${formatSemanticEventTypeLabel(prov.eventType)}`,
      tone: prov.isMock ? 'warn' : prov.classification === 'preserve' ? 'ok' : 'active',
      title: `${prov.providerId ?? 'provider'} (${prov.providerKind ?? 'unknown'})${prov.analysisRunId ? ` · run ${prov.analysisRunId.slice(0, 8)}` : ''}`
    });
    if (prov.timeMappingStatus === 'source_only_unmapped') {
      badges.push({ label: 'Source time only', tone: 'warn' });
    } else if (prov.timeMappingStatus === 'outside_edl_trim') {
      badges.push({ label: 'Outside EDL trim', tone: 'warn' });
    }
  }
  return badges;
}
