import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type {
  EdlDocument,
  EdlGapFallback,
  EdlOverrides,
  EdlPipBorder,
  EdlPipPosition,
  EdlPipShape,
  EdlPresenterMode,
  EdlTransitionStyle,
  EngineRecommendation,
  IntelligenceDocument,
  Project,
  ProposedEdlDocument
} from '../types';
import { fmtDuration, fmtRelativeTime } from '../format';
import {
  buildEditingIntelligenceSummary,
  findMatchingEdlSegments,
  formatSyncProvenanceLabel,
  type EditingIntelligenceFocusTarget,
  type EdlRangeFocusTarget
} from '../intelligencePresentation';
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  LockIcon,
  RefreshIcon,
  ShieldCheckIcon,
  SparkIcon
} from './Icons';
import { GraphicsOverlaysPanel } from './GraphicsOverlaysPanel';
import { CaptionsPanel } from './CaptionsPanel';

type EdlViewProps = {
  project: Project;
  edl: EdlDocument | null;
  busy: boolean;
  edlFocus?: EdlRangeFocusTarget | null;
  onClearEdlFocus?: () => void;
  onGenerateEdl: (payload?: { instruction?: string; resetOverrides?: boolean }) => Promise<void>;
  onUpdateEdl: (overrides: EdlOverrides) => Promise<void>;
  onDecideApproval: (decision: 'approved' | 'rejected', note?: string | null) => Promise<void>;
  onGoToSync: () => void;
  onGoToWorkspace: () => void;
  onGoToIntelligence?: (target?: EditingIntelligenceFocusTarget) => void;
};

