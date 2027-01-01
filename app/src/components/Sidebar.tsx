import type { HealthStatus, Project, WorkspaceView } from '../types';
import {
  BrandMark,
  DeliverableIcon,
  FileDataIcon,
  FolderIcon,
  SparkIcon,
  SyncIcon,
  WorkspaceIcon
} from './Icons';

type SidebarProps = {
  view: WorkspaceView;
  onSelectView: (view: WorkspaceView) => void;
  project: Project | null;
  projectCount: number;
  mediaCount: number;
  deliverableCount: number;
  health: HealthStatus | null;
  needsAttention: boolean;
};

export function Sidebar({
  view,
  onSelectView,
  project,
  projectCount,
  mediaCount,
  deliverableCount,
  health,
  needsAttention
}: SidebarProps) {
  const engineOk = health?.status === 'ok';
  const ffprobeOk = Boolean(health?.ffprobe);
  const ffmpegOk = Boolean(health?.ffmpeg);

  return (
    <aside className="sidebar" aria-label="Primary navigation">
      <div className="brand">
        <span className="brand-mark">
          <BrandMark size={20} />
        </span>
        <div className="brand-text">
          <span className="brand-name">FramePilot</span>
          <span className="brand-sub">Agent Video Studio</span>
        </div>
      </div>

      <button
        type="button"
        className="project-pill"
        onClick={() => onSelectView('projects')}
        title="Switch or create a project"
      >
        <span className="project-pill-label">ACTIVE PROJECT</span>
        <span className="project-pill-name">{project?.name ?? 'Loading…'}</span>
        <span className="project-pill-meta">
          {mediaCount} source{mediaCount === 1 ? '' : 's'} · Switch
        </span>
      </button>

      <nav className="nav-group">
        <span className="nav-section-label">PRODUCTION</span>
        <button
          type="button"
          className={`nav-item ${view === 'workspace' ? 'is-active' : ''}`}
          onClick={() => onSelectView('workspace')}
        >
          <WorkspaceIcon size={16} />
          <span>Workspace</span>
          {needsAttention && view !== 'workspace' && (
            <span className="nav-dot" title="Agent needs input or approval" />
          )}
        </button>

        <button
          type="button"
          className={`nav-item ${view === 'sync' ? 'is-active' : ''}`}
          onClick={() => onSelectView('sync')}
        >
          <SyncIcon size={16} />
          <span>Sync</span>
        </button>

        <button
          type="button"
          className={`nav-item ${view === 'edl' ? 'is-active' : ''}`}
          onClick={() => onSelectView('edl')}
        >
          <FileDataIcon size={16} />
          <span>EDL Plan</span>
        </button>

        <button
          type="button"
          className={`nav-item ${view === 'intelligence' ? 'is-active' : ''}`}
          onClick={() => onSelectView('intelligence')}
        >
          <SparkIcon size={16} />
          <span>Intelligence</span>
        </button>

        <button
          type="button"
          className={`nav-item ${view === 'projects' ? 'is-active' : ''}`}
          onClick={() => onSelectView('projects')}
        >
          <FolderIcon size={16} />
          <span>Projects</span>
          <span className="nav-count">{projectCount}</span>
        </button>

        <button
          type="button"
          className={`nav-item ${view === 'deliverables' ? 'is-active' : ''}`}
          onClick={() => onSelectView('deliverables')}
        >
          <DeliverableIcon size={16} />
          <span>Deliverables</span>
          <span className="nav-count">{deliverableCount}</span>
        </button>
      </nav>

      <div className="sidebar-footer">
        <div className="engine-status-row">
          <span className={`status-dot ${engineOk ? 'is-live' : 'is-off'}`} />
          <span className="engine-status-label">
            {engineOk ? 'Local Engine Online' : 'Engine Offline'}
          </span>
        </div>
        <div className="engine-binaries">
          <span className={`bin-chip ${ffprobeOk ? 'is-ok' : 'is-miss'}`}>
            ffprobe {ffprobeOk ? 'ready' : 'missing'}
          </span>
          <span className={`bin-chip ${ffmpegOk ? 'is-ok' : 'is-miss'}`}>
            ffmpeg {ffmpegOk ? 'found' : 'missing'}
          </span>
        </div>
        <div className="sidebar-privacy">All media stays on this machine</div>
      </div>
    </aside>
  );
}
