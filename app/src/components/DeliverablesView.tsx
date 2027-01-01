import { useEffect, useState } from 'react';
import { api } from '../api';
import type {
  AgentPlan,
  Deliverable,
  ExecutionJobRecord,
  HealthStatus,
  Project,
  RenderJobStatus,
  RenderOptions
} from '../types';
import { computeInventoryStats, fmtDuration, fmtFileSize, fmtRelativeTime } from '../format';
import {
  AlertIcon,
  CheckIcon,
  DeliverableIcon,
  LockIcon,
  ShieldCheckIcon
} from './Icons';

type DeliverablesViewProps = {
  project: Project;
  plan: AgentPlan | null;
  health: HealthStatus | null;
  renderJob: RenderJobStatus | null;
  onStartRender: (options: RenderOptions) => void;
  onCancelRender: () => void;
  onBackToWorkspace: () => void;
};

const STAGE_LABELS: Record<string, string> = {
  queued: 'QUEUED',
  validating: 'VALIDATING',
  preparing: 'PREPARING',
  rendering: 'RENDERING',
  finalizing: 'FINALIZING',
  validating_output: 'VALIDATING OUTPUT',
  completed: 'COMPLETED',
  failed: 'FAILED',
  cancelled: 'CANCELLED',
  cancelling: 'CANCELLING',
  graphics: 'GRAPHICS',
  complete: 'COMPLETED'
};

