import type { AgentPlan, Deliverable, HealthStatus, Project } from '../types';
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
  onBackToWorkspace: () => void;
};

export function DeliverablesView({
  project,
  plan,
  health,
  onBackToWorkspace
}: DeliverablesViewProps) {
  const deliverables: Deliverable[] = project.deliverables ?? [];
  const stats = computeInventoryStats(project);
  const inventoryApproved = project.agentState?.approvals?.['approve-inventory'] === 'approved';

  const checks = [
    {
      label: 'Local media imported',
      status: stats.sources > 0 ? 'pass' : 'warn',
      detail: stats.sources > 0 ? `${stats.sources} source file(s) available in workspace.` : 'Import at least one source video or audio file.'
    },
    {
      label: 'Active video stream selected',
      status: stats.enabledVideo > 0 ? 'pass' : 'warn',
      detail: stats.enabledVideo > 0 ? `${stats.enabledVideo} video stream(s) enabled.` : 'Enable at least one video stream.'
    },
    {
      label: 'Active audio stream selected',
      status: stats.enabledAudio > 0 ? 'pass' : 'warn',
      detail: stats.enabledAudio > 0
        ? `${stats.enabledAudio} audio stream(s) enabled${stats.hasPrimaryAudio ? ' (primary assigned)' : ' (no primary audio set)'}.`
        : 'Enable an audio stream if your deliverable requires sound.'
    },
    {
      label: 'Stream roles assigned',
      status: stats.rolesReady ? 'pass' : 'warn',
      detail: stats.rolesReady
        ? 'All enabled streams have explicit roles.'
        : `${stats.unassignedEnabled} enabled stream(s) still unassigned.`
    },
    {
      label: 'User inventory approval',
      status: inventoryApproved ? 'pass' : 'warn',
      detail: inventoryApproved ? 'Confirmed in Editing Agent.' : 'Confirm your source inventory inside the Workspace.'
    },
    {
      label: 'Local FFmpeg binary',
      status: health?.ffmpeg ? 'pass' : 'warn',
      detail: health?.ffmpeg ? 'FFmpeg is installed on this machine and detected by the API.' : 'FFmpeg was not detected on PATH.'
    },
    {
      label: 'Automated render pipeline',
      status: 'planned',
      detail: 'Render queue, progress streaming, and FFmpeg execution are not yet implemented in the backend.'
    },
    {
      label: 'Post-render A/V verification',
      status: 'planned',
      detail: 'Automated duration, loudness, black-frame, and codec verification are planned after rendering.'
    }
  ] as const;

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <span className="eyebrow">OUTPUTS &amp; VERIFICATION</span>
          <h1>Deliverables</h1>
          <p className="page-subtitle">
            Track rendered exports, previews, revision history, and verification checks for <strong>{project.name}</strong>.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={onBackToWorkspace}>
          Return to workspace
        </button>
      </div>

      {/* Render Pipeline Status Banner */}
      <section className="render-status-banner">
        <div className="render-banner-left">
          <span className="render-icon">
            <LockIcon size={18} />
          </span>
          <div>
            <div className="render-title-row">
              <h2>Render engine not yet connected</h2>
              <span className="state-tag tag-unavailable">PLANNED MILESTONE</span>
            </div>
            <p>
              {health?.ffmpeg
                ? 'FFmpeg is available locally, but the automated edit-decision and render-execution backend endpoints are not wired up yet. No fake renders are generated.'
                : 'Install FFmpeg on PATH to prepare for local rendering. Automated render endpoints are not wired up yet.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled
          title="Rendering is unavailable until the backend FFmpeg execution milestone is implemented"
        >
          Export unavailable
        </button>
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
                Once automated rendering is added to the local engine, generated videos, live render progress, playable previews, and revision history will appear here.
              </p>
              {plan && (
                <span className="mono-meta">Current plan status: {plan.nextAction}</span>
              )}
            </div>
          ) : (
            <div className="output-list">
              {deliverables.map(output => (
                <article key={output.id} className="output-card">
                  <div className="output-head">
                    <div>
                      <strong>{output.name}</strong>
                      <span className="mono-meta">
                        {output.version ? `${output.version} · ` : ''}
                        {fmtRelativeTime(output.createdAt)}
                        {output.resolution ? ` · ${output.resolution}` : ''}
                        {output.durationSeconds != null ? ` · ${fmtDuration(output.durationSeconds)}` : ''}
                        {output.sizeBytes != null ? ` · ${fmtFileSize(output.sizeBytes)}` : ''}
                      </span>
                    </div>
                    <span className={`state-tag tag-${output.status === 'ready' ? 'complete' : 'needs_input'}`}>
                      {output.status.toUpperCase()}
                    </span>
                  </div>

                  {output.status === 'rendering' && typeof output.progress === 'number' && (
                    <div className="render-progress-bar">
                      <div className="render-progress-fill" style={{ width: `${Math.max(0, Math.min(100, output.progress))}%` }} />
                    </div>
                  )}

                  {output.previewUrl && (
                    <video className="output-preview" controls src={output.previewUrl} preload="metadata" />
                  )}

                  {output.verification && output.verification.length > 0 && (
                    <div className="output-checks">
                      {output.verification.map(check => (
                        <span key={check.label} className={`mini-pill ${check.status === 'pass' ? 'pill-ready' : 'pill-warn'}`}>
                          {check.label}: {check.status}
                        </span>
                      ))}
                    </div>
                  )}
                </article>
              ))}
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
                  ) : check.status === 'warn' ? (
                    <AlertIcon size={12} />
                  ) : (
                    <LockIcon size={11} />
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
