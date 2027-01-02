import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type {
  EdlDocument,
  EngineRecommendation,
  FeatureRegistryEntry,
  IntelligenceDocument,
  IntelligenceJobStatus,
  Project,
  ProposedEdlDocument,
  RecommendationStatusResponse,
  RecommendationUpstreamStatus,
  SemanticActiveJob,
  SemanticAnalysisResponse,
  SemanticStatusResponse
} from '../types';
import {
  canTriggerSemanticRun,
  filterSemanticEvents,
  formatSemanticClassification,
  formatSemanticConfidenceLabel,
  formatSemanticErrorGuidance,
  formatSemanticEventTimes,
  formatSemanticEventTypeLabel,
  formatSemanticLifecycleStatus,
  formatSemanticProviderStatus,
  summarizeSemanticRecommendationBadges,
  summarizeUpstreamSemanticStatus,
  type SemanticEventFilter
} from '../semanticPresentation';
import {
  buildAppliedHistoryRows,
  buildIntelSourceRows,
  computeIntelligenceOverview,
  filterRecommendations,
  filterTranscriptSegments,
  findMatchingEdlSegments,
  findProposalsForRecommendation,
  fmtTimecode,
  formatExecutionModeLabel,
  formatIntelComponentStatus,
  formatIntelJobStatus,
  formatProposalStatusBadge,
  formatSyncProvenanceLabel,
  getProposalSafetyState,
  summarizeRecommendationSafety,
  type EditingIntelligenceFocusTarget,
  type EdlRangeFocusTarget,
  type IntelTabKey
} from '../intelligencePresentation';
import { fmtRelativeTime } from '../format';
import {
  AlertIcon,
  AudioIcon,
  CheckIcon,
  ClockIcon,
  FilmIcon,
  RefreshIcon,
  ShieldCheckIcon,
  SparkIcon
} from './Icons';

type IntelTab = IntelTabKey;

type IntelligenceViewProps = {
  project: Project;
  edl: EdlDocument | null;
  initialTab?: IntelTabKey;
  focusTarget?: EditingIntelligenceFocusTarget | null;
  onTabChange?: (tab: IntelTabKey) => void;
  onFocusConsumed?: () => void;
  onInspectEdlRange?: (range: EdlRangeFocusTarget) => void;
  onProjectUpdated: () => Promise<void>;
  onGoToEdl: () => void;
  onGoToDeliverables: () => void;
};

