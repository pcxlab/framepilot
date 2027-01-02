import type { ReactNode } from 'react';
import type { HealthStatus, Project, WorkspaceView } from '../types';
import {
  BrandMark,
  DeliverableIcon,
  FileDataIcon,
  FolderIcon,
  PanelCollapseIcon,
  PanelExpandIcon,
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
  collapsed?: boolean;
  onToggleCollapse?: () => void;
};

type NavItemDef = {
  id: WorkspaceView;
  label: string;
  icon: ReactNode;
  count?: number;
  showDot?: boolean;
  dotTitle?: string;
};

export function Sidebar({
  view,
  onSelectView,
  project,
  projectCount,
  deliverableCount,
  health,
  needsAttention,
  collapsed = false,
  onToggleCollapse
}: SidebarProps) {
  const engineOk = health?.status === 'ok';
  const ffprobeOk = Boolean(health?.ffprobe);
  const ffmpegOk = Boolean(health?.ffmpeg);
  const engineLabel = engineOk ? 'Local Engine Online' : 'Engine Offline';
  const engineSummary = `${engineLabel} · ffprobe ${ffprobeOk ? 'ready' : 'missing'} · ffmpeg ${ffmpegOk ? 'found' : 'missing'}`;
  const hasActiveProject = Boolean(project?.name);
  const activeProjectName = hasActiveProject ? project!.name : 'No active project';
  const activeProjectTooltip = hasActiveProject
    ? `Active project: ${project!.name}`
    : 'No active project';

  const navItems: NavItemDef[] = [
    { id: 'projects', label: 'Projects', icon: <FolderIcon size={16} />, count: projectCount },
    {
      id: 'workspace',
      label: 'Workspace',
      icon: <WorkspaceIcon size={16} />,
      showDot: needsAttention && view !== 'workspace',
      dotTitle: 'Agent needs input or approval'
    },
    { id: 'sync', label: 'Sync', icon: <SyncIcon size={16} /> },
    { id: 'edl', label: 'EDL Plan', icon: <FileDataIcon size={16} /> },
    { id: 'intelligence', label: 'Intelligence', icon: <SparkIcon size={16} /> },
    { id: 'deliverables', label: 'Deliverables', icon: <DeliverableIcon size={16} />, count: deliverableCount }
  ];

  function renderNavButton(item: NavItemDef) {
    const isActive = view === item.id;
    const tooltipText =
      item.count !== undefined ? `${item.label} (${item.count})` : item.label;

    return (
      <button
        key={item.id}
        type="button"
        className={`nav-item ${isActive ? 'is-active' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        data-tooltip={collapsed ? tooltipText : undefined}
        title={collapsed ? tooltipText : undefined}
        onClick={() => onSelectView(item.id)}
      >
        <span className="nav-item-icon">{item.icon}</span>
        <span className={collapsed ? 'sr-only' : 'nav-item-label'}>{item.label}</span>
        {item.showDot && (
          <span className="nav-dot" title={item.dotTitle} aria-hidden="true" />
        )}
        {!collapsed && item.count !== undefined && (
          <span className="nav-count">{item.count}</span>
        )}
      </button>
    );
  }

  return (
    <aside
      className={`sidebar ${collapsed ? 'is-collapsed' : ''}`}
      aria-label="Primary navigation"
    >
      <div className="brand-row">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <BrandMark size={collapsed ? 18 : 20} />
          </span>
          {!collapsed && (
            <div className="brand-text">
              <span className="brand-name">FramePilot</span>
              <span className="brand-sub">Agent Video Studio</span>
            </div>
          )}
        </div>
        {onToggleCollapse && (
          <button
            type="button"
            className="sidebar-toggle-btn"
            onClick={onToggleCollapse}
            aria-expanded={!collapsed}
            aria-controls="sidebar-nav"
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            data-tooltip={collapsed ? 'Expand sidebar' : undefined}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <PanelExpandIcon size={16} /> : <PanelCollapseIcon size={16} />}
          </button>
        )}
      </div>

      <nav id="sidebar-nav" className="nav-group" aria-label="Workspace sections">
        {navItems.map(renderNavButton)}
      </nav>

      <div className="sidebar-bottom">
        <div
          className={`sidebar-project-context ${hasActiveProject ? '' : 'is-empty'}`}
          role="status"
          tabIndex={collapsed ? 0 : undefined}
          aria-label={activeProjectTooltip}
          title={activeProjectTooltip}
          data-tooltip={collapsed ? activeProjectTooltip : undefined}
        >
          <span className="sidebar-project-icon" aria-hidden="true">
            <FolderIcon size={15} />
          </span>
          {!collapsed && (
            <span className="sidebar-project-name">{activeProjectName}</span>
          )}
        </div>

        <div className="sidebar-footer">
          {collapsed ? (
            <div
              className="engine-compact"
              role="status"
              tabIndex={0}
              aria-label={engineSummary}
              title={engineSummary}
              data-tooltip={engineSummary}
            >
              <span className={`status-dot ${engineOk ? 'is-live' : 'is-off'}`} />
            </div>
          ) : (
            <>
              <div className="engine-status-row">
                <span className={`status-dot ${engineOk ? 'is-live' : 'is-off'}`} />
                <span className="engine-status-label">{engineLabel}</span>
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
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