function fmtTimecode(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '—';
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(3).padStart(6, '0')}`;
}

function fmtOffset(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return 'unaligned';
  const sign = sec > 0 ? '+' : sec < 0 ? '−' : '';
  return `${sign}${Math.abs(sec).toFixed(3)}s`;
}

export function EdlView({
  project,
  edl,
  busy,
  edlFocus = null,
  onClearEdlFocus,
  onGenerateEdl,
  onUpdateEdl,
  onDecideApproval,
  onGoToSync,
  onGoToWorkspace,
  onGoToIntelligence
}: EdlViewProps) {
  const [showJson, setShowJson] = useState(false);
  const [approvalNote, setApprovalNote] = useState('');
  const [borderError, setBorderError] = useState<string | null>(null);
  const [borderColorDraft, setBorderColorDraft] = useState<string | null>(null);

  const [intelState, setIntelState] = useState<{
    loading: boolean;
    error: string | null;
    intelligence: IntelligenceDocument | null;
    recEnabled: boolean;
    recommendations: EngineRecommendation[];
    proposals: ProposedEdlDocument[];
  }>({
    loading: true,
    error: null,
    intelligence: null,
    recEnabled: false,
    recommendations: [],
    proposals: []
  });

  useEffect(() => {
    let cancelled = false;
    setIntelState(prev => ({ ...prev, loading: true, error: null }));
    async function loadIntelSummary() {
      try {
        const [intelRes, recStatus, propRes] = await Promise.all([
          api.getIntelligence(),
          api.getRecommendStatus(),
          api.getProposals()
        ]);
        const recsRes = recStatus.enabled
          ? await api.getRecommendations()
          : { recommendations: [] as EngineRecommendation[] };
        if (cancelled) return;
        setIntelState({
          loading: false,
          error: null,
          intelligence: intelRes.intelligence,
          recEnabled: Boolean(recStatus.enabled),
          recommendations: recsRes.recommendations ?? [],
          proposals: propRes.proposals ?? []
        });
      } catch (err) {
        if (cancelled) return;
        setIntelState(prev => ({
          ...prev,
          loading: false,
          error: (err as Error).message || 'Could not load intelligence status.'
        }));
      }
    }
    void loadIntelSummary();
    return () => {
      cancelled = true;
    };
  }, [project.id, edl?.version, edl?.edlHash]);

  const intelSummary = useMemo(
    () =>
      buildEditingIntelligenceSummary({
        intelligence: intelState.intelligence,
        recommendations: intelState.recommendations,
        proposals: intelState.proposals,
        currentEdlHash: edl?.edlHash ?? null,
        currentEdlVersion: edl?.version ?? null,
        recEnabled: intelState.recEnabled
      }),
    [intelState, edl?.edlHash, edl?.version]
  );

  const focusedSegmentIds = useMemo(() => {
    if (!edlFocus) return new Set<string>();
    return new Set(findMatchingEdlSegments(edl, edlFocus.startSeconds, edlFocus.endSeconds).map(s => s.id));
  }, [edl, edlFocus]);

  const focusedSegRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (edlFocus && focusedSegRef.current) {
      focusedSegRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
  }, [edlFocus, focusedSegmentIds.size]);

  const pipShape: EdlPipShape = edl?.overrides?.pipShape ?? edl?.strategy?.pipShape ?? 'rounded-rect';
  const pipBorder: EdlPipBorder = edl?.overrides?.pipBorder ?? edl?.strategy?.pipBorder ?? {
    enabled: false,
    color: '#FFFFFF',
    width: 4,
    opacity: 1
  };
  const activeBorderColor = borderColorDraft ?? pipBorder.color;

  async function applyBorderPatch(patch: Partial<EdlPipBorder>) {
    const next: EdlPipBorder = {
      enabled: patch.enabled ?? pipBorder.enabled,
      color: (patch.color ?? pipBorder.color).trim().toUpperCase(),
      width: Math.round(Number(patch.width ?? pipBorder.width)),
      opacity: Number((patch.opacity ?? pipBorder.opacity ?? 1).toFixed(2))
    };
    if (!/^#[0-9A-F]{6}$/.test(next.color)) {
      setBorderError('Border color must be a 6-digit hex code (e.g. #FFFFFF).');
      return;
    }
    if (!Number.isFinite(next.width) || next.width < 1 || next.width > 24) {
      setBorderError('Border thickness must be between 1 and 24 px (1080p baseline).');
      return;
    }
    if (!Number.isFinite(next.opacity!) || next.opacity! < 0.1 || next.opacity! > 1) {
      setBorderError('Border opacity must be between 0.1 and 1.0.');
      return;
    }
    setBorderError(null);
    setBorderColorDraft(null);
    await onUpdateEdl({ pipBorder: next });
  }

  const audioOptions = useMemo(
    () =>
      project.media.flatMap(m =>
        m.streams
          .filter(s => s.enabled !== false && s.type === 'audio')
          .map(s => ({ id: s.id, label: `${s.sourceLabel || `${m.name} #${s.streamIndex}`}${s.priority ? ` (${s.priority})` : ''}` }))
      ),
    [project.media]
  );

  const videoOptions = useMemo(
    () =>
      project.media.flatMap(m =>
        m.streams
          .filter(s => s.enabled !== false && s.type === 'video')
          .map(s => ({ id: s.id, label: `${s.sourceLabel || `${m.name} #${s.streamIndex}`}${s.category ? ` (${s.category})` : ''}` }))
      ),
    [project.media]
  );

  const approvalStatus = edl?.approval?.status ?? 'pending';

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <span className="eyebrow">
            EDITING DECISION LIST · {edl ? `v${edl.version} · SCHEMA ${edl.schemaVersion}` : 'PLANNING ONLY'}
          </span>
          <h1>EDL Plan</h1>
          <p className="page-subtitle">
            Structured, deterministic, renderer-ready editing plan built strictly from your project’s real media, classifications, synchronization offsets, and preferences. Final FFmpeg rendering is not part of this milestone.
          </p>
        </div>
        <div className="sync-header-actions">
          <button type="button" className="btn btn-secondary" onClick={onGoToWorkspace}>
            Workspace
          </button>
          <button type="button" className="btn btn-secondary" onClick={onGoToSync}>
            Sync
          </button>
          {onGoToIntelligence && (
            <button type="button" className="btn btn-secondary" onClick={() => onGoToIntelligence()}>
              <SparkIcon size={14} />
              <span>Intelligence</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !project.media.length}
            onClick={() => void onGenerateEdl()}
          >
            {edl ? <RefreshIcon size={15} /> : <SparkIcon size={15} />}
            <span>{edl ? 'Regenerate EDL' : 'Generate EDL'}</span>
          </button>
        </div>
      </div>

      {/* Honesty / Planner Provider Strip */}
      <div className="capabilities-strip edl-provider-strip">
        <span className="cap-heading">PLANNER</span>
        <div className="cap-list">
          <span className="cap-chip is-live">
            <span className="cap-dot" />
            Deterministic Local Planner
          </span>
          <span className="cap-chip is-planned">
            <span className="cap-dot" />
            LLM Adapter <em>future</em>
          </span>
          <span className="cap-chip is-planned">
            <span className="cap-dot" />
            FFmpeg Renderer <em>future</em>
          </span>
          {edl?.approval?.status === 'approved' && (
            <span className="cap-chip is-live">
              <span className="cap-dot" />
              User-confirmed v{edl.approval.version}
            </span>
          )}
        </div>
      </div>

      {!edl ? (
        <div className="empty-state edl-empty">
          <SparkIcon size={26} className="empty-icon-svg" />
          <h3>No Editing Decision List generated yet</h3>
          <p>
            Generate a deterministic EDL from your current sources, classifications, and synchronization offsets. Plans are never auto-approved and never modify your source files or sync results.
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !project.media.length}
            onClick={() => void onGenerateEdl()}
          >
            <SparkIcon size={15} />
            <span>Generate EDL from project state</span>
          </button>
        </div>
      ) : (
        <>
          {/* Stale / Invalidated Alert */}
          {(edl.stale || approvalStatus === 'invalidated') && (
            <div className="sync-stale-banner" role="alert">
              <AlertIcon size={15} />
              <span>
                <strong>{edl.stale ? 'EDL out of date:' : 'Approval invalidated:'}</strong>{' '}
                {edl.stale ? edl.staleReason : edl.approval.note}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => void onGenerateEdl()}
              >
                Regenerate
              </button>
            </div>
          )}

          {/* Approval Panel */}
          <section className={`edl-approval-panel status-${approvalStatus}`}>
            <div className="edl-approval-left">
              <span className="render-icon">
                <ShieldCheckIcon size={18} />
              </span>
              <div>
                <div className="render-title-row">
                  <h2>Strategy Summary</h2>
                  <span className={`state-tag tag-${approvalStatus === 'approved' ? 'complete' : approvalStatus === 'rejected' ? 'rejected' : approvalStatus === 'invalidated' ? 'needs_input' : 'awaiting_approval'}`}>
                    {approvalStatus.toUpperCase()} · v{edl.version}
                  </span>
                  <code className="tool-chip">#{edl.edlHash}</code>
                </div>
                <p className="edl-strategy-copy">{edl.strategy.summary}</p>
                {edl.synchronization.syncStatusReason && (
                  <p className="mono-meta">
                    Sync ({edl.synchronization.syncStatus}): {edl.synchronization.syncStatusReason}
                  </p>
                )}
                {edl.instruction && (
                  <p className="mono-meta">Directive: “{edl.instruction}”</p>
                )}
              </div>
            </div>
            <div className="edl-approval-controls">
              <input
                type="text"
                className="source-label-input"
                placeholder="Optional review note"
                value={approvalNote}
                onChange={e => setApprovalNote(e.target.value)}
                disabled={busy}
              />
              <div className="approval-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy || edl.stale || !edl.validation.valid || approvalStatus === 'approved'}
                  onClick={() => void onDecideApproval('approved', approvalNote.trim() || null)}
                >
                  <CheckIcon size={13} />
                  <span>{approvalStatus === 'approved' ? 'Approved' : 'Approve EDL'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy || approvalStatus === 'rejected'}
                  onClick={() => void onDecideApproval('rejected', approvalNote.trim() || null)}
                >
                  Reject
                </button>
              </div>
            </div>
          </section>

          {/* Compact Intelligence Context Strip (read-only link to Intelligence workflow) */}
          {onGoToIntelligence && (
            <section className="edl-intel-strip" aria-label="Project intelligence status">
              <div className="edl-intel-strip-main">
                <span className="stat-label">INTELLIGENCE</span>
                {intelState.loading ? (
                  <span className="mono-meta">Checking analysis &amp; proposals…</span>
                ) : intelState.error ? (
                  <span className="mono-meta intel-risk-line">Status unavailable: {intelState.error}</span>
                ) : (
                  <>
                    <span
                      className={`mini-pill ${
                        intelSummary.analysisTone === 'ok'
                          ? 'pill-ready'
                          : intelSummary.analysisTone === 'warn' || intelSummary.analysisTone === 'error'
                            ? 'pill-warn'
                            : 'pill-muted'
                      }`}
                    >
                      Analysis: {intelSummary.analysisLabel}
                    </span>
                    <span className="mono-meta">
                      {intelSummary.recEnabled
                        ? `Recs: ${intelSummary.recPending} pending · ${intelSummary.recReviewed} reviewed`
                        : 'Recs: disabled (FRAMEPILOT_RECOMMENDATIONS)'}
                    </span>
                    <span className="mono-meta">
                      Proposals: {intelSummary.proposalPending} pending · {intelSummary.proposalApproved} approved
                      {intelSummary.proposalStale > 0 ? ` · ${intelSummary.proposalStale} stale` : ''}
                      {intelSummary.proposalApplied > 0 ? ` · ${intelSummary.proposalApplied} applied` : ''}
                    </span>
                    {intelSummary.languageWarning && (
                      <span className="mini-pill pill-warn" title={intelSummary.languageWarning}>
                        English-only model warning
                      </span>
                    )}
                  </>
                )}
              </div>
              <div className="edl-intel-strip-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => onGoToIntelligence({ tab: 'recommendations' })}
                >
                  Recommendations ({intelSummary.recTotal})
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => onGoToIntelligence({ tab: 'proposals' })}
                >
                  Proposals ({intelSummary.proposalTotal})
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => onGoToIntelligence({ tab: 'overview' })}
                >
                  Overview
                </button>
              </div>
            </section>
          )}

          {/* Metrics Row */}
          <div className="sync-summary-metrics">
            <div className="top-metric top-metric-wide">
              <span>OUTPUT</span>
              <strong>{edl.output.width}×{edl.output.height} ({edl.output.aspectRatio})</strong>
            </div>
            <div className="top-metric">
              <span>DURATION</span>
              <strong>{fmtDuration(edl.totalDurationSeconds)}</strong>
            </div>
            <div className="top-metric">
              <span>SEGMENTS</span>
              <strong>{edl.segments.length}</strong>
            </div>
            <div className="top-metric">
              <span>AUDIO</span>
              <strong className={edl.audioPlan.continuous ? 'text-lime' : 'text-warn'}>
                {edl.audioPlan.continuous ? 'Continuous' : 'Gap'}
              </strong>
            </div>
            <div className="top-metric">
              <span>WARNINGS</span>
              <strong className={edl.warnings.length > 0 ? 'text-warn' : ''}>{edl.warnings.length}</strong>
            </div>
            <div className="top-metric">
              <span>SCHEMA</span>
              <strong className={edl.validation.valid ? 'text-lime' : 'text-warn'}>
                {edl.validation.valid ? 'Valid' : 'Invalid'}
              </strong>
            </div>
          </div>

          {/* Editable Decisions */}
          <section className="edl-panel" aria-label="Editable EDL decisions">
            <div className="panel-head-inline">
              <div className="panel-head-title">
                <h2>Decisions &amp; Composition Controls</h2>
              </div>
              <button
                type="button"
                className="link-btn btn-xs"
                disabled={busy}
                onClick={() => void onGenerateEdl({ resetOverrides: true })}
              >
                Reset overrides
              </button>
            </div>

            <div className="edl-controls-grid">
              <label className="edl-field">
                <span>Output format</span>
                <select
                  value={edl.overrides.outputPreset ?? edl.output.presetId}
                  disabled={busy}
                  onChange={e => void onUpdateEdl({ outputPreset: e.target.value })}
                >
                  <option value="youtube-16x9">YouTube long-form / tutorial (16:9)</option>
                  <option value="short-9x16">Short-form vertical (9:16)</option>
                  <option value="archival-source">Match primary source aspect</option>
                </select>
              </label>

              <label className="edl-field">
                <span>Presenter layout</span>
                <select
                  value={edl.strategy.presenterMode}
                  disabled={busy}
                  onChange={e => void onUpdateEdl({ presenterMode: e.target.value as EdlPresenterMode })}
                >
                  <option value="pip">Picture-in-picture (Screen + Presenter)</option>
                  <option value="screen-only">Screen only (hide Presenter)</option>
                  <option value="presenter-only">Presenter only (full frame)</option>
                  <option value="switch">Switch (manual cut points future)</option>
                </select>
              </label>

              <label className="edl-field">
                <span>PiP position</span>
                <select
                  value={edl.strategy.pipPosition}
                  disabled={busy || edl.strategy.presenterMode !== 'pip'}
                  onChange={e => void onUpdateEdl({ pipPosition: e.target.value as EdlPipPosition })}
                >
                  <option value="bottom-right">Bottom right</option>
                  <option value="bottom-left">Bottom left</option>
                  <option value="top-right">Top right</option>
                  <option value="top-left">Top left</option>
                </select>
              </label>

              <label className="edl-field">
                <span>PiP shape</span>
                <select
                  value={pipShape}
                  disabled={busy || edl.strategy.presenterMode !== 'pip'}
                  onChange={e => void onUpdateEdl({ pipShape: e.target.value as EdlPipShape })}
                >
                  <option value="rounded-rect">Rounded rectangle</option>
                  <option value="circle">Circle</option>
                  <option value="rect">Rectangle</option>
                </select>
              </label>

              {pipShape === 'circle' && edl.strategy.presenterMode === 'pip' && (
                <div className="edl-field pip-border-controls">
                  <span>Circular PiP border</span>
                  <div className="pip-border-row">
                    <label className="pip-border-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(pipBorder.enabled)}
                        disabled={busy}
                        onChange={e => void applyBorderPatch({ enabled: e.target.checked })}
                      />
                      <span>{pipBorder.enabled ? 'Enabled' : 'Off (default)'}</span>
                    </label>
                    {pipBorder.enabled && (
                      <>
                        <input
                          type="color"
                          aria-label="PiP border color picker"
                          value={/^#[0-9A-Fa-f]{6}$/.test(activeBorderColor) ? activeBorderColor : '#FFFFFF'}
                          disabled={busy}
                          onChange={e => void applyBorderPatch({ color: e.target.value })}
                        />
                        <input
                          type="text"
                          className="pip-border-hex"
                          aria-label="PiP border hex color"
                          value={activeBorderColor}
                          disabled={busy}
                          onChange={e => setBorderColorDraft(e.target.value)}
                          onBlur={() => {
                            if (borderColorDraft !== null) void applyBorderPatch({ color: borderColorDraft });
                          }}
                          placeholder="#FFFFFF"
                        />
                        <label className="pip-border-num">
                          <span>Width</span>
                          <input
                            type="number"
                            min={1}
                            max={24}
                            step={1}
                            aria-label="PiP border thickness in baseline pixels"
                            value={pipBorder.width}
                            disabled={busy}
                            onChange={e => void applyBorderPatch({ width: Number(e.target.value) })}
                          />
                          <span>px</span>
                        </label>
                        <label className="pip-border-num">
                          <span>Opacity</span>
                          <input
                            type="number"
                            min={0.1}
                            max={1}
                            step={0.05}
                            aria-label="PiP border opacity"
                            value={pipBorder.opacity ?? 1}
                            disabled={busy}
                            onChange={e => void applyBorderPatch({ opacity: Number(e.target.value) })}
                          />
                        </label>
                        <span
                          className="pip-border-preview"
                          title="Approximate style preview (final FFmpeg render uses anti-aliased RGBA ring scaling by diameter / 384)."
                          style={{
                            borderStyle: 'solid',
                            borderWidth: `${Math.max(1, Math.min(8, Math.round(pipBorder.width * 0.5)))}px`,
                            borderColor: /^#[0-9A-Fa-f]{6}$/.test(activeBorderColor) ? activeBorderColor : '#FFFFFF',
                            opacity: pipBorder.opacity ?? 1
                          }}
                        />
                      </>
                    )}
                  </div>
                  {borderError && <span className="pip-border-error">{borderError}</span>}
                </div>
              )}

              <label className="edl-field">
                <span>Presenter gap fallback</span>
                <select
                  value={edl.strategy.gapFallback}
                  disabled={busy || edl.strategy.presenterMode !== 'pip'}
                  onChange={e => void onUpdateEdl({ gapFallback: e.target.value as EdlGapFallback })}
                >
                  <option value="secondary-presenter-pip">Use secondary presenter PiP</option>
                  <option value="hold-screen-only">Hold Screen Primary full frame</option>
                  <option value="hide-pip">Hide PiP during gaps</option>
                </select>
              </label>

              <label className="edl-field">
                <span>Transition style</span>
                <select
                  value={edl.strategy.transitionStyle}
                  disabled={busy}
                  onChange={e => void onUpdateEdl({ transitionStyle: e.target.value as EdlTransitionStyle })}
                >
                  <option value="crossfade">Crossfade (0.25s)</option>
                  <option value="cut">Hard cut</option>
                </select>
              </label>

              <label className="edl-field">
                <span>Primary audio driver</span>
                <select
                  value={edl.overrides.primaryAudioStreamId ?? edl.sources.audioPrimary?.streamId ?? ''}
                  disabled={busy || audioOptions.length === 0}
                  onChange={e => void onUpdateEdl({ primaryAudioStreamId: e.target.value || null })}
                >
                  {audioOptions.map(opt => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </select>
              </label>

              <label className="edl-field">
                <span>Primary screen video</span>
                <select
                  value={edl.overrides.screenStreamId ?? edl.sources.screen?.streamId ?? ''}
                  disabled={busy || videoOptions.length === 0}
                  onChange={e => void onUpdateEdl({ screenStreamId: e.target.value || null })}
                >
                  {videoOptions.map(opt => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </select>
              </label>

              <label className="edl-field">
                <span>Secondary audio backup</span>
                <select
                  value={edl.overrides.includeSecondaryAudioAsBackup === false ? 'exclude' : 'keep'}
                  disabled={busy}
                  onChange={e => void onUpdateEdl({ includeSecondaryAudioAsBackup: e.target.value === 'keep' })}
                >
                  <option value="keep">Retain muted standby</option>
                  <option value="exclude">Exclude from EDL mix</option>
                </select>
              </label>
            </div>
          </section>

          {/* Warnings & Unresolved Decisions */}
          {(edl.warnings.length > 0 || edl.unresolvedDecisions.length > 0) && (
            <section className="edl-panel edl-warn-panel" aria-label="Warnings and unresolved decisions">
              <div className="panel-head-inline">
                <div className="panel-head-title">
                  <AlertIcon size={16} className="warn-icon" />
                  <h2>Warnings &amp; Unresolved Decisions</h2>
                </div>
                <span className="mono-meta">
                  {edl.warnings.length} warning(s) · {edl.unresolvedDecisions.length} unresolved
                </span>
              </div>
              <div className="edl-warnings-list">
                {edl.warnings.map(w => (
                  <div key={w.id} className={`edl-warning-row sev-${w.severity}`}>
                    <AlertIcon size={13} />
                    <span>{w.message}</span>
                  </div>
                ))}
              </div>
              {edl.unresolvedDecisions.length > 0 && (
                <div className="edl-unresolved-list">
                  {edl.unresolvedDecisions.map(u => (
                    <div key={u.id} className="edl-unresolved-card">
                      <strong>{u.prompt}</strong>
                      <div className="mono-meta">Options: {u.options.join(' · ')}</div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Ordered Timeline Segments */}
          <section className="edl-panel" aria-label="Ordered timeline segments">
            <div className="panel-head-inline">
              <div className="panel-head-title">
                <h2>Timeline Segments</h2>
              </div>
              <span className="mono-meta">
                {edl.segments.length} segment(s) · Based on source availability (not AI scene detection) · Total {fmtDuration(edl.totalDurationSeconds)}
              </span>
            </div>

            {edlFocus && (
              <div className="edl-focus-banner" role="status" aria-live="polite">
                <span>
                  Inspecting {edlFocus.source} range <strong>{fmtTimecode(edlFocus.startSeconds)} → {fmtTimecode(edlFocus.endSeconds)}</strong> ({edlFocus.label}) ·{' '}
                  {focusedSegmentIds.size > 0
                    ? `${focusedSegmentIds.size} overlapping segment(s) highlighted`
                    : 'no overlapping active EDL segment'}
                </span>
                <div className="edl-intel-strip-actions">
                  {onGoToIntelligence && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() =>
                        onGoToIntelligence(
                          edlFocus.source === 'proposal'
                            ? { tab: 'proposals', proposalId: edlFocus.refId }
                            : { tab: 'recommendations', recId: edlFocus.refId }
                        )
                      }
                    >
                      Back to {edlFocus.source}
                    </button>
                  )}
                  {onClearEdlFocus && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={onClearEdlFocus}>
                      Clear
                    </button>
                  )}
                </div>
              </div>
            )}

            {edl.segments.length === 0 ? (
              <div className="empty-state">
                <LockIcon size={22} className="empty-icon-svg" />
                <h3>No synchronized segments could be built</h3>
                <p>Run synchronization and ensure active sources have valid offsets and durations.</p>
              </div>
            ) : (
              <div className="edl-segment-list">
                {edl.segments.map(seg => {
                  const isFocused = focusedSegmentIds.has(seg.id);
                  const isFirstFocused = isFocused && seg.id === edl.segments.find(s => focusedSegmentIds.has(s.id))?.id;
                  const videoProv = seg.video ? formatSyncProvenanceLabel(seg.video.verificationState ?? seg.video.syncStatus) : null;
                  const presenterProv = seg.presenter ? formatSyncProvenanceLabel(seg.presenter.verificationState ?? seg.presenter.syncStatus) : null;
                  return (
                  <article
                    key={seg.id}
                    ref={isFirstFocused ? el => { focusedSegRef.current = el; } : undefined}
                    className={`edl-segment-card ${seg.warnings.length ? 'has-warning' : ''} ${isFocused ? 'is-focused' : ''}`}
                  >
                    <div className="edl-seg-head">
                      <div className="edl-seg-title">
                        <span className="seg-idx">#{seg.index}</span>
                        <strong>{seg.label}</strong>
                        <span className="mini-pill pill-selected">{seg.layout}</span>
                        <span className="mini-pill pill-muted">
                          Transition in:{' '}
                          {seg.transitionIn.type === 'none'
                            ? 'None (opening)'
                            : seg.transitionIn.type === 'crossfade'
                              ? `Crossfade (${seg.transitionIn.durationSeconds}s)`
                              : 'Hard cut'}
                        </span>
                        <span className={`mini-pill ${seg.presenter?.visible ? 'pill-ready' : 'pill-muted'}`}>
                          Presenter:{' '}
                          {!seg.presenter
                            ? 'Unavailable'
                            : seg.presenter.visible
                              ? 'Visible'
                              : 'Hidden'}
                        </span>
                      </div>
                      <span className="edl-seg-time">
                        {fmtTimecode(seg.timelineIn)} → {fmtTimecode(seg.timelineOut)} ({seg.durationSeconds.toFixed(2)}s)
                      </span>
                    </div>

                    {seg.reason && (
                      <div className="mono-meta">{seg.reason}</div>
                    )}

                    <div className="edl-seg-grid">
                      <div>
                        <span className="stat-label">VIDEO BASE</span>
                        {seg.video ? (
                          <div className="edl-seg-val">
                            <strong>{seg.video.sourceLabel || seg.video.mediaName}</strong>
                            <span className="mono-meta" title={videoProv?.detail}>
                              src {fmtTimecode(seg.video.sourceIn)}→{fmtTimecode(seg.video.sourceOut)} · off {fmtOffset(seg.video.offsetSeconds)} · {videoProv?.label ?? seg.video.syncStatus}
                            </span>
                          </div>
                        ) : (
                          <span className="mono-meta">None</span>
                        )}
                      </div>

                      <div>
                        <span className="stat-label">PRESENTER OVERLAY</span>
                        {seg.presenter ? (
                          <div className="edl-seg-val">
                            <strong>
                              {seg.presenter.visible ? 'Shown' : 'Hidden'} — {seg.presenter.sourceLabel || seg.presenter.mediaName}
                            </strong>
                            <span className="mono-meta" title={presenterProv?.detail}>
                              {seg.presenter.placement.position} · src {fmtTimecode(seg.presenter.sourceIn)}→{fmtTimecode(seg.presenter.sourceOut)} · {presenterProv?.label ?? seg.presenter.syncStatus}
                            </span>
                          </div>
                        ) : (
                          <span className="mono-meta">Not shown</span>
                        )}
                      </div>

                      <div>
                        <span className="stat-label">AUDIO</span>
                        <div className="edl-seg-val">
                          <strong>{seg.audio.muted ? 'Muted / Gap' : (seg.audio.sourceLabel || seg.audio.mediaName)}</strong>
                          <span className="mono-meta">
                            {seg.audio.muted
                              ? 'No primary audio'
                              : `src ${fmtTimecode(seg.audio.sourceIn)}→${fmtTimecode(seg.audio.sourceOut)} · ${seg.audio.gainDb} dB`}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="edl-seg-actions">
                      {seg.presenter && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={busy}
                          onClick={() =>
                            void onUpdateEdl({
                              segments: {
                                [seg.id]: {
                                  ...(edl.overrides.segments?.[seg.id] ?? {}),
                                  presenterVisible: !seg.presenter!.visible
                                }
                              }
                            })
                          }
                        >
                          Action: {seg.presenter.visible ? 'Hide presenter' : 'Show presenter'}
                        </button>
                      )}
                      {seg.index > 1 && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={busy}
                          onClick={() =>
                            void onUpdateEdl({
                              segments: {
                                [seg.id]: {
                                  ...(edl.overrides.segments?.[seg.id] ?? {}),
                                  transitionIn: seg.transitionIn.type === 'cut' ? 'crossfade' : 'cut'
                                }
                              }
                            })
                          }
                        >
                          Action: {seg.transitionIn.type === 'cut' ? 'Change to crossfade' : 'Change to cut'}
                        </button>
                      )}
                    </div>

                    {seg.warnings.length > 0 && (
                      <div className="sync-warnings">
                        {seg.warnings.map((w, idx) => (
                          <p key={idx} className="sync-warning-item">
                            <AlertIcon size={12} />
                            <span>{w}</span>
                          </p>
                        ))}
                      </div>
                    )}
                  </article>
                  );
                })}
              </div>
            )}
          </section>

          <GraphicsOverlaysPanel
            edl={edl}
            busy={busy}
            onSaveGraphics={graphics => onUpdateEdl({ graphics })}
          />

          <CaptionsPanel
            edl={edl}
            busy={busy}
            onSaveCaptions={(captions, captionStyle) => onUpdateEdl({ captions, captionStyle })}
          />

          {/* Secondary Retention & History */}
          <div className="deliverables-layout">
            <section className="edl-panel">
              <div className="panel-head-inline">
                <div className="panel-head-title">
                  <h2>Source Assignments &amp; Backup Retention</h2>
                </div>
              </div>
              <div className="edl-source-list">
                <div><span className="stat-label">SCREEN</span><strong>{edl.sources.screen ? `${edl.sources.screen.sourceLabel || edl.sources.screen.mediaName} (${fmtOffset(edl.sources.screen.offsetSeconds)})` : 'None'}</strong></div>
                <div><span className="stat-label">PRESENTER PRIMARY</span><strong>{edl.sources.presenterPrimary ? `${edl.sources.presenterPrimary.sourceLabel || edl.sources.presenterPrimary.mediaName} (${fmtOffset(edl.sources.presenterPrimary.offsetSeconds)})` : 'None'}</strong></div>
                <div>
                  <span className="stat-label">PRESENTER SECONDARY</span>
                  <strong>
                    {edl.sources.presenterSecondary.length
                      ? edl.sources.presenterSecondary
                          .map(s => {
                            const state = s.verificationState ?? s.syncStatus;
                            const usage =
                              edl.strategy.presenterMode === 'pip' && edl.strategy.gapFallback === 'secondary-presenter-pip'
                                ? 'fallback during gaps'
                                : 'retained in project; not used in this composition';
                            return `${s.sourceLabel || s.mediaName} (${fmtOffset(s.offsetSeconds)}, ${state} — ${usage})`;
                          })
                          .join(', ')
                      : 'None'}
                  </strong>
                </div>
                <div><span className="stat-label">PRIMARY AUDIO</span><strong>{edl.sources.audioPrimary ? `${edl.sources.audioPrimary.sourceLabel || edl.sources.audioPrimary.mediaName} (${fmtOffset(edl.sources.audioPrimary.offsetSeconds)})` : 'None'}</strong></div>
                <div><span className="stat-label">SECONDARY AUDIO (BACKUP)</span><strong>{edl.audioPlan.backupSources.length ? edl.audioPlan.backupSources.map(s => `${s.sourceLabel || s.mediaName} — ${s.handling}`).join(', ') : 'None'}</strong></div>
              </div>
            </section>

            <section className="edl-panel">
              <div className="panel-head-inline">
                <div className="panel-head-title">
                  <ClockIcon size={15} />
                  <h2>Plan History</h2>
                </div>
                <span className="mono-meta">{edl.history.length} version(s)</span>
              </div>
              <div className="history-list">
                {edl.history.map(h => (
                  <div key={h.planId} className="history-row">
                    <div className="history-top">
                      <span className="mono-meta">v{h.version} · #{h.edlHash} · {fmtRelativeTime(h.createdAt)}</span>
                      <span className={`state-tag tag-${h.approvalStatus === 'approved' ? 'complete' : h.approvalStatus === 'rejected' ? 'rejected' : 'needs_input'}`}>
                        {h.approvalStatus.toUpperCase()}
                      </span>
                    </div>
                    <span className="history-summary">{h.strategySummary}</span>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Raw JSON Schema Viewer */}
          <section className="edl-panel">
            <div className="panel-head-inline">
              <div className="panel-head-title">
                <h2>Renderer-Ready EDL JSON (v{edl.schemaVersion})</h2>
              </div>
              <button type="button" className="btn btn-secondary btn-xs" onClick={() => setShowJson(v => !v)}>
                {showJson ? 'Hide JSON' : 'Inspect JSON'}
              </button>
            </div>
            {showJson && (
              <pre className="edl-json-pre">{JSON.stringify(edl, null, 2)}</pre>
            )}
          </section>
        </>
      )}
    </div>
  );
}