export function IntelligenceView({
  project,
  edl,
  initialTab = 'overview',
  focusTarget = null,
  onTabChange,
  onFocusConsumed,
  onInspectEdlRange,
  onProjectUpdated,
  onGoToEdl,
  onGoToDeliverables
}: IntelligenceViewProps) {
  const [tab, setTabState] = useState<IntelTab>(initialTab);
  const [highlightedRecId, setHighlightedRecId] = useState<string | null>(focusTarget?.recId ?? null);
  const [highlightedProposalId, setHighlightedProposalId] = useState<string | null>(focusTarget?.proposalId ?? null);

  function setTab(next: IntelTab) {
    setTabState(next);
    onTabChange?.(next);
  }

  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget.tab) setTabState(focusTarget.tab);
    if (focusTarget.recId) setHighlightedRecId(focusTarget.recId);
    if (focusTarget.proposalId) setHighlightedProposalId(focusTarget.proposalId);
    onFocusConsumed?.();
  }, [focusTarget, onFocusConsumed]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [intelligence, setIntelligence] = useState<IntelligenceDocument | null>(null);
  const [featureMap, setFeatureMap] = useState<Record<string, FeatureRegistryEntry>>({});
  const silenceFeature = featureMap['silence-detection'] ?? null;
  const whisperFeature = featureMap['whisper-transcription'] ?? null;
  const visualFeature = featureMap['visual-analysis'] ?? null;
  const [job, setJob] = useState<IntelligenceJobStatus | null>(null);
  const [busyOtherProject, setBusyOtherProject] = useState<boolean>(false);
  const [cancelInFlight, setCancelInFlight] = useState<boolean>(false);
  const [modelAvailable, setModelAvailable] = useState<boolean>(false);
  const [recStatus, setRecStatus] = useState<RecommendationStatusResponse | null>(null);
  const [recommendations, setRecommendations] = useState<EngineRecommendation[]>([]);
  const [noRecReasons, setNoRecReasons] = useState<string[]>([]);
  const [recUpstreamStatus, setRecUpstreamStatus] = useState<RecommendationUpstreamStatus | null>(null);
  const [recBusyId, setRecBusyId] = useState<string | null>(null);
  const [proposals, setProposals] = useState<ProposedEdlDocument[]>([]);

  const [semanticStatus, setSemanticStatus] = useState<SemanticStatusResponse | null>(null);
  const [semanticData, setSemanticData] = useState<SemanticAnalysisResponse | null>(null);
  const [semanticBusy, setSemanticBusy] = useState(false);
  const [semanticCancelInFlight, setSemanticCancelInFlight] = useState(false);
  const [semanticError, setSemanticError] = useState<string | null>(null);
  const [semanticFilter, setSemanticFilter] = useState<SemanticEventFilter>('all');
  const [expandedSemanticEventId, setExpandedSemanticEventId] = useState<string | null>(null);

  const activeProjectIdRef = useRef<string>(project.id);
  const fetchGenRef = useRef<number>(0);
  const semanticReqGenRef = useRef<number>(0);

  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [catFilter, setCatFilter] = useState('all');
  const [sevFilter, setSevFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [kindFilter, setKindFilter] = useState('all');
  const [selectedRecIds, setSelectedRecIds] = useState<Set<string>>(new Set());
  const [expandedEvidenceId, setExpandedEvidenceId] = useState<string | null>(null);
  const [proposalNotes, setProposalNotes] = useState<Record<string, string>>({});

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [seekTarget, setSeekTarget] = useState<number | null>(null);

  const playableDeliverable = useMemo(
    () => (project.deliverables ?? []).find(d => d.status === 'ready' && (d.previewUrl || d.outputPath)) ?? null,
    [project.deliverables]
  );
  const previewVideoUrl = playableDeliverable
    ? playableDeliverable.previewUrl || `/api/deliverables/${encodeURIComponent(playableDeliverable.id)}/video`
    : null;

  const refreshAll = useCallback(async () => {
    const reqProjectId = project.id;
    const reqGen = ++fetchGenRef.current;
    const isCurrent = () => activeProjectIdRef.current === reqProjectId && fetchGenRef.current === reqGen;

    setError(null);
    try {
      const [intelRes, statusRes, featRes, rStatusRes, propRes, semStatusRes, semDataRes] = await Promise.all([
        api.getIntelligence(),
        api.getIntelligenceStatus(),
        api.getFeatures().catch(() => null),
        api.getRecommendStatus(),
        api.getProposals(),
        api.getSemanticStatus().catch(() => null),
        api.getSemanticAnalysis().catch(() => null)
      ]);
      if (!isCurrent()) return;
      setSemanticStatus(semStatusRes);
      setSemanticData(semDataRes);
      setIntelligence(intelRes.intelligence);
      const scopedJob =
        statusRes.activeJob && statusRes.activeJob.projectId === reqProjectId
          ? statusRes.activeJob
          : null;
      setJob(scopedJob);
      setBusyOtherProject(Boolean(statusRes.busyOtherProject));
      setModelAvailable(statusRes.modelAvailable);
      if (featRes?.features) {
        const nextMap: Record<string, FeatureRegistryEntry> = {};
        for (const f of featRes.features) {
          nextMap[f.id] = f;
        }
        setFeatureMap(nextMap);
      } else {
        setFeatureMap({});
      }
      setRecStatus(rStatusRes);
      setProposals(propRes.proposals ?? []);

      if (rStatusRes.enabled) {
        const recsRes = await api.getRecommendations();
        if (!isCurrent()) return;
        setRecommendations(recsRes.recommendations ?? []);
        setNoRecReasons(recsRes.noRecommendationReasons ?? []);
        setRecUpstreamStatus(recsRes.upstreamStatus ?? null);
      } else {
        setRecommendations([]);
        setNoRecReasons([]);
        setRecUpstreamStatus(null);
      }
    } catch (err) {
      if (!isCurrent()) return;
      setError((err as Error).message);
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [project.id]);

  useEffect(() => {
    // Immediately clear previous project's live status before loading the new project.
    activeProjectIdRef.current = project.id;
    fetchGenRef.current += 1;
    semanticReqGenRef.current += 1;
    setLoading(true);
    setJob(null);
    setBusyOtherProject(false);
    setCancelInFlight(false);
    setIntelligence(null);
    setError(null);
    setNotice(null);
    setRecUpstreamStatus(null);
    setRecBusyId(null);
    setSelectedRecIds(new Set());
    setSemanticStatus(null);
    setSemanticData(null);
    setSemanticBusy(false);
    setSemanticCancelInFlight(false);
    setSemanticError(null);
    setExpandedSemanticEventId(null);
    void refreshAll();
  }, [project.id, refreshAll]);

  const semanticActiveJob: SemanticActiveJob | null =
    semanticStatus?.activeJob && semanticStatus.activeJob.projectId === project.id
      ? semanticStatus.activeJob
      : null;

  // Poll semantic status ONLY while a semantic job is actively running for the current project.
  useEffect(() => {
    if (!semanticActiveJob || semanticActiveJob.status !== 'running') return;
    const pollProjectId = project.id;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const st = await api.getSemanticStatus();
        if (cancelled || activeProjectIdRef.current !== pollProjectId) return;
        setSemanticStatus(st);
        const stillRunning = st.activeJob && st.activeJob.projectId === pollProjectId && st.activeJob.status === 'running';
        if (!stillRunning) {
          setSemanticCancelInFlight(false);
          const data = await api.getSemanticAnalysis().catch(() => null);
          if (!cancelled && activeProjectIdRef.current === pollProjectId && data) {
            setSemanticData(data);
          }
        }
      } catch {
        // transient poll error; keep current view state
      }
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [semanticActiveJob?.analysisRunId, semanticActiveJob?.status, project.id]);

  // Poll active intelligence jobs for the current project (or while another project holds the lock)
  useEffect(() => {
    const shouldPoll = job?.status === 'running' || busyOtherProject;
    if (!shouldPoll) return;
    const pollProjectId = project.id;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const st = await api.getIntelligenceStatus();
        if (cancelled || activeProjectIdRef.current !== pollProjectId) return;
        const scopedJob =
          st.activeJob && st.activeJob.projectId === pollProjectId
            ? st.activeJob
            : null;
        const wasBusyOther = busyOtherProject;
        setBusyOtherProject(Boolean(st.busyOtherProject));
        if (scopedJob) {
          setJob(scopedJob);
        } else if (!wasBusyOther && job?.status === 'running') {
          setJob(null);
        }
        if (scopedJob && scopedJob.status !== 'running') {
          setCancelInFlight(false);
          await refreshAll();
          if (!cancelled && activeProjectIdRef.current === pollProjectId) {
            const settled = formatIntelJobStatus(scopedJob);
            if (settled.state === 'completed') {
              setNotice(`${settled.label}.`);
            } else if (settled.state === 'partial') {
              setNotice(settled.warningSummary ? `${settled.label}: ${settled.warningSummary}` : `${settled.label}.`);
            } else if (settled.state === 'cancelled') {
              setNotice(`${settled.label}. Previously stored results remain preserved.`);
            } else if (settled.state === 'failed') {
              setNotice(null);
            }
          }
        }
      } catch {
        // transient polling failure; keep existing state visible
      }
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [job?.status, busyOtherProject, project.id, refreshAll]);

  function handleSeek(seconds: number | null | undefined) {
    if (seconds == null || !Number.isFinite(seconds)) return;
    setSeekTarget(seconds);
    if (videoRef.current) {
      videoRef.current.currentTime = Math.max(0, seconds);
      void videoRef.current.play().catch(() => {});
    }
  }

  async function handleToggleFeature(
    featureId: 'silence-detection' | 'whisper-transcription' | 'visual-analysis',
    enabled: boolean,
    label: string
  ) {
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setFeatureEnabled(featureId, enabled);
      const nextMap: Record<string, FeatureRegistryEntry> = {};
      for (const f of res.features) {
        nextMap[f.id] = f;
      }
      setFeatureMap(nextMap);
      setNotice(
        enabled
          ? `${label} enabled. Previously generated results remain intact.`
          : `${label} disabled. Previously generated results remain preserved and read-only.`
      );
      await onProjectUpdated();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleRunAudio() {
    const reqProjectId = project.id;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const silenceReady = silenceFeature ? silenceFeature.ready : true;
      const whisperReady = whisperFeature ? whisperFeature.ready : modelAvailable;
      const payload: Record<string, unknown> = {};
      if (!whisperReady && silenceReady) {
        payload.skipTranscription = true;
      } else if (!silenceReady && whisperReady) {
        payload.skipSilence = true;
      }
      const res = await api.runAudioIntelligence(payload);
      if (activeProjectIdRef.current !== reqProjectId) return;
      if (res.job && res.job.projectId === reqProjectId) {
        setJob(res.job);
      }
    } catch (err) {
      if (activeProjectIdRef.current !== reqProjectId) return;
      const message = (err as Error).message;
      setError(message);
      if (/another intelligence job/i.test(message)) {
        setBusyOtherProject(true);
      }
    } finally {
      if (activeProjectIdRef.current === reqProjectId) {
        setBusyAction(false);
      }
    }
  }

  async function handleRunVisual() {
    const reqProjectId = project.id;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runVisualIntelligence();
      if (activeProjectIdRef.current !== reqProjectId) return;
      if (res.job && res.job.projectId === reqProjectId) {
        setJob(res.job);
      }
    } catch (err) {
      if (activeProjectIdRef.current !== reqProjectId) return;
      const message = (err as Error).message;
      setError(message);
      if (/another intelligence job/i.test(message)) {
        setBusyOtherProject(true);
      }
    } finally {
      if (activeProjectIdRef.current === reqProjectId) {
        setBusyAction(false);
      }
    }
  }

  async function handleCancelJob() {
    if (cancelInFlight || !job || job.status !== 'running') return;
    const reqProjectId = project.id;
    setCancelInFlight(true);
    setError(null);
    try {
      const res = await api.cancelIntelligence();
      if (activeProjectIdRef.current !== reqProjectId) return;
      if (res.activeJob && res.activeJob.projectId === reqProjectId) {
        setJob(res.activeJob);
      }
    } catch (err) {
      if (activeProjectIdRef.current !== reqProjectId) return;
      setError((err as Error).message);
    } finally {
      if (activeProjectIdRef.current === reqProjectId) {
        setCancelInFlight(false);
      }
    }
  }

  async function handleRetryLastJob() {
    if (!job || busyAction || isJobRunning || busyOtherProject || !project.media.length) return;
    if (job.kind === 'visual') {
      const visualReady = visualFeature ? visualFeature.ready : true;
      if (!visualReady) return;
      await handleRunVisual();
      return;
    }
    const silenceReady = silenceFeature ? silenceFeature.ready : true;
    const whisperReady = whisperFeature ? whisperFeature.ready : modelAvailable;
    if (!silenceReady && !whisperReady) return;
    await handleRunAudio();
  }

  async function handleRunSemanticAnalysis() {
    const reqProjectId = project.id;
    const reqGen = ++semanticReqGenRef.current;
    const isCurrent = () => activeProjectIdRef.current === reqProjectId && semanticReqGenRef.current === reqGen;
    setSemanticBusy(true);
    setSemanticError(null);
    setNotice(null);
    try {
      const res = await api.runSemanticAnalysis(
        semanticStatus?.configuredProviderId ? { providerId: semanticStatus.configuredProviderId } : {}
      );
      if (!isCurrent()) return;
      const [nextStatus, nextData] = await Promise.all([
        api.getSemanticStatus().catch(() => null),
        api.getSemanticAnalysis().catch(() => null)
      ]);
      if (!isCurrent()) return;
      if (nextStatus) setSemanticStatus(nextStatus);
      if (nextData) setSemanticData(nextData);
      if (res.envelope.status === 'complete') {
        setNotice(`Semantic analysis complete: ${res.envelope.semanticEvents.length} validated event(s). Evidence only (autoApply disabled).`);
      } else if (res.envelope.status === 'partial') {
        setNotice(`Semantic analysis partial: ${res.envelope.semanticEvents.length} valid event(s), ${res.rejectedCount} rejected. Prior complete lastValid preserved.`);
      } else {
        setSemanticError(res.envelope.error || 'Semantic analysis failed to produce valid events.');
      }
      setTab('semantic');
    } catch (err) {
      if (!isCurrent()) return;
      setSemanticError(formatSemanticErrorGuidance(err));
      const [nextStatus, nextData] = await Promise.all([
        api.getSemanticStatus().catch(() => null),
        api.getSemanticAnalysis().catch(() => null)
      ]);
      if (!isCurrent()) return;
      if (nextStatus) setSemanticStatus(nextStatus);
      if (nextData) setSemanticData(nextData);
    } finally {
      if (isCurrent()) {
        setSemanticBusy(false);
        setSemanticCancelInFlight(false);
      }
    }
  }

  async function handleCancelSemanticAnalysis() {
    if (semanticCancelInFlight || !semanticActiveJob) return;
    const reqProjectId = project.id;
    setSemanticCancelInFlight(true);
    setSemanticError(null);
    try {
      const res = await api.cancelSemanticAnalysis();
      if (activeProjectIdRef.current !== reqProjectId) return;
      const [nextStatus, nextData] = await Promise.all([
        api.getSemanticStatus().catch(() => null),
        api.getSemanticAnalysis().catch(() => null)
      ]);
      if (activeProjectIdRef.current !== reqProjectId) return;
      if (nextStatus) setSemanticStatus(nextStatus);
      if (nextData) setSemanticData(nextData);
      if (res.cancelled) {
        setNotice('Semantic analysis cancellation requested. Previously saved complete results remain preserved.');
      }
    } catch (err) {
      if (activeProjectIdRef.current !== reqProjectId) return;
      setSemanticError(formatSemanticErrorGuidance(err));
    } finally {
      if (activeProjectIdRef.current === reqProjectId) {
        setSemanticCancelInFlight(false);
      }
    }
  }

  async function handleGenerateRecommendations() {
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runRecommendationEngine();
      setRecommendations(res.recommendations ?? []);
      setNoRecReasons(res.noRecommendationReasons ?? []);
      setRecUpstreamStatus(res.upstreamStatus ?? null);
      setNotice(
        `Generated ${res.stats.generatedThisRun} recommendation(s): ${res.stats.addedThisRun} added, ${res.stats.duplicatesSkipped} duplicate(s) skipped.`
      );
      setTab('recommendations');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleUpdateRecStatus(rec: EngineRecommendation, status: 'pending' | 'reviewed' | 'dismissed') {
    const reqProjectId = project.id;
    setRecBusyId(rec.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.updateRecommendationStatus(rec.id, { status });
      if (activeProjectIdRef.current !== reqProjectId) return;
      setRecommendations(prev => prev.map(r => (r.id === res.recommendation.id ? res.recommendation : r)));
      if (status === 'dismissed') {
        setSelectedRecIds(prev => {
          const next = new Set(prev);
          next.delete(rec.id);
          return next;
        });
      }
      setNotice(`Recommendation ${rec.id} marked ${status}. Timeline remains unchanged.`);
    } catch (err) {
      if (activeProjectIdRef.current !== reqProjectId) return;
      setError((err as Error).message);
    } finally {
      if (activeProjectIdRef.current === reqProjectId) {
        setRecBusyId(null);
      }
    }
  }

  async function handleCreateProposal() {
    if (selectedRecIds.size === 0) return;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.proposeFromRecommendations(Array.from(selectedRecIds));
      setProposals(prev => {
        const exists = prev.some(p => p.proposalId === res.proposal.proposalId);
        return exists ? prev.map(p => (p.proposalId === res.proposal.proposalId ? res.proposal : p)) : [res.proposal, ...prev];
      });
      setSelectedRecIds(new Set());
      setNotice(
        res.deduplicated
          ? `Existing proposal ${res.proposal.proposalId.slice(0, 8)} already matches this EDL and selection (status: ${res.proposal.status}). Prior review state preserved.`
          : `Created pending proposal ${res.proposal.proposalId.slice(0, 8)} (${res.proposal.diff.summary}). Explicit approval required before applying.`
      );
      setTab('proposals');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleDecideProposal(proposal: ProposedEdlDocument, decision: 'approved' | 'rejected') {
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const note = proposalNotes[proposal.proposalId]?.trim() || null;
      const res = await api.approveProposal(proposal.proposalId, {
        decision,
        baseEdlHash: proposal.baseEdl.edlHash,
        baseEdlVersion: proposal.baseEdl.version,
        note
      });
      setProposals(prev => prev.map(p => (p.proposalId === res.proposal.proposalId ? res.proposal : p)));
      setNotice(`Proposal ${res.proposal.proposalId.slice(0, 8)} marked ${decision}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleApplyProposal(proposal: ProposedEdlDocument) {
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.applyProposal(proposal.proposalId);
      setProposals(prev => prev.map(p => (p.proposalId === res.proposal.proposalId ? res.proposal : p)));
      await onProjectUpdated();
      setNotice(`Applied proposal ${proposal.proposalId.slice(0, 8)} → created EDL v${res.edl.version} (#${res.edl.edlHash}). Previous approved EDL preserved in history.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(false);
    }
  }

  const overview = useMemo(
    () => computeIntelligenceOverview(project, intelligence, recommendations, proposals),
    [project, intelligence, recommendations, proposals]
  );
  const filteredTranscript = useMemo(
    () => filterTranscriptSegments(intelligence?.transcription?.segments ?? [], transcriptQuery),
    [intelligence?.transcription?.segments, transcriptQuery]
  );
  const filteredRecs = useMemo(
    () => filterRecommendations(recommendations, { category: catFilter, severity: sevFilter, status: statusFilter, findingKind: kindFilter }),
    [recommendations, catFilter, sevFilter, statusFilter, kindFilter]
  );
  const appliedHistory = useMemo(() => buildAppliedHistoryRows(edl), [edl]);
  const jobDisplay = useMemo(() => formatIntelJobStatus(job), [job]);
  const isJobRunning = job?.status === 'running';
  const currentEdlHash = edl?.edlHash ?? null;
  const currentEdlVersion = edl?.version ?? null;

  const silenceStatus = useMemo(
    () => formatIntelComponentStatus(intelligence, silenceFeature ?? { id: 'silence-detection', enabled: true, available: true, ready: true }),
    [intelligence, silenceFeature]
  );
  const whisperStatus = useMemo(
    () => formatIntelComponentStatus(intelligence, whisperFeature ?? { id: 'whisper-transcription', enabled: true, available: modelAvailable, ready: modelAvailable }),
    [intelligence, whisperFeature, modelAvailable]
  );
  const visualStatus = useMemo(
    () => formatIntelComponentStatus(intelligence, visualFeature ?? { id: 'visual-analysis', enabled: true, available: true, ready: true }),
    [intelligence, visualFeature]
  );
  const sourceRows = useMemo(() => buildIntelSourceRows(intelligence), [intelligence]);
  const audioProvenance = useMemo(
    () => formatSyncProvenanceLabel(intelligence?.syncMapping?.verificationState),
    [intelligence?.syncMapping?.verificationState]
  );
  const hasRetainedResults = overview.transcriptAvailable || overview.audioAvailable || overview.visualAvailable;
  const canRetryCurrentJob = Boolean(
    jobDisplay.canRetry &&
      !busyAction &&
      !isJobRunning &&
      !busyOtherProject &&
      project.media.length > 0 &&
      (job?.kind === 'visual'
        ? visualFeature ? visualFeature.ready : true
        : (silenceFeature ? silenceFeature.ready : true) || (whisperFeature ? whisperFeature.ready : modelAvailable))
  );

  const toneToPill = (tone: string) => {
    if (tone === 'ok') return 'pill-ready';
    if (tone === 'warn' || tone === 'error') return 'pill-warn';
    if (tone === 'info' || tone === 'active') return 'pill-selected';
    return 'pill-muted';
  };

  const semanticProviderDisplay = useMemo(
    () => formatSemanticProviderStatus(semanticStatus, semanticData),
    [semanticStatus, semanticData]
  );
  const semanticLifecycle = useMemo(
    () => formatSemanticLifecycleStatus(semanticStatus, semanticData, semanticActiveJob),
    [semanticStatus, semanticData, semanticActiveJob]
  );
  const semanticRunGate = useMemo(
    () => canTriggerSemanticRun(semanticStatus, semanticActiveJob, intelligence, semanticBusy),
    [semanticStatus, semanticActiveJob, intelligence, semanticBusy]
  );
  const semanticEvents = useMemo(
    () => semanticData?.current?.semanticEvents ?? [],
    [semanticData]
  );
  const filteredSemanticEvents = useMemo(
    () => filterSemanticEvents(semanticEvents, semanticFilter),
    [semanticEvents, semanticFilter]
  );
  const upstreamSemanticBadge = useMemo(
    () => summarizeUpstreamSemanticStatus(recUpstreamStatus?.semantic),
    [recUpstreamStatus?.semantic]
  );

  const presenterSpans = useMemo(
    () => (edl?.segments ?? []).filter(s => s.presenter?.visible),
    [edl?.segments]
  );
  const mutedSegments = useMemo(
    () => (edl?.segments ?? []).filter(s => s.audio?.muted),
    [edl?.segments]
  );

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <span className="eyebrow">ANALYSIS, RECOMMENDATIONS &amp; PROPOSALS</span>
          <h1>Intelligence</h1>
          <p className="page-subtitle">
            Inspect local audio/visual analysis, review evidence-backed recommendations, and manage explicit proposal approvals for <strong>{project.name}</strong>.
          </p>
        </div>
        <div className="sync-header-actions">
          <button type="button" className="btn btn-secondary" onClick={onGoToEdl}>
            EDL Plan
          </button>
          <button type="button" className="btn btn-secondary" disabled={loading || busyAction} onClick={() => void refreshAll()}>
            <RefreshIcon size={14} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Live or Last-Run Job Status (Stage 2 helper-driven) */}
      {busyOtherProject && (
        <div className="sync-stale-banner" role="status" aria-live="polite">
          <AlertIcon size={14} />
          <span>Another project is currently running analysis. New runs are temporarily unavailable until it finishes.</span>
        </div>
      )}

      {job && jobDisplay.state !== 'idle' && (
        <div
          className={`render-status-banner intel-job-banner tone-${jobDisplay.tone} ${isJobRunning ? 'is-rendering' : jobDisplay.state === 'completed' ? 'is-ready' : ''}`}
          role="region"
          aria-label="Intelligence job status"
        >
          <div className="render-banner-left">
            <span className={`render-icon ${jobDisplay.state === 'completed' ? 'is-ready' : ''}`}>
              {jobDisplay.tone === 'error' || jobDisplay.tone === 'warn' ? <AlertIcon size={16} /> : <SparkIcon size={16} />}
            </span>
            <div>
              <div className="render-title-row">
                <h2 role="status" aria-live="polite">
                  {jobDisplay.label}
                </h2>
                <span className={`mini-pill ${toneToPill(jobDisplay.tone)}`}>
                  {jobDisplay.progressText || jobDisplay.state.toUpperCase()}
                </span>
              </div>
              <div className="intel-job-meta">
                {jobDisplay.sourceName && (
                  <span className="mono-meta">Source: {jobDisplay.sourceName}</span>
                )}
                {job.activeComponents && job.activeComponents.length > 0 && (
                  job.activeComponents.map(comp => (
                    <span key={comp} className="mini-pill pill-muted">{comp}</span>
                  ))
                )}
              </div>
              {jobDisplay.progressMode === 'determinate' && isJobRunning && jobDisplay.percent !== null && (
                <div
                  className="render-progress-bar render-banner-progress"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={jobDisplay.percent}
                  aria-label="Current phase progress"
                >
                  <div className="render-progress-fill" style={{ width: `${Math.max(2, jobDisplay.percent)}%` }} />
                </div>
              )}
              {jobDisplay.progressMode === 'indeterminate' && isJobRunning && (
                <div
                  className="render-progress-bar render-banner-progress"
                  role="progressbar"
                  aria-label="Analysis in progress"
                >
                  <div className="render-progress-fill is-indeterminate" />
                </div>
              )}
              {jobDisplay.warningSummary && (
                <p className="mono-meta intel-risk-line">{jobDisplay.warningSummary}</p>
              )}
              {jobDisplay.error && (
                <p className="mono-meta intel-risk-line">{jobDisplay.error}</p>
              )}
              {(jobDisplay.state === 'failed' || jobDisplay.state === 'cancelled') && hasRetainedResults && (
                <p className="mono-meta">Displayed results below are retained from an earlier run.</p>
              )}
            </div>
          </div>
          <div className="render-banner-actions">
            {jobDisplay.canCancel && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={cancelInFlight}
                onClick={() => void handleCancelJob()}
              >
                {cancelInFlight ? 'Cancelling…' : 'Cancel'}
              </button>
            )}
            {jobDisplay.canRetry && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!canRetryCurrentJob}
                title={
                  busyOtherProject
                    ? 'Another project is currently running analysis.'
                    : !canRetryCurrentJob
                      ? 'Enable the required feature or check dependencies before retrying.'
                      : 'Retry this intelligence run'
                }
                onClick={() => void handleRetryLastJob()}
              >
                <RefreshIcon size={13} />
                <span>Retry</span>
              </button>
            )}
            {!isJobRunning && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                aria-label="Dismiss job status"
                onClick={() => setJob(null)}
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}

      {error && (
        <div className="edl-warning-row sev-error intel-banner">
          <AlertIcon size={14} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="intel-notice-banner">
          <CheckIcon size={14} />
          <span>{notice}</span>
        </div>
      )}

      {/* Compact Seekable Preview Bar */}
      {previewVideoUrl && (
        <div className="intel-player-bar">
          <div className="intel-player-meta">
            <span className="stat-label">TIMELINE PREVIEW</span>
            <span className="mono-meta">
              {playableDeliverable?.name}
              {seekTarget !== null ? ` · Jumped to ${fmtTimecode(seekTarget)}` : ' · Click any timestamp to seek'}
            </span>
          </div>
          <video ref={videoRef} className="intel-video-mini" controls src={previewVideoUrl} preload="metadata" />
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="agent-subtabs intel-tabs" role="tablist" aria-label="Intelligence workspace sections">
        {([
          ['overview', 'Overview', null],
          ['transcript', 'Transcript', overview.transcriptCount],
          ['visual', 'Visual', overview.sceneCount + overview.freezeCount + overview.blackCount],
          ['audio', 'Audio', overview.pauseCount + overview.speechCount],
          ['semantic', 'Semantic', semanticEvents.length],
          ['recommendations', 'Recommendations', overview.totalRecommendations],
          ['proposals', 'Proposed EDL', proposals.length]
        ] as const).map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`subtab ${tab === key ? 'is-active' : ''}`}
            onClick={() => setTab(key)}
          >
            <span>{label}</span>
            {count !== null && <span className="subtab-count">{count}</span>}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="loading-state">Loading project intelligence…</div>
      ) : tab === 'overview' ? (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <h2>Intelligence Overview</h2>
              <span className={`mini-pill ${overview.overallStatus === 'complete' ? 'pill-ready' : overview.overallStatus === 'partial' || overview.overallStatus === 'failed' ? 'pill-warn' : 'pill-muted'}`}>
                {overview.overallStatus.replace(/_/g, ' ').toUpperCase()}
              </span>
            </div>
            <div className="intel-actions-row">
              {(() => {
                const silenceReady = silenceFeature ? silenceFeature.ready : true;
                const whisperReady = whisperFeature ? whisperFeature.ready : modelAvailable;
                const canRunAudio = silenceReady || whisperReady;
                const audioTitle = !canRunAudio
                  ? silenceFeature && !silenceFeature.enabled && whisperFeature && !whisperFeature.enabled
                    ? 'Silence detection and Whisper transcription are both disabled for this project.'
                    : !whisperReady && whisperFeature && !whisperFeature.available
                      ? 'Enable silence detection or install the local Whisper model to run audio analysis.'
                      : 'Enable silence detection or Whisper transcription to run audio analysis.'
                  : silenceReady && whisperReady
                    ? 'Run local silence detection and Whisper transcription'
                    : silenceReady
                      ? whisperFeature && !whisperFeature.enabled
                        ? 'Run silence detection (Whisper transcription is disabled)'
                        : 'Run silence detection (Whisper model not installed)'
                      : 'Run Whisper transcription (silence detection is disabled)';
                const visualReady = visualFeature ? visualFeature.ready : true;
                const visualTitle = visualReady
                  ? 'Run local visual analysis (scdet, freezedetect, blackdetect)'
                  : visualFeature?.reason ?? 'Visual analysis is unavailable';
                return (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busyAction || isJobRunning || busyOtherProject || !project.media.length || !canRunAudio}
                      title={busyOtherProject ? 'Another project is currently running analysis.' : audioTitle}
                      onClick={() => void handleRunAudio()}
                    >
                      <AudioIcon size={14} />
                      <span>Run audio analysis</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busyAction || isJobRunning || busyOtherProject || !project.media.length || !visualReady}
                      title={busyOtherProject ? 'Another project is currently running analysis.' : visualTitle}
                      onClick={() => void handleRunVisual()}
                    >
                      <FilmIcon size={14} />
                      <span>Run visual analysis</span>
                    </button>
                  </>
                );
              })()}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction || !recStatus?.enabled || !intelligence}
                title={!recStatus?.enabled ? 'Enable FRAMEPILOT_RECOMMENDATIONS=1 on backend' : undefined}
                onClick={() => void handleGenerateRecommendations()}
              >
                <SparkIcon size={14} />
                <span>Generate recommendations</span>
              </button>
            </div>
          </div>

          <div className="sync-summary-metrics">
            <div className="top-metric">
              <span>TRANSCRIPT</span>
              <strong className={overview.transcriptAvailable ? 'text-lime' : ''}>
                {overview.transcriptAvailable ? `${overview.transcriptCount} segs` : 'Unavailable'}
              </strong>
            </div>
            <div className="top-metric">
              <span>AUDIO</span>
              <strong className={overview.audioAvailable ? 'text-lime' : ''}>
                {overview.audioAvailable ? `${overview.pauseCount} pauses` : 'Unavailable'}
              </strong>
            </div>
            <div className="top-metric">
              <span>VISUAL</span>
              <strong className={overview.visualAvailable ? 'text-lime' : ''}>
                {overview.visualAvailable ? `${overview.sceneCount} cuts` : 'Unavailable'}
              </strong>
            </div>
            <div className="top-metric">
              <span>RECOMMENDATIONS</span>
              <strong>{overview.totalRecommendations}</strong>
            </div>
            <div className="top-metric">
              <span>AWAITING REVIEW</span>
              <strong className={overview.awaitingReviewCount > 0 ? 'text-warn' : ''}>{overview.awaitingReviewCount}</strong>
            </div>
            <div className="top-metric">
              <span>APPROVED</span>
              <strong className={overview.approvedRecommendationCount > 0 ? 'text-lime' : ''}>{overview.approvedRecommendationCount}</strong>
            </div>
            <div className="top-metric">
              <span>APPLIED</span>
              <strong>{overview.appliedRecommendationCount}</strong>
            </div>
          </div>

          {!recStatus?.enabled && (
            <div className="sync-stale-banner">
              <AlertIcon size={14} />
              <span>
                Recommendation engine is disabled by feature flag (<code>{recStatus?.flagEnv ?? 'FRAMEPILOT_RECOMMENDATIONS'}=1</code>). Audio and visual intelligence remain available.
              </span>
            </div>
          )}

          {intelligence?.stale && (
            <div className="sync-stale-banner" role="status">
              <AlertIcon size={14} />
              <span>Audio intelligence may be stale: {intelligence.staleReason || 'Source metadata changed since the last run.'}</span>
            </div>
          )}
          {intelligence?.visualAnalysis?.stale && (
            <div className="sync-stale-banner" role="status">
              <AlertIcon size={14} />
              <span>Visual analysis may be stale: {intelligence.visualAnalysis.staleReason || 'Video source metadata changed since the last run.'}</span>
            </div>
          )}

          {/* Compact Feature & Component Review Rows */}
          <span className="stat-label intel-section-label">FEATURE &amp; RUN STATUS</span>
          <div className="intel-status-list">
            {([
              ['Silence detection', silenceStatus],
              ['Whisper transcription', whisperStatus],
              ['Visual analysis', visualStatus]
            ] as const).map(([label, st]) => (
              <div key={st.featureId} className="intel-status-row">
                <div className="intel-status-row-main">
                  <strong>{label}</strong>
                  <span className={`mini-pill ${toneToPill(st.tone)}`}>{st.label}</span>
                  {(!st.enabled || !st.available) && st.hasHistoricalResults && (
                    <span className="mono-meta">Last run: {st.resultStatus.replace(/_/g, ' ')}</span>
                  )}
                </div>
                <span className="mono-meta">
                  {st.enabled ? 'Enabled' : 'Disabled'} · {st.available ? 'Available' : 'Unavailable'}
                </span>
                {st.note && (
                  <span className={`mono-meta intel-status-row-note ${st.tone === 'error' ? 'intel-risk-line' : ''}`}>
                    {st.note}
                  </span>
                )}
              </div>
            ))}
          </div>

          {/* Compact Semantic Provider Status Panel (explicit trigger only; never auto-runs) */}
          <span className="stat-label intel-section-label">SEMANTIC ANALYSIS PROVIDER</span>
          <div className="intel-semantic-panel" role="region" aria-label="Semantic analysis provider status">
            <div className="intel-status-row-main">
              <strong>{semanticProviderDisplay.configuredProviderId ?? 'No provider selected'}</strong>
              <span className={`mini-pill ${toneToPill(semanticProviderDisplay.tone)}`}>
                {semanticProviderDisplay.badgeLabel}
              </span>
              <span className="mini-pill pill-muted">{semanticProviderDisplay.kindLabel}</span>
              <span className={`mini-pill ${toneToPill(semanticLifecycle.tone)}`}>
                {semanticLifecycle.label}
              </span>
              {semanticProviderDisplay.model && (
                <span className="mono-meta">model: {semanticProviderDisplay.model}</span>
              )}
              {semanticLifecycle.isTrustedRealEvidence ? (
                <span className="mini-pill pill-ready">Trusted evidence</span>
              ) : (
                <span className="mini-pill pill-muted">
                  {semanticLifecycle.isMockEvidence ? 'Mock / untrusted' : 'Real evidence unverified'}
                </span>
              )}
            </div>
            <div className="intel-actions-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!semanticRunGate.canRun}
                title={semanticRunGate.reason ?? 'Explicitly run semantic analysis on the current transcript'}
                onClick={() => void handleRunSemanticAnalysis()}
              >
                <SparkIcon size={14} />
                <span>{semanticBusy || semanticLifecycle.state === 'running' ? 'Running semantic…' : 'Run semantic analysis'}</span>
              </button>
              {semanticLifecycle.canCancel && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={semanticCancelInFlight}
                  onClick={() => void handleCancelSemanticAnalysis()}
                >
                  {semanticCancelInFlight ? 'Cancelling…' : 'Cancel'}
                </button>
              )}
              <button
                type="button"
                className="link-btn btn-xs"
                onClick={() => setTab('semantic')}
              >
                Inspect events ({semanticEvents.length})
              </button>
            </div>
            <div className="intel-semantic-meta">
              <div>{semanticProviderDisplay.privacyNotice}</div>
              <div>{semanticProviderDisplay.verificationNotice}</div>
              {(semanticProviderDisplay.supportedLanguages.length > 0 || semanticProviderDisplay.capabilities.length > 0) && (
                <div>
                  {semanticProviderDisplay.supportedLanguages.length > 0 && `Languages: ${semanticProviderDisplay.supportedLanguages.join(', ')}`}
                  {semanticProviderDisplay.supportedLanguages.length > 0 && semanticProviderDisplay.capabilities.length > 0 && ' · '}
                  {semanticProviderDisplay.capabilities.length > 0 && `Capabilities: ${semanticProviderDisplay.capabilities.join(', ')}`}
                </div>
              )}
            </div>
            {semanticProviderDisplay.missingPrerequisites.length > 0 && (
              <div className="mono-meta intel-risk-line">
                Missing: {semanticProviderDisplay.missingPrerequisites.join('; ')}
              </div>
            )}
            {semanticError && (
              <div className="edl-warning-row sev-error intel-banner" role="alert">
                <AlertIcon size={14} />
                <span>{semanticError}</span>
              </div>
            )}
            {semanticLifecycle.hasLastValid && semanticLifecycle.state !== 'complete' && (
              <div className="mono-meta">{semanticLifecycle.lastValidSummary}</div>
            )}
          </div>

          {/* Grounded Source Attribution & Sync Provenance Rows */}
          {sourceRows.length > 0 && (
            <>
              <span className="stat-label intel-section-label">ANALYZED SOURCES &amp; SYNC PROVENANCE</span>
              {intelligence?.visualAnalysis?.error && (
                <div className="edl-warning-row sev-warning intel-banner">
                  <AlertIcon size={14} />
                  <span>
                    Visual analysis {intelligence.visualAnalysis.status === 'partial' ? 'component warning (not necessarily all sources)' : 'error'}: {intelligence.visualAnalysis.error}
                  </span>
                </div>
              )}
              <div className="intel-status-list">
                {sourceRows.map(row => (
                  <div key={row.id} className="intel-status-row">
                    <div className="intel-status-row-main">
                      <span className="mini-pill pill-muted">{row.kind}</span>
                      <strong>{row.displayLabel}</strong>
                      <span className="mono-meta">#{row.streamIndex}</span>
                      {row.selectionReason && (
                        <span className="mono-meta">{row.selectionReason}</span>
                      )}
                      {row.offsetSeconds !== null && (
                        <span className="mono-meta">{row.offsetSeconds >= 0 ? `+${row.offsetSeconds.toFixed(3)}s` : `${row.offsetSeconds.toFixed(3)}s`}</span>
                      )}
                    </div>
                    <span
                      className={`mini-pill ${toneToPill(row.provenance.tone)}`}
                      title={row.provenance.detail}
                    >
                      {row.provenance.label}
                    </span>
                    <span className="mono-meta intel-status-row-note">
                      {row.provenance.detail}
                      {row.kind === 'audio' && row.error ? ` · ${row.error}` : ''}
                      {row.stale && row.staleReason ? ` · Stale: ${row.staleReason}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="intel-sources-grid">
            <div className="intel-source-card">
              <span className="stat-label">PROJECT</span>
              <strong>{overview.projectName}</strong>
              <span className="mono-meta">EDL: {edl ? `v${edl.version} (#${edl.edlHash}) · ${edl.approval.status}` : 'None'}</span>
            </div>
            <div className="intel-source-card">
              <span className="stat-label">AUDIO SOURCE</span>
              <strong>{overview.audioSourceLabel ?? 'Not analyzed'}</strong>
              <span className="mono-meta">
                {intelligence?.model ? `${intelligence.model.engine} · ${intelligence.model.file}` : 'No transcription model run yet'}
              </span>
            </div>
            <div className="intel-source-card">
              <span className="stat-label">VISUAL SOURCES</span>
              <strong>{overview.visualSourceCount > 0 ? `${overview.visualSourceCount} analyzed` : 'Not analyzed'}</strong>
              <span className="mono-meta">
                {intelligence?.visualAnalysis
                  ? `${overview.sceneCount} scene changes · ${overview.freezeCount} freezes · ${overview.blackCount} blacks`
                  : 'Run visual analysis for FFmpeg detections'}
              </span>
            </div>
          </div>
          <p className="mono-meta intel-footnote">
            Intelligence results are informational and never auto-apply edits or approve quality.
            {!previewVideoUrl && (
              <>
                {' '}Timestamp seeking activates automatically once a rendered deliverable exists.{' '}
                <button type="button" className="link-btn" onClick={onGoToDeliverables}>Open Deliverables</button>
              </>
            )}
          </p>
        </section>
      ) : tab === 'transcript' ? (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <h2>Transcript Review</h2>
              {intelligence?.transcription && (
                <span className="mono-meta">
                  {intelligence.transcription.wordTimestampsSupported ? 'Word timestamps' : 'Segment-level timestamps'}
                </span>
              )}
            </div>
            <div className="intel-actions-row">
              {whisperFeature && (
                <>
                  <span className={`mini-pill ${whisperFeature.ready ? 'pill-selected' : 'pill-muted'}`}>
                    Whisper transcription: {whisperFeature.status.replace(/_/g, ' ')}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={busyAction || isJobRunning}
                    onClick={() => void handleToggleFeature('whisper-transcription', !whisperFeature.enabled, 'Whisper transcription')}
                  >
                    {whisperFeature.enabled ? 'Disable Whisper transcription' : 'Enable Whisper transcription'}
                  </button>
                </>
              )}
              <input
                type="search"
                className="source-label-input"
                placeholder="Search transcript…"
                value={transcriptQuery}
                onChange={e => setTranscriptQuery(e.target.value)}
              />
            </div>
          </div>

          {whisperFeature && !whisperFeature.enabled && (
            <div className="intel-notice-banner">
              <AlertIcon size={14} />
              <span>
                Whisper transcription is disabled for this project. New transcription runs will be skipped.
                {overview.transcriptAvailable
                  ? ' Showing previously generated transcript (read-only).'
                  : ' No previously generated transcript exists.'}
              </span>
            </div>
          )}
          {whisperFeature && whisperFeature.enabled && !whisperFeature.available && (
            <div className="sync-stale-banner">
              <AlertIcon size={14} />
              <span>{whisperFeature.reason} Toggling this feature does not download or install the model.</span>
            </div>
          )}
          {intelligence?.stale && (
            <div className="sync-stale-banner">
              <AlertIcon size={14} />
              <span>Transcript may be stale: {intelligence.staleReason || 'Audio source metadata changed.'}</span>
            </div>
          )}
          {intelligence?.transcription?.status === 'failed' && intelligence.transcription.error && (
            <div className="edl-warning-row sev-error intel-banner">
              <AlertIcon size={14} />
              <span>Last transcription run failed: {intelligence.transcription.error}</span>
            </div>
          )}
          {intelligence?.audioSource && (
            <p className="mono-meta intel-footnote">
              Source: {intelligence.audioSource.sourceLabel || `${intelligence.audioSource.mediaName} #${intelligence.audioSource.streamIndex}`} · Sync: {audioProvenance.label}
              {audioProvenance.state === 'inherited_same_source' ? ` (${audioProvenance.detail})` : ''}
            </p>
          )}

          {!overview.transcriptAvailable ? (
            <div className="empty-state">
              <AudioIcon size={24} className="empty-icon-svg" />
              <h3>{whisperFeature && !whisperFeature.enabled ? 'Whisper transcription disabled' : 'No transcript available'}</h3>
              <p>
                {whisperFeature && !whisperFeature.enabled
                  ? 'Re-enable Whisper transcription to run local speech-to-text transcription.'
                  : 'Run audio analysis from the Overview tab to transcribe the primary audio stream locally.'}
              </p>
            </div>
          ) : filteredTranscript.length === 0 ? (
            <p className="mono-meta">No transcript segments match “{transcriptQuery}”.</p>
          ) : (
            <div className="intel-list">
              {filteredTranscript.map(seg => {
                const seekAt = seg.timelineStartSeconds ?? seg.sourceStartSeconds;
                return (
                  <div key={seg.id} className="intel-row">
                    <button
                      type="button"
                      className="intel-ts-btn"
                      onClick={() => handleSeek(seekAt)}
                      title={previewVideoUrl ? 'Seek preview video to this timestamp' : 'No rendered deliverable to seek yet'}
                    >
                      {fmtTimecode(seekAt)}
                    </button>
                    <div className="intel-row-body">
                      <p>{seg.text}</p>
                      <span className="mono-meta">
                        Source: {intelligence?.audioSource?.sourceLabel || intelligence?.audioSource?.mediaName || seg.sourceId} · src {fmtTimecode(seg.sourceStartSeconds)}→{fmtTimecode(seg.sourceEndSeconds)}
                        {seg.timelineStartSeconds !== null ? ` · tl ${fmtTimecode(seg.timelineStartSeconds)}` : ' · unaligned'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : tab === 'visual' ? (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <h2>Visual Intelligence</h2>
              <span className="mono-meta">Deterministic FFmpeg detections (scdet, freezedetect, blackdetect)</span>
            </div>
            {visualFeature && (
              <div className="intel-actions-row">
                <span className={`mini-pill ${visualFeature.ready ? 'pill-selected' : 'pill-muted'}`}>
                  Visual analysis: {visualFeature.status.replace(/_/g, ' ')}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={busyAction || isJobRunning}
                  onClick={() => void handleToggleFeature('visual-analysis', !visualFeature.enabled, 'Visual analysis')}
                >
                  {visualFeature.enabled ? 'Disable visual analysis' : 'Enable visual analysis'}
                </button>
              </div>
            )}
          </div>

          {visualFeature && !visualFeature.enabled && (
            <div className="intel-notice-banner">
              <AlertIcon size={14} />
              <span>
                Visual analysis is disabled for this project. New visual scans will be skipped.
                {overview.visualAvailable
                  ? ' Showing previously generated results (read-only).'
                  : ' No previously generated visual analysis exists.'}
              </span>
            </div>
          )}
          {visualFeature && visualFeature.enabled && !visualFeature.available && (
            <div className="sync-stale-banner">
              <AlertIcon size={14} />
              <span>{visualFeature.reason}</span>
            </div>
          )}
          {intelligence?.visualAnalysis?.stale && (
            <div className="sync-stale-banner">
              <AlertIcon size={14} />
              <span>Visual analysis may be stale: {intelligence.visualAnalysis.staleReason || 'Video source metadata changed.'}</span>
            </div>
          )}
          {intelligence?.visualAnalysis?.error && (
            <div className="edl-warning-row sev-warning intel-banner">
              <AlertIcon size={14} />
              <span>
                Visual analysis {intelligence.visualAnalysis.status === 'partial' ? 'component warning (not necessarily all sources)' : 'error'}: {intelligence.visualAnalysis.error}
              </span>
            </div>
          )}

          {!overview.visualAvailable ? (
            <div className="empty-state">
              <FilmIcon size={24} className="empty-icon-svg" />
              <h3>{visualFeature && !visualFeature.enabled ? 'Visual analysis disabled' : 'No visual analysis available'}</h3>
              <p>
                {visualFeature && !visualFeature.enabled
                  ? 'Re-enable visual analysis to run new scene, freeze, and black-frame detections.'
                  : 'Run visual analysis from the Overview tab to detect scene changes, freezes, and black frames.'}
              </p>
            </div>
          ) : (
            <div className="intel-list">
              {(intelligence?.visualAnalysis?.events ?? []).map(ev => {
                const seekAt = ev.timelineStartSeconds ?? ev.sourceStartSeconds;
                return (
                  <div key={ev.id} className="intel-row">
                    <button type="button" className="intel-ts-btn" onClick={() => handleSeek(seekAt)}>
                      {fmtTimecode(seekAt)}
                    </button>
                    <div className="intel-row-body">
                      <div className="edl-seg-title">
                        <span className={`mini-pill ${ev.type === 'black_frame' ? 'pill-warn' : 'pill-selected'}`}>
                          {ev.type.replace('_', ' ')}
                        </span>
                        <strong>{ev.id}</strong>
                        <span className="mono-meta">{ev.detectionMethod}</span>
                        {ev.score !== null && <span className="mono-meta">score {ev.score}</span>}
                      </div>
                      <span className="mono-meta">
                        src {fmtTimecode(ev.sourceStartSeconds)}→{fmtTimecode(ev.sourceEndSeconds)} ({ev.durationSeconds.toFixed(2)}s) · stream #{ev.streamIndex}
                        {ev.timelineStartSeconds !== null ? ` · tl ${fmtTimecode(ev.timelineStartSeconds)}` : ' · unaligned'}
                      </span>
                    </div>
                  </div>
                );
              })}

              {presenterSpans.length > 0 && (
                <div className="intel-subsection">
                  <h3>EDL Presenter Visibility Spans</h3>
                  {presenterSpans.map(seg => {
                    const presProv = formatSyncProvenanceLabel(seg.presenter?.verificationState ?? null);
                    return (
                      <div key={seg.id} className="intel-row">
                        <button type="button" className="intel-ts-btn" onClick={() => handleSeek(seg.timelineIn)}>
                          {fmtTimecode(seg.timelineIn)}
                        </button>
                        <div className="intel-row-body">
                          <strong>{seg.presenter?.sourceLabel || seg.presenter?.mediaName}</strong>
                          <span className="mono-meta" title={presProv.detail}>
                            {seg.id} · {fmtTimecode(seg.timelineIn)}→{fmtTimecode(seg.timelineOut)} · sync: {presProv.label}
                            {presProv.state === 'inherited_same_source' ? ` (${presProv.detail})` : ''}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      ) : tab === 'audio' ? (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <h2>Audio Intelligence</h2>
              <span className="mono-meta">
                Measured silence/speech intervals · Sync: {audioProvenance.label}
              </span>
            </div>
            {silenceFeature && (
              <div className="intel-actions-row">
                <span className={`mini-pill ${silenceFeature.ready ? 'pill-selected' : 'pill-muted'}`}>
                  Silence detection: {silenceFeature.status.replace(/_/g, ' ')}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={busyAction || isJobRunning}
                  onClick={() => void handleToggleFeature('silence-detection', !silenceFeature.enabled, 'Silence detection')}
                >
                  {silenceFeature.enabled ? 'Disable silence detection' : 'Enable silence detection'}
                </button>
              </div>
            )}
          </div>

          {silenceFeature && !silenceFeature.enabled && (
            <div className="intel-notice-banner">
              <AlertIcon size={14} />
              <span>
                Silence detection is disabled for this project. New silence scans will be skipped.
                {(intelligence?.silence?.pauses?.length ?? 0) > 0
                  ? ' Showing previously generated results (read-only).'
                  : ' No previously generated silence results exist.'}
              </span>
            </div>
          )}
          {silenceFeature && silenceFeature.enabled && !silenceFeature.available && (
            <div className="sync-stale-banner">
              <AlertIcon size={14} />
              <span>{silenceFeature.reason}</span>
            </div>
          )}
          {intelligence?.stale && (
            <div className="sync-stale-banner">
              <AlertIcon size={14} />
              <span>Audio intelligence may be stale: {intelligence.staleReason || 'Audio source metadata changed.'}</span>
            </div>
          )}
          {intelligence?.silence?.status === 'failed' && intelligence.silence.error && (
            <div className="edl-warning-row sev-error intel-banner">
              <AlertIcon size={14} />
              <span>Last silence detection run failed: {intelligence.silence.error}</span>
            </div>
          )}

          {!overview.audioAvailable ? (
            <div className="empty-state">
              <AudioIcon size={24} className="empty-icon-svg" />
              <h3>{silenceFeature && !silenceFeature.enabled ? 'Silence detection disabled' : 'No audio analysis available'}</h3>
              <p>
                {silenceFeature && !silenceFeature.enabled
                  ? 'Re-enable silence detection to run a new FFmpeg silencedetect scan.'
                  : 'Run audio analysis from the Overview tab to inspect pauses, speech activity, and audio discontinuities.'}
              </p>
            </div>
          ) : (
            <div className="intel-list">
              <p className="mono-meta">
                Loudness measurements: not stored during audio intelligence runs (measured during final FFmpeg rendering when enabled).
              </p>
              {mutedSegments.map(seg => (
                <div key={seg.id} className="intel-row">
                  <button type="button" className="intel-ts-btn" onClick={() => handleSeek(seg.timelineIn)}>
                    {fmtTimecode(seg.timelineIn)}
                  </button>
                  <div className="intel-row-body">
                    <div className="edl-seg-title">
                      <span className="mini-pill pill-warn">discontinuity</span>
                      <strong>Muted/missing audio in {seg.id}</strong>
                    </div>
                    <span className="mono-meta">{fmtTimecode(seg.timelineIn)}→{fmtTimecode(seg.timelineOut)}</span>
                  </div>
                </div>
              ))}
              {(intelligence?.silence?.pauses ?? []).map(p => {
                const seekAt = p.timelineStartSeconds ?? p.sourceStartSeconds;
                return (
                  <div key={p.id} className="intel-row">
                    <button type="button" className="intel-ts-btn" onClick={() => handleSeek(seekAt)}>
                      {fmtTimecode(seekAt)}
                    </button>
                    <div className="intel-row-body">
                      <div className="edl-seg-title">
                        <span className="mini-pill pill-muted">pause</span>
                        <strong>{p.durationSeconds.toFixed(2)}s silence</strong>
                        <span className="mono-meta">measured (silencedetect)</span>
                      </div>
                      <span className="mono-meta">
                        src {fmtTimecode(p.sourceStartSeconds)}→{fmtTimecode(p.sourceEndSeconds)}
                        {p.timelineStartSeconds !== null ? ` · tl ${fmtTimecode(p.timelineStartSeconds)}` : ' · unaligned'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : tab === 'semantic' ? (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <h2>Semantic Events</h2>
              <span className={`mini-pill ${toneToPill(semanticLifecycle.tone)}`}>
                {semanticLifecycle.label}
              </span>
              {semanticLifecycle.isTrustedRealEvidence ? (
                <span className="mini-pill pill-ready">Trusted real evidence</span>
              ) : (
                <span className="mini-pill pill-muted">
                  {semanticLifecycle.isMockEvidence ? 'Mock / test only' : 'Unverified / advisory'}
                </span>
              )}
            </div>
            <div className="intel-actions-row">
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={!semanticRunGate.canRun}
                title={semanticRunGate.reason ?? 'Explicitly run semantic analysis on the current transcript'}
                onClick={() => void handleRunSemanticAnalysis()}
              >
                <SparkIcon size={13} />
                <span>{semanticBusy || semanticLifecycle.state === 'running' ? 'Running…' : 'Run semantic analysis'}</span>
              </button>
              {semanticLifecycle.canCancel && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={semanticCancelInFlight}
                  onClick={() => void handleCancelSemanticAnalysis()}
                >
                  {semanticCancelInFlight ? 'Cancelling…' : 'Cancel'}
                </button>
              )}
            </div>
          </div>

          <div className="intel-semantic-panel">
            <div className="mono-meta">
              <strong>Provider:</strong> {semanticProviderDisplay.configuredProviderId ?? 'None'} ({semanticProviderDisplay.kindLabel})
              {semanticProviderDisplay.model ? ` · model: ${semanticProviderDisplay.model}` : ''}
              {' · '}
              <strong>External transfer:</strong> {semanticProviderDisplay.externalDataTransfer ? (semanticProviderDisplay.externalConsentGranted ? 'Yes (backend consent granted)' : 'Blocked (consent required)') : 'No (local boundary)'}
              {' · '}
              <strong>Guarantees:</strong> evidence only · autoApply: false · manual run required
            </div>
            <div className="mono-meta">{semanticLifecycle.summary}</div>
            {semanticLifecycle.actionHint && (
              <div className="mono-meta">{semanticLifecycle.actionHint}</div>
            )}
            {semanticLifecycle.changedComponents.length > 0 && (
              <div className="mono-meta intel-risk-line">
                Changed since last run: {semanticLifecycle.changedComponents.join(', ')}
              </div>
            )}
            {semanticLifecycle.errorDetail && (
              <div className="mono-meta intel-risk-line">Detail: {semanticLifecycle.errorDetail}</div>
            )}
            {semanticLifecycle.hasLastValid && semanticLifecycle.state !== 'complete' && (
              <div className="mono-meta">{semanticLifecycle.lastValidSummary}</div>
            )}
            {semanticError && (
              <div className="edl-warning-row sev-error intel-banner" role="alert">
                <AlertIcon size={14} />
                <span>{semanticError}</span>
              </div>
            )}
          </div>

          <div className="intel-filters" role="group" aria-label="Filter semantic events by classification">
            {([
              ['all', `All (${semanticEvents.length})`],
              ['preserve', `Protective (${semanticEvents.filter(e => e.classification === 'preserve').length})`],
              ['review', `Review only (${semanticEvents.filter(e => e.classification === 'review').length})`],
              ['candidate_trim', `Trim candidates (${semanticEvents.filter(e => e.classification === 'candidate_trim').length})`],
              ['uncertain', `Uncertain (${semanticEvents.filter(e => e.classification === 'uncertain').length})`]
            ] as const).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={`btn btn-xs ${semanticFilter === val ? 'btn-primary' : 'btn-secondary'}`}
                aria-pressed={semanticFilter === val}
                onClick={() => setSemanticFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>

          {semanticEvents.length === 0 ? (
            <div className="empty-state">
              <SparkIcon size={24} className="empty-icon-svg" />
              <h3>{semanticLifecycle.label}</h3>
              <p>{semanticRunGate.reason ?? semanticLifecycle.summary}</p>
            </div>
          ) : filteredSemanticEvents.length === 0 ? (
            <p className="mono-meta">No semantic events match the selected filter.</p>
          ) : (
            <div className="intel-list">
              {filteredSemanticEvents.map(ev => {
                const cls = formatSemanticClassification(ev.classification);
                const times = formatSemanticEventTimes(ev);
                const confLabel = formatSemanticConfidenceLabel(ev.confidence);
                const isExpanded = expandedSemanticEventId === ev.id;
                const detailId = `sem-ev-detail-${ev.id}`;
                const isMockEv = ev.provenance?.providerKind === 'mock';
                return (
                  <article key={ev.id} className={`intel-rec-card ${ev.stale ? 'is-stale' : ''}`}>
                    <div className="intel-rec-head">
                      <div className="intel-status-row-main">
                        <span className={`mini-pill ${toneToPill(cls.tone)}`}>{cls.label}</span>
                        <strong>{formatSemanticEventTypeLabel(ev.eventType)}</strong>
                        {isMockEv && <span className="mini-pill pill-warn">Mock / test</span>}
                        <span className="mini-pill pill-muted">conf: {confLabel}</span>
                      </div>
                      <div className="intel-rec-badges">
                        <span className="mono-meta">{times.sourceLabel}</span>
                        {times.hasValidTimelineJump && times.jumpSeconds !== null ? (
                          <button
                            type="button"
                            className="intel-ts-btn"
                            onClick={() => handleSeek(times.jumpSeconds)}
                            title={previewVideoUrl ? 'Seek preview video to canonical timeline position' : 'Canonical timeline timestamp'}
                          >
                            {times.timelineLabel}
                          </button>
                        ) : (
                          <span className="mini-pill pill-muted">{times.timelineLabel}</span>
                        )}
                      </div>
                    </div>
                    <p className="intel-rec-desc">{ev.explanation}</p>
                    <div className="intel-rec-foot">
                      <span className="mono-meta">
                        Source: {ev.sourceId ?? '—'}{ev.streamId ? ` / ${ev.streamId}` : ''} · suggested: {ev.suggestedAction.actionType} · review only · autoApply: false
                      </span>
                      <div className="intel-actions-row">
                        {times.hasValidTimelineJump && times.jumpSeconds !== null && onInspectEdlRange && edl && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs"
                            onClick={() =>
                              onInspectEdlRange({
                                startSeconds: times.jumpSeconds!,
                                endSeconds: ev.timelineEndSeconds ?? times.jumpSeconds!,
                                label: formatSemanticEventTypeLabel(ev.eventType),
                                source: 'recommendation',
                                refId: ev.id
                              })
                            }
                          >
                            Inspect on EDL
                          </button>
                        )}
                        <button
                          type="button"
                          className="link-btn btn-xs"
                          aria-expanded={isExpanded}
                          aria-controls={detailId}
                          onClick={() => setExpandedSemanticEventId(isExpanded ? null : ev.id)}
                        >
                          {isExpanded ? 'Hide evidence' : 'Inspect evidence & provenance'}
                        </button>
                      </div>
                    </div>
                    {isExpanded && (
                      <div id={detailId} className="intel-evidence-box">
                        {ev.transcriptRefs.length > 0 && (
                          <div className="intel-ev-group">
                            <div className="intel-ev-heading">Transcript references</div>
                            {ev.transcriptRefs.map((ref, idx) => (
                              <div key={idx} className="mono-meta">
                                [{ref.segmentId}] {ref.excerpt ? `“${ref.excerpt}”` : '(no excerpt)'}
                              </div>
                            ))}
                          </div>
                        )}
                        {ev.hypotheses.length > 0 && (
                          <div className="intel-ev-group">
                            <div className="intel-ev-heading">Hypotheses</div>
                            {ev.hypotheses.map((h, idx) => (
                              <div key={idx} className="mono-meta">• {h.label}: {h.explanation}</div>
                            ))}
                          </div>
                        )}
                        {ev.uncertaintyReasons.length > 0 && (
                          <div className="intel-ev-group">
                            <div className="intel-ev-heading">Uncertainty</div>
                            {ev.uncertaintyReasons.map((u, idx) => (
                              <div key={idx} className="mono-meta intel-risk-line">• {u}</div>
                            ))}
                          </div>
                        )}
                        {ev.relatedEvents.length > 0 && (
                          <div className="mono-meta">
                            Related events: {ev.relatedEvents.map(r => `${r.relation} → ${r.eventId}`).join(', ')}
                          </div>
                        )}
                        <div className="mono-meta">
                          Provenance: {ev.provenance.providerId} ({ev.provenance.providerKind}
                          {ev.provenance.model ? ` · ${ev.provenance.model}` : ''}) · run {ev.provenance.analysisRunId.slice(0, 8)} · lang: {ev.provenance.transcriptLanguageCompatibility} · conf basis: {ev.confidence.basis}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : tab === 'recommendations' ? (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <h2>Editing Recommendations</h2>
              <span className="mono-meta">{filteredRecs.length} shown · Advisory review only — never modifies the active EDL</span>
            </div>
            <div className="intel-actions-row">
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                disabled={busyAction || !recStatus?.enabled || !intelligence}
                onClick={() => void handleGenerateRecommendations()}
              >
                Regenerate
              </button>
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={busyAction || selectedRecIds.size === 0 || !edl}
                onClick={() => void handleCreateProposal()}
              >
                Create Proposed EDL ({selectedRecIds.size})
              </button>
            </div>
          </div>

          <div className="intel-filters">
            <select value={catFilter} onChange={e => setCatFilter(e.target.value)} aria-label="Filter by category">
              <option value="all">All categories</option>
              <option value="pacing">pacing</option>
              <option value="audio">audio</option>
              <option value="visual">visual</option>
              <option value="presentation">presentation</option>
              <option value="timeline_sync">timeline_sync</option>
            </select>
            <select value={sevFilter} onChange={e => setSevFilter(e.target.value)} aria-label="Filter by severity">
              <option value="all">All severities</option>
              <option value="high">high</option>
              <option value="medium">medium</option>
              <option value="low">low</option>
              <option value="info">info</option>
            </select>
            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} aria-label="Filter by status">
              <option value="all">All statuses</option>
              <option value="pending">pending</option>
              <option value="reviewed">reviewed</option>
              <option value="dismissed">dismissed</option>
            </select>
            <select value={kindFilter} onChange={e => setKindFilter(e.target.value)} aria-label="Filter by finding classification">
              <option value="all">All classifications</option>
              <option value="verified">verified</option>
              <option value="inferred">inferred</option>
              <option value="requires_review">requires_review</option>
            </select>
          </div>

          {upstreamSemanticBadge && (
            <div className={`intel-semantic-banner tone-${upstreamSemanticBadge.tone}`} role="status">
              <SparkIcon size={14} />
              <span>
                <strong>{upstreamSemanticBadge.label}</strong> — {upstreamSemanticBadge.detail}
              </span>
            </div>
          )}

          {recUpstreamStatus && (recUpstreamStatus.stale || recUpstreamStatus.partial || recUpstreamStatus.warnings.length > 0) && (() => {
            const flags = [
              recUpstreamStatus.stale ? 'stale' : null,
              recUpstreamStatus.partial ? 'partial/incomplete' : null
            ].filter(Boolean);
            return (
              <div className="sync-stale-banner" role="status">
                <AlertIcon size={14} />
                <span>
                  Upstream analysis warning{flags.length > 0 ? ` (${flags.join(', ')})` : ''}:{' '}
                  {recUpstreamStatus.warnings.length > 0 ? recUpstreamStatus.warnings.join(' · ') : 'Review upstream audio/visual status before acting on recommendations.'}
                </span>
              </div>
            );
          })()}

          {!recStatus?.enabled ? (
            <div className="empty-state">
              <AlertIcon size={24} className="empty-icon-svg" />
              <h3>Recommendations feature flag disabled</h3>
              <p>
                Start the local server with <code>FRAMEPILOT_RECOMMENDATIONS=1</code> to generate and review recommendations.
                {(recStatus?.savedCount ?? 0) > 0
                  ? ` Previously saved recommendations remain preserved on disk (${recStatus!.savedCount} saved).`
                  : ''}
              </p>
            </div>
          ) : filteredRecs.length === 0 ? (
            <div className="empty-state">
              <SparkIcon size={24} className="empty-icon-svg" />
              <h3>No matching recommendations</h3>
              {recommendations.length === 0 && noRecReasons.length > 0 ? (
                <ul className="intel-no-rec-list">
                  {noRecReasons.map((reason, idx) => (
                    <li key={idx}>{reason}</li>
                  ))}
                </ul>
              ) : (
                <p>Run audio/visual intelligence and click <strong>Generate recommendations</strong> to analyze findings.</p>
              )}
            </div>
          ) : (
            <div className="intel-list">
              {filteredRecs.map(rec => {
                const selected = selectedRecIds.has(rec.id);
                const expanded = expandedEvidenceId === rec.id;
                const execInfo = formatExecutionModeLabel(rec);
                const safetyTags = summarizeRecommendationSafety(rec);
                const linkedProposals = findProposalsForRecommendation(proposals, rec.id);
                const matchingSegments = findMatchingEdlSegments(edl, rec.startTime, rec.endTime);
                const isRecFocused = highlightedRecId === rec.id;
                return (
                  <article key={rec.id} className={`intel-rec-card ${selected ? 'is-selected' : ''} ${isRecFocused ? 'is-focused' : ''}`}>
                    <div className="intel-rec-head">
                      <label className="intel-rec-select">
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={rec.actionSupported === false}
                          onChange={() => {
                            setSelectedRecIds(prev => {
                              const next = new Set(prev);
                              if (next.has(rec.id)) next.delete(rec.id);
                              else next.add(rec.id);
                              return next;
                            });
                          }}
                        />
                        <strong>{rec.title}</strong>
                      </label>
                      <div className="intel-rec-badges">
                        {rec.ranking && (
                          <span
                            className="mini-pill pill-muted"
                            title={rec.ranking.meaning}
                          >
                            priority {rec.ranking.priorityIndex} ({rec.ranking.tier})
                          </span>
                        )}
                        <span className="mini-pill pill-selected">{rec.category}</span>
                        <span className={`mini-pill ${rec.severity === 'high' ? 'pill-warn' : 'pill-muted'}`}>{rec.severity}</span>
                        <span className="mini-pill pill-muted">{rec.findingKind}</span>
                        <span className={`mini-pill ${execInfo.tone === 'supported' ? 'pill-selected' : execInfo.tone === 'unsupported' ? 'pill-warn' : 'pill-muted'}`}>
                          {execInfo.label}
                        </span>
                        <span className="mini-pill pill-muted" title={`Confidence basis: ${rec.confidence.basis}`}>
                          conf: {rec.confidence.score !== null ? `${Math.round(rec.confidence.score * 100)}%` : rec.confidence.level}
                        </span>
                        {linkedProposals.length > 0 && (() => {
                          const latest = linkedProposals[0];
                          const latestSafety = getProposalSafetyState(latest, currentEdlHash, currentEdlVersion);
                          const badge = formatProposalStatusBadge(latest, latestSafety);
                          return (
                            <button
                              type="button"
                              className={`mini-pill ${badge.isStale || latest.status === 'rejected' ? 'pill-warn' : 'pill-selected'}`}
                              title={`Jump to proposal ${latest.proposalId.slice(0, 8)}`}
                              onClick={() => {
                                setHighlightedProposalId(latest.proposalId);
                                setTab('proposals');
                              }}
                            >
                              Proposal: {badge.label}
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          className="intel-ts-btn"
                          onClick={() => handleSeek(rec.startTime)}
                        >
                          {fmtTimecode(rec.startTime)}→{fmtTimecode(rec.endTime)}
                        </button>
                      </div>
                    </div>
                    <p className="intel-rec-desc">{rec.description}</p>
                    <p className="mono-meta">Why: {rec.rationale}</p>
                    {rec.expectedEffect && (
                      <p className="mono-meta">Expected effect: {rec.expectedEffect}</p>
                    )}
                    {safetyTags.length > 0 && (
                      <div className="intel-rec-badges">
                        {safetyTags.map((tag, idx) => (
                          <span key={idx} className={`mini-pill ${tag.includes('conflict') || tag.includes('unsafe') || tag.includes('Unmapped') || tag.includes('Outside') ? 'pill-warn' : 'pill-muted'}`}>
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                    {(() => {
                      const semBadges = summarizeSemanticRecommendationBadges(rec);
                      if (semBadges.length === 0) return null;
                      return (
                        <div className="intel-rec-badges">
                          {semBadges.map((b, idx) => (
                            <span key={idx} className={`mini-pill ${toneToPill(b.tone)}`} title={b.title}>
                              {b.label}
                            </span>
                          ))}
                        </div>
                      );
                    })()}
                    {rec.semanticProtection?.blocked && (
                      <p className="mono-meta intel-risk-line">
                        Semantic protection ({rec.semanticProtection.code}): {rec.semanticProtection.reason}
                      </p>
                    )}
                    {rec.risks && rec.risks.length > 0 && (
                      <p className="mono-meta intel-risk-line">Risk / caution: {rec.risks.join(' · ')}</p>
                    )}
                    {rec.reviewGuidance && (
                      <p className="mono-meta">Review guidance: {rec.reviewGuidance}</p>
                    )}
                    <div className="intel-rec-foot">
                      <span className="mono-meta">
                        ID: {rec.id} · status: {rec.status}
                        {rec.timeMapping ? ` · map: ${rec.timeMapping.status}` : ''}
                        {' '}· autoApply: false
                      </span>
                      <div className="intel-actions-row">
                        {onInspectEdlRange && edl && rec.startTime !== null && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs"
                            title={
                              matchingSegments.length > 0
                                ? `Inspect on EDL Plan (${matchingSegments.map(s => s.id).join(', ')})`
                                : 'Open EDL Plan at this range'
                            }
                            onClick={() =>
                              onInspectEdlRange({
                                startSeconds: rec.startTime!,
                                endSeconds: rec.endTime ?? rec.startTime!,
                                label: rec.title,
                                source: 'recommendation',
                                refId: rec.id
                              })
                            }
                          >
                            Inspect on EDL{matchingSegments.length > 0 ? ` (${matchingSegments.length})` : ''}
                          </button>
                        )}
                        {rec.status !== 'reviewed' && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={recBusyId === rec.id || busyAction}
                            onClick={() => void handleUpdateRecStatus(rec, 'reviewed')}
                          >
                            {recBusyId === rec.id ? 'Saving…' : 'Mark reviewed'}
                          </button>
                        )}
                        {rec.status !== 'dismissed' && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={recBusyId === rec.id || busyAction}
                            onClick={() => void handleUpdateRecStatus(rec, 'dismissed')}
                          >
                            {recBusyId === rec.id ? 'Saving…' : 'Dismiss'}
                          </button>
                        )}
                        {rec.status !== 'pending' && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={recBusyId === rec.id || busyAction}
                            onClick={() => void handleUpdateRecStatus(rec, 'pending')}
                          >
                            {recBusyId === rec.id ? 'Saving…' : 'Reopen'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="link-btn btn-xs"
                          onClick={() => setExpandedEvidenceId(expanded ? null : rec.id)}
                        >
                          {expanded ? 'Hide details' : `Inspect evidence & conflicts (${rec.evidence.length}${rec.conflictsWith?.length ? `, ${rec.conflictsWith.length} conflict` : ''})`}
                        </button>
                      </div>
                    </div>
                    {expanded && (
                      <div className="intel-evidence-box">
                        {rec.evidence.map((ev, idx) => (
                          <div key={idx} className="mono-meta">
                            [{ev.kind}] {ev.refId}: {ev.detail}
                            {ev.sourceStartSeconds !== null ? ` (src ${fmtTimecode(ev.sourceStartSeconds)})` : ''}
                          </div>
                        ))}
                        {rec.timeMapping && (
                          <div className="mono-meta">[timeMapping] {rec.timeMapping.status}: {rec.timeMapping.note}</div>
                        )}
                        {rec.conflictsWith && rec.conflictsWith.length > 0 && (
                          <div className="intel-conflict-list">
                            {rec.conflictsWith.map((c, idx) => (
                              <div key={idx} className="mono-meta intel-risk-line">
                                [conflict:{c.kind}] {c.recId}: {c.detail}
                              </div>
                            ))}
                          </div>
                        )}
                        {rec.ranking && (
                          <div className="mono-meta">
                            [ranking] {rec.ranking.priorityIndex}/100 ({rec.ranking.tier}) — {rec.ranking.factors.map(f => `${f.factor} ${f.delta >= 0 ? '+' : ''}${f.delta}`).join(', ')}
                          </div>
                        )}
                        {rec.semanticProvenance && (
                          <div className="intel-conflict-list">
                            <div className="mono-meta">
                              [semantic] {formatSemanticEventTypeLabel(rec.semanticProvenance.eventType)} · {rec.semanticProvenance.isMock ? 'MOCK/UNTRUSTED' : rec.semanticProvenance.providerKind ?? 'provider'}
                              {rec.semanticProvenance.analysisRunId ? ` · run ${rec.semanticProvenance.analysisRunId.slice(0, 8)}` : ''}
                              {' · '}map: {rec.semanticProvenance.timeMappingStatus}
                            </div>
                            {rec.semanticProvenance.hypotheses.map((h, idx) => (
                              <div key={`h-${idx}`} className="mono-meta">• hypothesis {h.label}: {h.explanation}</div>
                            ))}
                            {rec.semanticProvenance.uncertaintyReasons.map((u, idx) => (
                              <div key={`u-${idx}`} className="mono-meta intel-risk-line">• uncertainty: {u}</div>
                            ))}
                          </div>
                        )}
                        {rec.semanticProtection?.blocked && rec.semanticProtection.blockingEvents && rec.semanticProtection.blockingEvents.length > 0 && (
                          <div className="intel-conflict-list">
                            {rec.semanticProtection.blockingEvents.map((be, idx) => (
                              <div key={`bp-${idx}`} className="mono-meta intel-risk-line">
                                [semantic-block] {be.eventId ?? 'event'} ({be.eventType ?? be.classification ?? 'protective'}): {be.reason ?? rec.semanticProtection!.reason}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <ShieldCheckIcon size={16} className="accent-icon" />
              <h2>Proposed EDL Review</h2>
            </div>
            <span className="mono-meta">
              Current EDL: {edl ? `v${edl.version} (#${edl.edlHash})` : 'None'}
            </span>
          </div>
          <p className="mono-meta intel-workflow-hint">
            Separate steps: 1) Recommendation review (advisory) → 2) Proposal approval (bound to base EDL version &amp; hash) → 3) Apply (creates pending vN+1; never auto-approves).
          </p>

          {proposals.length === 0 ? (
            <div className="empty-state">
              <ShieldCheckIcon size={24} className="empty-icon-svg" />
              <h3>No proposals created yet</h3>
              <p>Select one or more recommendations and click <strong>Create Proposed EDL</strong> to review exact changes before applying.</p>
            </div>
          ) : (
            <div className="intel-list">
              {proposals.map(prop => {
                const safety = getProposalSafetyState(prop, currentEdlHash, currentEdlVersion);
                const statusBadge = formatProposalStatusBadge(prop, safety);
                const isPropFocused = highlightedProposalId === prop.proposalId;
                const baseVersionLabel =
                  typeof prop.baseEdl?.version === 'number' && Number.isInteger(prop.baseEdl.version) && prop.baseEdl.version >= 0
                    ? `v${prop.baseEdl.version}`
                    : 'v(missing)';
                return (
                  <article key={prop.proposalId} className={`intel-rec-card ${safety.isStale ? 'is-stale' : ''} ${isPropFocused ? 'is-focused' : ''}`}>
                    <div className="intel-rec-head">
                      <div>
                        <strong>Proposal {prop.proposalId.slice(0, 8)}</strong>
                        <span className="mono-meta">
                          {' '}· Base {baseVersionLabel} (#{prop.baseEdl.edlHash}) → Proposed v{prop.proposedEdl.version} (#{prop.proposedEdl.edlHash})
                        </span>
                      </div>
                      <span className={`state-tag ${statusBadge.tagClass}`}>
                        {statusBadge.label}
                      </span>
                    </div>

                    <p className="intel-rec-desc">Diff: {prop.diff.summary}</p>
                    {prop.diff.removedRanges && prop.diff.removedRanges.length > 0 && (
                      <p className="mono-meta">
                        Removed: {prop.diff.removedRanges.map(r => `${fmtTimecode(r.startSeconds)}→${fmtTimecode(r.endSeconds)} (-${r.durationSeconds.toFixed(2)}s)`).join(', ')}
                        {typeof prop.diff.totalDurationDeltaSeconds === 'number' && prop.diff.totalDurationDeltaSeconds < 0 && (
                          <> · Duration: {fmtTimecode((prop.proposedEdl.totalDurationSeconds ?? 0) - prop.diff.totalDurationDeltaSeconds)} → <strong>{fmtTimecode(prop.proposedEdl.totalDurationSeconds ?? 0)}</strong></>
                        )}
                        {(prop.diff.graphicsShiftedCount || prop.diff.captionsShiftedCount) ? (
                          <> · Rippled: {prop.diff.graphicsShiftedCount ?? 0} graphic(s), {prop.diff.captionsShiftedCount ?? 0} caption(s)</>
                        ) : null}
                      </p>
                    )}
                    {safety.reason && (
                      <p className="mono-meta">{safety.reason}</p>
                    )}
                    {prop.evidenceSnapshot?.warnings && prop.evidenceSnapshot.warnings.length > 0 && (
                      <div className="sync-stale-banner" role="status">
                        <AlertIcon size={14} />
                        <span>Evidence note: {prop.evidenceSnapshot.warnings.join(' · ')}</span>
                      </div>
                    )}

                    <div className="intel-evidence-box">
                      {prop.operations.map(op => {
                        const opStart = op.target?.timelineStartSeconds;
                        const opEnd = op.target?.timelineEndSeconds;
                        const opSegments = findMatchingEdlSegments(edl, opStart, opEnd);
                        return (
                        <div key={op.id} className="intel-proposal-op">
                          <div className="intel-proposal-op-head">
                            <strong>{op.actionType}</strong>
                            <span className="mono-meta">rec: <code>{op.recommendationId}</code></span>
                            {op.executionStatus && (
                              <span className={`mini-pill ${op.executionStatus === 'executable' ? 'pill-selected' : op.executionStatus === 'blocked' ? 'pill-warn' : ''}`}>
                                {op.executionStatus === 'executable'
                                  ? (op.actionType === 'trim_pause' || op.actionType === 'trim_freeze' ? 'Executable trim' : 'Executable edit')
                                  : op.executionStatus === 'blocked'
                                    ? 'Blocked'
                                    : 'Review only'}
                              </span>
                            )}
                            {op.visualActivityAssessment && (
                              <span className={`mini-pill ${op.visualActivityAssessment.trimEligible ? 'pill-selected' : 'pill-warn'}`}>
                                {op.visualActivityAssessment.classification.replace(/_/g, ' ')}
                              </span>
                            )}
                            {onInspectEdlRange && edl && typeof opStart === 'number' && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                onClick={() =>
                                  onInspectEdlRange({
                                    startSeconds: opStart,
                                    endSeconds: typeof opEnd === 'number' ? opEnd : opStart,
                                    label: `${op.actionType} (${op.recommendationId})`,
                                    source: 'proposal',
                                    refId: prop.proposalId
                                  })
                                }
                              >
                                Inspect on EDL{opSegments.length > 0 ? ` (${opSegments.map(s => s.id).join(', ')})` : ''}
                              </button>
                            )}
                          </div>
                          <div className="intel-proposal-op-line">{op.description}</div>
                          {op.executionStatus === 'blocked' && op.blockedReason && (
                            <div className="intel-proposal-op-line intel-risk-line">Blocked: {op.blockedReason}</div>
                          )}
                          {op.visualActivityAssessment?.reason && (
                            <div className="intel-proposal-op-line">
                              Visual activity: {op.visualActivityAssessment.reason}
                            </div>
                          )}
                          {(op.sourceRange?.sourceStartSeconds != null || op.confidence) && (
                            <div className="intel-proposal-op-line">
                              {op.sourceRange && op.sourceRange.sourceStartSeconds != null && (
                                <span>
                                  Source range: {fmtTimecode(op.sourceRange.sourceStartSeconds)}→{fmtTimecode(op.sourceRange.sourceEndSeconds)}
                                </span>
                              )}
                              {op.sourceRange?.sourceStartSeconds != null && op.confidence ? ' · ' : null}
                              {op.confidence && (
                                <span>
                                  Confidence: {op.confidence.score !== null ? `${Math.round(op.confidence.score * 100)}%` : op.confidence.level} ({op.confidence.basis})
                                </span>
                              )}
                            </div>
                          )}
                          {op.expectedEffect && (
                            <div className="intel-proposal-op-line">Expected effect: {op.expectedEffect}</div>
                          )}
                          {op.risks && op.risks.length > 0 && (
                            <div className="intel-proposal-op-line intel-risk-line">Risks: {op.risks.join(' · ')}</div>
                          )}
                          {op.reviewGuidance && (
                            <div className="intel-proposal-op-line">Review guidance: {op.reviewGuidance}</div>
                          )}
                        </div>
                        );
                      })}
                    </div>

                    {prop.status === 'applied' && prop.applied && (
                      <p className="mono-meta">
                        Applied {fmtRelativeTime(prop.applied.appliedAt)} · v{prop.applied.baseEdlVersion} → <strong>v{prop.applied.newEdlVersion}</strong> (#{prop.applied.newEdlHash})
                      </p>
                    )}

                    {(safety.canApprove || safety.canReject || safety.canApply) && (
                      <div className="intel-proposal-actions">
                        {safety.canApprove && (
                          <input
                            type="text"
                            className="source-label-input"
                            placeholder="Optional approval note"
                            value={proposalNotes[prop.proposalId] ?? ''}
                            onChange={e => setProposalNotes(prev => ({ ...prev, [prop.proposalId]: e.target.value }))}
                          />
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={busyAction || !safety.canApprove}
                          onClick={() => void handleDecideProposal(prop, 'approved')}
                        >
                          Approve Proposal
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          disabled={busyAction || !safety.canReject}
                          onClick={() => void handleDecideProposal(prop, 'rejected')}
                        >
                          Reject
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={busyAction || !safety.canApply}
                          title={`Creates pending EDL v${(edl?.version ?? (typeof prop.baseEdl?.version === 'number' ? prop.baseEdl.version : 0)) + 1} without modifying ${baseVersionLabel}.`}
                          onClick={() => void handleApplyProposal(prop)}
                        >
                          Apply Approved Proposal (New v{(edl?.version ?? prop.baseEdl.version) + 1})
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {appliedHistory.length > 0 && (
            <div className="intel-subsection">
              <div className="panel-head-title">
                <ClockIcon size={14} />
                <h3>Applied Proposal Lineage</h3>
              </div>
              {appliedHistory.map(row => (
                <div key={`${row.version}-${row.edlHash}`} className="mono-meta">
                  v{row.previousVersion ?? '?'} → <strong>v{row.version}</strong> (#{row.edlHash}) · Proposal {row.proposalId?.slice(0, 8) ?? '—'} · {row.approvalStatus} · {fmtRelativeTime(row.createdAt)}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
