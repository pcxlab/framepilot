import { useState } from 'react';
import type { AgentPlan, Deliverable, HealthStatus, Project, RenderJobStatus, RenderOptions } from '../types';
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

  const deliverables: Deliverable[] = project.deliverables ?? [];
  const stats = computeInventoryStats(project);
  const edl = project.edl ?? null;
  const edlApproved = Boolean(edl && edl.approval?.status === 'approved' && !edl.stale);
  const isRendering = renderJob?.status === 'running';
  const canRender = Boolean(health?.ffmpeg && edlApproved && !isRendering);

  const syncState = project.sync;
  const syncStatusLabel =
    syncState?.status === 'complete'
      ? 'pass'
      : syncState?.status === 'needs_review'
        ? 'warn'
        : 'warn';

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
        ? `EDL v${edl.version} (#${edl.edlHash}) approved and ready to render.`
        : edl
          ? `EDL v${edl.version} status: ${edl.stale ? 'stale' : edl.approval?.status ?? 'pending'}. Approve in EDL view before rendering.`
          : 'No EDL generated yet. Create and approve an EDL first.'
    },
    {
      label: 'Local FFmpeg binary',
      status: health?.ffmpeg ? 'pass' : 'warn',
      detail: health?.ffmpeg ? 'FFmpeg is installed on this machine and detected by the API.' : 'FFmpeg was not detected on PATH.'
    },
    {
      label: 'Render pipeline & preview streaming',
      status: health?.ffmpeg ? 'pass' : 'warn',
      detail: health?.ffmpeg
        ? 'Connected via POST /api/render with yuv420p normalization, configurable LUFS loudnorm, live progress, cancellation, and HTTP Range playback.'
        : 'Requires FFmpeg on PATH to execute renders.'
    },
    {
      label: 'Post-render technical verification',
      status: 'pass',
      detail: 'Automatically verifies container, h264 yuv420p resolution, timeline duration match, and AAC audio stream via FFprobe.'
    }
  ] as const;

  function handleRenderSubmit() {
    const parsedLufs = Number(targetLufs);
    const parsedTp = Number(targetTruePeak);
    onStartRender({
      normalizeAudio,
      targetLufs: Number.isFinite(parsedLufs) ? parsedLufs : -16,
      targetTruePeak: Number.isFinite(parsedTp) ? parsedTp : -1.5
    });
  }

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <span className="eyebrow">OUTPUTS &amp; VERIFICATION</span>
          <h1>Deliverables</h1>
          <p className="page-subtitle">
            Render the approved EDL locally, monitor progress, play outputs, and inspect verification results for <strong>{project.name}</strong>.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={onBackToWorkspace}>
          Return to workspace
        </button>
      </div>

      {/* Render Pipeline Controls */}
      <section className={`render-status-banner ${isRendering ? 'is-rendering' : edlApproved ? 'is-ready' : ''}`}>
        <div className="render-banner-left">
          <span className={`render-icon ${edlApproved ? 'is-ready' : ''}`}>
            {edlApproved ? <DeliverableIcon size={18} /> : <LockIcon size={18} />}
          </span>
          <div>
            <div className="render-title-row">
              <h2>
                {isRendering && renderJob
                  ? `Rendering EDL v${renderJob.edlVersion} (#${renderJob.edlHash}) — ${renderJob.percent}%`
                  : edlApproved && edl
                    ? `Ready to render EDL v${edl.version} (#${edl.edlHash})`
                    : 'Approve an EDL to render'}
              </h2>
              <span className={`state-tag ${isRendering ? 'tag-needs_input' : edlApproved ? 'tag-complete' : 'tag-unavailable'}`}>
                {isRendering ? renderJob?.phase?.toUpperCase() ?? 'RENDERING' : edlApproved ? 'APPROVED' : 'LOCKED'}
              </span>
            </div>
            <p>
              {isRendering && renderJob
                ? `${fmtDuration(renderJob.currentTimeSeconds)} / ${fmtDuration(renderJob.totalDurationSeconds)}${renderJob.speed ? ` · ${renderJob.speed}` : ''}${renderJob.frame ? ` · frame ${renderJob.frame}` : ''} · elapsed ${renderJob.elapsedSeconds.toFixed(1)}s`
                : edlApproved
                  ? 'Renders directly from the approved EDL without modifying EDL composition or synchronization records. Output normalized to standard yuv420p (BT.709).'
                  : !health?.ffmpeg
                    ? 'FFmpeg was not detected on PATH.'
                    : 'Only an approved, non-stale EDL can be rendered. Review and approve the plan in the EDL view first.'}
            </p>

            {isRendering && renderJob && (
              <div className="render-progress-bar render-banner-progress">
                <div className="render-progress-fill" style={{ width: `${Math.max(2, Math.min(100, renderJob.percent))}%` }} />
              </div>
            )}

            {!isRendering && renderJob && (renderJob.status === 'failed' || renderJob.status === 'cancelled') && renderJob.error && (
              <p className="render-error-line">
                {renderJob.status === 'cancelled' ? 'Cancelled: ' : 'Render failed: '}
                {renderJob.error}
              </p>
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
              Cancel render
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
                Approve an EDL and click <strong>Render approved EDL</strong> to produce a verified local MP4 deliverable with preview playback.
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
