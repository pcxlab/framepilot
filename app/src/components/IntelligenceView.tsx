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
  RecommendationStatusResponse
} from '../types';
import {
  buildAppliedHistoryRows,
  computeIntelligenceOverview,
  filterRecommendations,
  filterTranscriptSegments,
  fmtTimecode,
  formatExecutionModeLabel,
  getProposalSafetyState,
  summarizeRecommendationSafety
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

type IntelTab = 'overview' | 'transcript' | 'visual' | 'audio' | 'recommendations' | 'proposals';

type IntelligenceViewProps = {
  project: Project;
  edl: EdlDocument | null;
  onProjectUpdated: () => Promise<void>;
  onGoToEdl: () => void;
  onGoToDeliverables: () => void;
};

export function IntelligenceView({
  project,
  edl,
  onProjectUpdated,
  onGoToEdl,
  onGoToDeliverables
}: IntelligenceViewProps) {
  const [tab, setTab] = useState<IntelTab>('overview');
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
  const [modelAvailable, setModelAvailable] = useState<boolean>(false);
  const [recStatus, setRecStatus] = useState<RecommendationStatusResponse | null>(null);
  const [recommendations, setRecommendations] = useState<EngineRecommendation[]>([]);
  const [noRecReasons, setNoRecReasons] = useState<string[]>([]);
  const [proposals, setProposals] = useState<ProposedEdlDocument[]>([]);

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
    setError(null);
    try {
      const [intelRes, statusRes, featRes, rStatusRes, propRes] = await Promise.all([
        api.getIntelligence(),
        api.getIntelligenceStatus(),
        api.getFeatures().catch(() => null),
        api.getRecommendStatus(),
        api.getProposals()
      ]);
      setIntelligence(intelRes.intelligence);
      setJob(statusRes.activeJob);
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
        setRecommendations(recsRes.recommendations ?? []);
        setNoRecReasons(recsRes.noRecommendationReasons ?? []);
      } else {
        setRecommendations([]);
        setNoRecReasons([]);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    setSelectedRecIds(new Set());
    void refreshAll();
  }, [project.id, refreshAll]);

  // Poll active audio/visual intelligence jobs
  useEffect(() => {
    if (job?.status !== 'running') return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const st = await api.getIntelligenceStatus();
        if (cancelled) return;
        setJob(st.activeJob);
        if (st.activeJob && st.activeJob.status !== 'running') {
          await refreshAll();
          if (!cancelled) {
            setNotice(
              st.activeJob.status === 'completed'
                ? `${st.activeJob.kind === 'visual' ? 'Visual' : 'Audio'} intelligence completed.`
                : st.activeJob.status === 'cancelled'
                  ? 'Analysis cancelled.'
                  : st.activeJob.error || 'Analysis failed.'
            );
          }
        }
      } catch {
        // transient
      }
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [job?.status, refreshAll]);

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
      setJob(res.job);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleRunVisual() {
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runVisualIntelligence();
      setJob(res.job);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyAction(false);
    }
  }

  async function handleCancelJob() {
    try {
      const res = await api.cancelIntelligence();
      setJob(res.activeJob);
    } catch (err) {
      setError((err as Error).message);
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

  async function handleCreateProposal() {
    if (selectedRecIds.size === 0) return;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.proposeFromRecommendations(Array.from(selectedRecIds));
      setProposals(prev => [res.proposal, ...prev]);
      setSelectedRecIds(new Set());
      setNotice(`Created pending proposal ${res.proposal.proposalId.slice(0, 8)} (${res.proposal.diff.summary}). Explicit approval required before applying.`);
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
  const isJobRunning = job?.status === 'running';
  const currentEdlHash = edl?.edlHash ?? null;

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

      {/* Live Job Progress */}
      {isJobRunning && job && (
        <div className="render-status-banner is-rendering">
          <div className="render-banner-left">
            <span className="render-icon"><SparkIcon size={16} /></span>
            <div>
              <div className="render-title-row">
                <h2>Running {job.kind === 'visual' ? 'Visual' : 'Audio'} Intelligence — {job.percent}%</h2>
                <span className="state-tag tag-needs_input">{job.phase.toUpperCase()}</span>
              </div>
              <div className="render-progress-bar render-banner-progress">
                <div className="render-progress-fill" style={{ width: `${Math.max(3, job.percent)}%` }} />
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCancelJob()}>
            Cancel
          </button>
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
              <span className={`state-tag tag-${overview.overallStatus === 'complete' ? 'complete' : 'needs_input'}`}>
                {overview.overallStatus.toUpperCase()}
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
                      disabled={busyAction || isJobRunning || !project.media.length || !canRunAudio}
                      title={audioTitle}
                      onClick={() => void handleRunAudio()}
                    >
                      <AudioIcon size={14} />
                      <span>Run audio analysis</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busyAction || isJobRunning || !project.media.length || !visualReady}
                      title={visualTitle}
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
          {!previewVideoUrl && (
            <p className="mono-meta intel-footnote">
              Timestamp seeking activates automatically once a rendered deliverable exists.{' '}
              <button type="button" className="link-btn" onClick={onGoToDeliverables}>Open Deliverables</button>
            </p>
          )}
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
                  {presenterSpans.map(seg => (
                    <div key={seg.id} className="intel-row">
                      <button type="button" className="intel-ts-btn" onClick={() => handleSeek(seg.timelineIn)}>
                        {fmtTimecode(seg.timelineIn)}
                      </button>
                      <div className="intel-row-body">
                        <strong>{seg.presenter?.sourceLabel || seg.presenter?.mediaName}</strong>
                        <span className="mono-meta">
                          {seg.id} · {fmtTimecode(seg.timelineIn)}→{fmtTimecode(seg.timelineOut)} · sync: {seg.presenter?.verificationState ?? seg.presenter?.syncStatus}
                          {seg.presenter?.verificationState === 'inherited_same_source' ? ' (inherited, not independently visually verified)' : ''}
                        </span>
                      </div>
                    </div>
                  ))}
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
                Measured silence/speech intervals · Sync: {intelligence?.syncMapping?.verificationState ?? 'unavailable'}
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
      ) : tab === 'recommendations' ? (
        <section className="edl-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <h2>Editing Recommendations</h2>
              <span className="mono-meta">{filteredRecs.length} shown · No auto-apply</span>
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
              <option value="dismissed">dismissed</option>
            </select>
            <select value={kindFilter} onChange={e => setKindFilter(e.target.value)} aria-label="Filter by finding classification">
              <option value="all">All classifications</option>
              <option value="verified">verified</option>
              <option value="inferred">inferred</option>
              <option value="requires_review">requires_review</option>
            </select>
          </div>

          {!recStatus?.enabled ? (
            <div className="empty-state">
              <AlertIcon size={24} className="empty-icon-svg" />
              <h3>Recommendations feature flag disabled</h3>
              <p>Start the local server with <code>FRAMEPILOT_RECOMMENDATIONS=1</code> to generate and review recommendations.</p>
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
                return (
                  <article key={rec.id} className={`intel-rec-card ${selected ? 'is-selected' : ''}`}>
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
                      <button
                        type="button"
                        className="link-btn btn-xs"
                        onClick={() => setExpandedEvidenceId(expanded ? null : rec.id)}
                      >
                        {expanded ? 'Hide details' : `Inspect evidence & conflicts (${rec.evidence.length}${rec.conflictsWith?.length ? `, ${rec.conflictsWith.length} conflict` : ''})`}
                      </button>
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

          {proposals.length === 0 ? (
            <div className="empty-state">
              <ShieldCheckIcon size={24} className="empty-icon-svg" />
              <h3>No proposals created yet</h3>
              <p>Select one or more recommendations and click <strong>Create Proposed EDL</strong> to review exact changes before applying.</p>
            </div>
          ) : (
            <div className="intel-list">
              {proposals.map(prop => {
                const safety = getProposalSafetyState(prop, currentEdlHash);
                return (
                  <article key={prop.proposalId} className={`intel-rec-card ${safety.isStale ? 'is-stale' : ''}`}>
                    <div className="intel-rec-head">
                      <div>
                        <strong>Proposal {prop.proposalId.slice(0, 8)}</strong>
                        <span className="mono-meta">
                          {' '}· Base v{prop.baseEdl.version} (#{prop.baseEdl.edlHash}) → Proposed v{prop.proposedEdl.version} (#{prop.proposedEdl.edlHash})
                        </span>
                      </div>
                      <span className={`state-tag tag-${prop.status === 'approved' || prop.status === 'applied' ? 'complete' : prop.status === 'rejected' ? 'rejected' : 'needs_input'}`}>
                        {prop.status.toUpperCase()}
                      </span>
                    </div>

                    <p className="intel-rec-desc">Diff: {prop.diff.summary}</p>
                    {safety.reason && (
                      <p className="mono-meta">{safety.reason}</p>
                    )}

                    <div className="intel-evidence-box">
                      {prop.operations.map(op => (
                        <div key={op.id} className="mono-meta">
                          <strong>{op.actionType}</strong> (rec: <code>{op.recommendationId}</code>): {op.description}
                        </div>
                      ))}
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
                          onClick={() => void handleApplyProposal(prop)}
                        >
                          Apply Approved Proposal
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