export function DeliverablesView({
  project,
  plan,
  health,
  renderJob,
  onStartRender,
  onCancelRender,
  onBackToWorkspace
}: DeliverablesViewProps) {
  const [normalizeAudio, setNormalizeAudio] = useState(true);
  const [targetLufs, setTargetLufs] = useState('-16');
  const [targetTruePeak, setTargetTruePeak] = useState('-1.5');
  const [history, setHistory] = useState<ExecutionJobRecord[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);

  const deliverables: Deliverable[] = project.deliverables ?? [];
  const stats = computeInventoryStats(project);
  const edl = project.edl ?? null;
  const edlApproved = Boolean(edl && edl.approval?.status === 'approved' && !edl.stale);
  const isRendering = renderJob?.status === 'queued' || renderJob?.status === 'running';
  const activeStage = renderJob?.stage ?? renderJob?.phase ?? null;
  const activeForProject = renderJob && renderJob.projectId === project.id ? renderJob : null;
  const canRender = Boolean(health?.ffmpeg && edlApproved && !isRendering);

  useEffect(() => {
    let cancelled = false;
    api
      .getExecutions()
      .then(data => {
        if (!cancelled) {
          setHistory(data.jobs ?? []);
          setHistoryError(null);
        }
      })
      .catch(err => {
        if (!cancelled) setHistoryError((err as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [project.id, renderJob?.status, renderJob?.stage, deliverables.length]);

  const syncState = project.sync;
  const syncStatusLabel = syncState?.status === 'complete' ? 'pass' : 'warn';

  const checks = [
    {
      label: 'Local media imported',
      status: stats.sources > 0 ? 'pass' : 'warn',
      detail: stats.sources > 0 ? `${stats.sources} source file(s) available in workspace.` : 'Import at least one source video or audio file.'
    },
    {
      label: 'Production source classification',
      status: stats.classificationReady ? 'pass' : 'warn',
      detail: stats.classificationReady
        ? `Audio: ${stats.production.categories.audio.enabled} · Screen: ${stats.production.categories.screen.enabled} · Presenter: ${stats.production.categories.presenter.enabled} (each active category has a Primary).`
        : [
            stats.unclassifiedEnabled > 0 ? `${stats.unclassifiedEnabled} enabled stream(s) unclassified.` : null,
            stats.categoriesMissingPrimary.length > 0 ? `Missing Primary in ${stats.categoriesMissingPrimary.join(', ')}.` : null
          ].filter(Boolean).join(' ') || 'Import media to classify streams.'
    },
    {
      label: 'Synchronization state',
      status: syncStatusLabel,
      detail:
        syncState?.status === 'complete'
          ? 'All active streams synchronized.'
          : syncState?.status === 'needs_review'
            ? 'Synchronized with outstanding review warning(s); inspect Synchronization view.'
            : 'Synchronization has not been run yet.'
    },
    {
      label: 'Approved EDL version',
      status: edlApproved ? 'pass' : 'warn',
      detail: edlApproved && edl
        ? `EDL v${edl.version} (#${edl.edlHash}) approved and bound to execution.`
        : edl
          ? `EDL v${edl.version} status: ${edl.stale ? 'stale' : edl.approval?.status ?? 'pending'}. Explicit approval required before execution.`
          : 'No EDL generated yet. Create and approve an EDL first.'
    },
    {
      label: 'Local FFmpeg binary',
      status: health?.ffmpeg ? 'pass' : 'warn',
      detail: health?.ffmpeg ? 'FFmpeg is installed on this machine and detected by the API.' : 'FFmpeg was not detected on PATH.'
    },
    {
      label: 'Execution orchestrator pipeline',
      status: health?.ffmpeg ? 'pass' : 'warn',
      detail: health?.ffmpeg
        ? 'Bound via /api/executions & /api/render with stage tracking, yuv420p normalization, LUFS loudnorm, cancellation, and independent post-render technical validation.'
        : 'Requires FFmpeg on PATH to execute renders.'
    },
    {
      label: 'Automated vs visual verification',
      status: 'pass',
      detail: 'Technical checks (FFprobe, A/V delta, black/freeze/silence scans) run automatically; frame-level visual inspection is tracked separately and never assumed.'
    }
  ] as const;

  function handleRenderSubmit() {
    const parsedLufs = Number(targetLufs);
    const parsedTp = Number(targetTruePeak);
    onStartRender({
      normalizeAudio,
      targetLufs: Number.isFinite(parsedLufs) ? parsedLufs : -16,
      targetTruePeak: Number.isFinite(parsedTp) ? parsedTp : -1.5,
      ...(edlApproved && edl ? { edlVersion: edl.version, edlHash: edl.edlHash } : {})
    });
  }

  const latestFailedValidation =
    activeForProject && activeForProject.status === 'failed' && activeForProject.validation
      ? activeForProject.validation
      : null;

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <span className="eyebrow">EXECUTION &amp; DELIVERABLES</span>
          <h1>Deliverables</h1>
          <p className="page-subtitle">
            Execute the approved EDL locally, monitor orchestrator stages, inspect technical validation reports, and play outputs for <strong>{project.name}</strong>.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={onBackToWorkspace}>
          Return to workspace
        </button>
      </div>

      {/* Execution Orchestrator Controls */}
      <section className={`render-status-banner ${isRendering ? 'is-rendering' : edlApproved ? 'is-ready' : ''}`}>
        <div className="render-banner-left">
          <span className={`render-icon ${edlApproved ? 'is-ready' : ''}`}>
            {edlApproved ? <DeliverableIcon size={18} /> : <LockIcon size={18} />}
          </span>
          <div>
            <div className="render-title-row">
              <h2>
                {isRendering && renderJob
                  ? `Executing EDL v${renderJob.edlVersion} (#${renderJob.edlHash}) — ${renderJob.percent}%`
                  : edlApproved && edl
                    ? `Ready to execute EDL v${edl.version} (#${edl.edlHash})`
                    : 'Approve an EDL to execute'}
              </h2>
              <span className={`state-tag ${isRendering ? 'tag-needs_input' : edlApproved ? 'tag-complete' : 'tag-unavailable'}`}>
                {isRendering
                  ? STAGE_LABELS[activeStage ?? 'rendering'] ?? String(activeStage).toUpperCase()
                  : edlApproved
                    ? 'APPROVED'
                    : 'LOCKED'}
              </span>
            </div>
            <p>
              {isRendering && renderJob
                ? `Stage: ${STAGE_LABELS[activeStage ?? 'rendering'] ?? activeStage} · ${fmtDuration(renderJob.currentTimeSeconds)} / ${fmtDuration(renderJob.totalDurationSeconds)}${renderJob.speed ? ` · ${renderJob.speed}` : ''}${renderJob.frame ? ` · frame ${renderJob.frame}` : ''} · elapsed ${renderJob.elapsedSeconds.toFixed(1)}s`
                : edlApproved
                  ? 'Executes strictly from the approved, hash-bound EDL without modifying EDL composition or synchronization records. Output normalized to standard yuv420p (BT.709) and verified post-render.'
                  : !health?.ffmpeg
                    ? 'FFmpeg was not detected on PATH.'
                    : 'Execution is blocked until an EDL is explicitly approved and non-stale. Newly applied proposal EDLs require approval first.'}
            </p>

            {isRendering && renderJob && (
              <div className="render-progress-bar render-banner-progress">
                <div className="render-progress-fill" style={{ width: `${Math.max(2, Math.min(100, renderJob.percent))}%` }} />
              </div>
            )}

            {!isRendering && activeForProject && (activeForProject.status === 'failed' || activeForProject.status === 'cancelled') && activeForProject.error && (
              <p className="render-error-line">
                {activeForProject.status === 'cancelled' ? 'Cancelled: ' : 'Execution failed: '}
                {activeForProject.error}
              </p>
            )}

            {!isRendering && activeForProject?.warnings && activeForProject.warnings.length > 0 && (
              <div className="exec-warning-list">
                {activeForProject.warnings.slice(0, 4).map((w, i) => (
                  <span key={i} className="mini-pill pill-warn">{w}</span>
                ))}
              </div>
            )}

            {latestFailedValidation && (
              <div className="exec-validation-box is-fail">
                <strong>Post-render validation failed — output not registered as ready</strong>
                <div className="output-checks">
                  {latestFailedValidation.checks.map(c => (
                    <span
                      key={c.id}
                      className={`mini-pill ${c.status === 'pass' ? 'pill-ready' : 'pill-warn'}`}
                    >
                      {c.label}: {c.status} ({c.detail})
                    </span>
                  ))}
                </div>
              </div>
            )}

            {!isRendering && (
              <div className="render-options-row">
                <label className="render-option-toggle">
                  <input
                    type="checkbox"
                    checked={normalizeAudio}
                    onChange={e => setNormalizeAudio(e.target.checked)}
                  />
                  <span>Normalize audio loudness</span>
                </label>
                {normalizeAudio && (
                  <div className="render-option-fields">
                    <label>
                      <span>LUFS</span>
                      <input
                        type="number"
                        step="0.5"
                        min="-36"
                        max="-6"
                        value={targetLufs}
                        onChange={e => setTargetLufs(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>dBTP</span>
                      <input
                        type="number"
                        step="0.5"
                        min="-9"
                        max="0"
                        value={targetTruePeak}
                        onChange={e => setTargetTruePeak(e.target.value)}
                      />
                    </label>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="render-banner-actions">
          {isRendering ? (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onCancelRender}>
              Cancel execution
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!canRender}
              onClick={handleRenderSubmit}
            >
              Render approved EDL
            </button>
          )}
        </div>
      </section>

      <div className="deliverables-layout">
        {/* Outputs & Preview */}
        <section className="deliverables-main">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <DeliverableIcon size={16} />
              <h2>Generated outputs</h2>
            </div>
            <span className="mono-meta">{deliverables.length} revision(s)</span>
          </div>

          {deliverables.length === 0 ? (
            <div className="empty-state deliverables-empty">
              <DeliverableIcon size={26} className="empty-icon-svg" />
              <h3>No outputs rendered yet</h3>
              <p>
                Approve an EDL and click <strong>Render approved EDL</strong> to execute the pipeline and produce a validated local MP4 deliverable.
              </p>
              {plan && (
                <span className="mono-meta">Current plan status: {plan.nextAction}</span>
              )}
            </div>
          ) : (
            <div className="output-list">
              {deliverables.map(output => {
                const videoUrl =
                  output.previewUrl || (output.outputPath ? `/api/deliverables/${encodeURIComponent(output.id)}/video` : null);
                const logUrl =
                  output.logUrl || (output.logPath ? `/api/deliverables/${encodeURIComponent(output.id)}/log` : null);
                return (
                  <article key={output.id} className="output-card">
                    <div className="output-head">
                      <div>
                        <strong>{output.name}</strong>
                        <span className="mono-meta">
                          {output.version ? `${output.version} · ` : ''}
                          {fmtRelativeTime(output.createdAt)}
                          {output.resolution ? ` · ${output.resolution}` : ''}
                          {output.pixelFormat ? ` · ${output.pixelFormat}` : ''}
                          {output.durationSeconds != null ? ` · ${fmtDuration(output.durationSeconds)}` : ''}
                          {output.sizeBytes != null ? ` · ${fmtFileSize(output.sizeBytes)}` : ''}
                          {output.renderElapsedSeconds != null ? ` · rendered in ${output.renderElapsedSeconds}s` : ''}
                        </span>
                      </div>
                      <div className="output-head-actions">
                        {output.validationStatus && (
                          <span className={`mini-pill ${output.validationStatus === 'pass' ? 'pill-ready' : 'pill-warn'}`}>
                            TECH: {output.validationStatus.toUpperCase()}
                          </span>
                        )}
                        {output.validationSummary && !output.validationSummary.visualVerified && (
                          <span className="mini-pill" title="Automated technical validation only; frame-level visual inspection has not been performed.">
                            VISUAL: NOT INSPECTED
                          </span>
                        )}
                        {logUrl && (
                          <a className="btn btn-ghost btn-sm" href={logUrl} target="_blank" rel="noreferrer">
                            Render log
                          </a>
                        )}
                        <span className={`state-tag tag-${output.status === 'ready' ? 'complete' : 'needs_input'}`}>
                          {output.status.toUpperCase()}
                        </span>
                      </div>
                    </div>

                    {output.renderOptions?.normalizeAudio && (
                      <span className="mono-meta">
                        Audio normalization: {output.renderOptions.targetLufs} LUFS / {output.renderOptions.targetTruePeak} dBTP
                      </span>
                    )}

                    {output.status === 'rendering' && typeof output.progress === 'number' && (
                      <div className="render-progress-bar">
                        <div className="render-progress-fill" style={{ width: `${Math.max(0, Math.min(100, output.progress))}%` }} />
                      </div>
                    )}

                    {videoUrl && (
                      <video className="output-preview" controls src={videoUrl} preload="metadata" />
                    )}

                    {output.verification && output.verification.length > 0 && (
                      <div className="output-checks">
                        {output.verification.map(check => (
                          <span
                            key={check.label}
                            className={`mini-pill ${check.status === 'pass' ? 'pill-ready' : 'pill-warn'}`}
                            title={check.detail}
                          >
                            {check.label}: {check.status} ({check.detail})
                          </span>
                        ))}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {/* Execution History */}
          <div className="exec-history-section">
            <div className="panel-head-inline">
              <div className="panel-head-title">
                <ShieldCheckIcon size={16} />
                <h2>Execution history</h2>
              </div>
              <span className="mono-meta">{history.length} job(s)</span>
            </div>

            {historyError && (
              <p className="render-error-line">Could not load execution history: {historyError}</p>
            )}

            {history.length === 0 ? (
              <p className="mono-meta">No orchestrated execution jobs recorded for this project yet.</p>
            ) : (
              <div className="exec-history-list">
                {history.map(job => {
                  const expanded = expandedJobId === job.id;
                  const statusClass =
                    job.status === 'completed'
                      ? 'tag-complete'
                      : job.status === 'failed'
                        ? 'tag-unavailable'
                        : 'tag-needs_input';
                  return (
                    <article key={job.id} className="exec-history-row">
                      <div className="exec-history-head">
                        <div>
                          <strong>
                            {job.edlVersion != null ? `EDL v${job.edlVersion}` : 'EDL'}
                            {job.edlHash ? ` (#${job.edlHash})` : ''}
                          </strong>
                          <span className="mono-meta">
                            {' · '}
                            {STAGE_LABELS[job.stage ?? job.phase] ?? job.stage}
                            {' · '}
                            {job.percent}%
                            {' · '}
                            {fmtRelativeTime(job.startedAt)}
                            {job.elapsedSeconds ? ` · ${job.elapsedSeconds.toFixed(1)}s` : ''}
                          </span>
                        </div>
                        <div className="output-head-actions">
                          {job.validation && (
                            <span className={`mini-pill ${job.validation.status === 'pass' ? 'pill-ready' : 'pill-warn'}`}>
                              VAL: {job.validation.status.toUpperCase()}
                            </span>
                          )}
                          <span className={`state-tag ${statusClass}`}>{job.status.toUpperCase()}</span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setExpandedJobId(expanded ? null : job.id)}
                          >
                            {expanded ? 'Hide details' : 'Details'}
                          </button>
                        </div>
                      </div>

                      {job.error && (
                        <p className="render-error-line">{job.error}</p>
                      )}

                      {expanded && (
                        <div className="exec-history-details">
                          <span className="mono-meta">
                            Job ID: {job.id}
                            {job.planSummary?.compositionMode ? ` · Mode: ${job.planSummary.compositionMode}` : ''}
                            {job.deliverableId ? ` · Deliverable: ${job.deliverableId.slice(0, 8)}` : ' · No deliverable registered'}
                          </span>
                          {job.logPath && (
                            <a
                              className="btn btn-ghost btn-sm"
                              href={`/api/executions/${encodeURIComponent(job.id)}/log`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Execution log
                            </a>
                          )}
                          {job.warnings && job.warnings.length > 0 && (
                            <div className="output-checks">
                              {job.warnings.map((w, i) => (
                                <span key={i} className="mini-pill pill-warn">{w}</span>
                              ))}
                            </div>
                          )}
                          {job.validation && (
                            <div className="exec-validation-summary">
                              <span className="mono-meta">
                                Technical validation: {job.validation.status.toUpperCase()} · Visual inspection: {job.validation.visualVerification.verified ? 'Verified' : 'Not performed'}
                              </span>
                              <div className="output-checks">
                                {job.validation.checks.map(c => (
                                  <span
                                    key={c.id}
                                    className={`mini-pill ${c.status === 'pass' ? 'pill-ready' : 'pill-warn'}`}
                                    title={c.detail}
                                  >
                                    {c.label}: {c.status}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Pre-render Verification Readiness */}
        <aside className="verification-panel">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <ShieldCheckIcon size={16} className="accent-icon" />
              <h2>Readiness checks</h2>
            </div>
            <span className="mono-meta">Live state</span>
          </div>

          <div className="check-list">
            {checks.map(check => (
              <div key={check.label} className={`check-row check-${check.status}`}>
                <span className={`check-icon check-${check.status}`}>
                  {check.status === 'pass' ? (
                    <CheckIcon size={12} />
                  ) : (
                    <AlertIcon size={12} />
                  )}
                </span>
                <div>
                  <strong>{check.label}</strong>
                  <p>{check.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
