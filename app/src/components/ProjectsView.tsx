import { useState, type FormEvent } from 'react';
import type { ProjectSummary } from '../types';
import { fmtRelativeTime } from '../format';
import { ArrowRightIcon, CheckIcon, FilmIcon, FolderIcon, PlusIcon } from './Icons';

type ProjectsViewProps = {
  projects: ProjectSummary[];
  activeProjectId: string | null;
  busy: boolean;
  onCreateProject: (name: string, description: string) => Promise<void>;
  onOpenProject: (projectId: string) => Promise<void>;
  onEnterWorkspace: () => void;
};

export function ProjectsView({
  projects,
  activeProjectId,
  busy,
  onCreateProject,
  onOpenProject,
  onEnterWorkspace
}: ProjectsViewProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [creating, setCreating] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setCreating(true);
    try {
      await onCreateProject(trimmed, description.trim());
      setName('');
      setDescription('');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <span className="eyebrow">LOCAL WORKSPACE</span>
          <h1>Projects</h1>
          <p className="page-subtitle">
            Create a production workspace or reopen a recent local project. Each project stores its own media inventory, stream choices, and editing brief.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={onEnterWorkspace}>
          <span>Current workspace</span>
          <ArrowRightIcon size={15} />
        </button>
      </div>

      <section className="create-project-panel" aria-labelledby="new-project-heading">
        <div className="panel-head-inline">
          <div className="panel-head-title">
            <PlusIcon size={16} className="accent-icon" />
            <h2 id="new-project-heading">New project</h2>
          </div>
          <span className="mono-meta">Stored locally in workspace/</span>
        </div>

        <form className="create-project-form" onSubmit={e => void handleSubmit(e)}>
          <div className="field-group">
            <label htmlFor="project-name-input">Project name</label>
            <input
              id="project-name-input"
              type="text"
              placeholder="e.g. Launch keynote edit, Podcast Ep. 14"
              value={name}
              onChange={e => setName(e.target.value)}
              maxLength={120}
              disabled={busy || creating}
              required
            />
          </div>
          <div className="field-group field-grow">
            <label htmlFor="project-desc-input">Production brief <span className="label-optional">optional</span></label>
            <input
              id="project-desc-input"
              type="text"
              placeholder="Target outcome, audience, or source notes"
              value={description}
              onChange={e => setDescription(e.target.value)}
              maxLength={500}
              disabled={busy || creating}
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary create-submit"
            disabled={busy || creating || !name.trim()}
          >
            <PlusIcon size={15} />
            <span>{creating ? 'Creating…' : 'Create & open'}</span>
          </button>
        </form>
      </section>

      <section className="projects-section" aria-labelledby="recent-projects-heading">
        <div className="panel-head-inline">
          <div className="panel-head-title">
            <FolderIcon size={16} />
            <h2 id="recent-projects-heading">Recent projects</h2>
          </div>
          <span className="mono-meta">{projects.length} local project{projects.length === 1 ? '' : 's'}</span>
        </div>

        {projects.length === 0 ? (
          <div className="empty-state">
            <FolderIcon size={24} className="empty-icon-svg" />
            <h3>No local projects yet</h3>
            <p>Create your first project above to import media and work with the FramePilot agent.</p>
          </div>
        ) : (
          <div className="project-grid">
            {projects.map(item => {
              const isActive = item.id === activeProjectId || item.active;
              const statusText =
                item.mediaCount === 0
                  ? 'No media'
                  : item.unclassifiedStreamCount > 0
                    ? `${item.unclassifiedStreamCount} unclassified`
                    : item.classificationReady
                      ? 'Ready'
                      : 'Needs Primary';

              return (
                <article
                  key={item.id}
                  className={`project-card ${isActive ? 'is-active' : ''}`}
                >
                  <div className="project-card-top">
                    <div className="project-card-title-row">
                      <h3>{item.name}</h3>
                      {isActive && (
                        <span className="badge badge-lime">
                          <CheckIcon size={11} />
                          Active
                        </span>
                      )}
                    </div>
                    <p className="project-card-desc">
                      {item.description || 'No production brief added yet.'}
                    </p>
                  </div>

                  <div className="project-card-stats">
                    <div>
                      <span className="stat-label">SOURCES</span>
                      <span className="stat-val">{item.mediaCount}</span>
                    </div>
                    <div>
                      <span className="stat-label">STREAMS</span>
                      <span className="stat-val">{item.enabledStreamCount}/{item.streamCount}</span>
                    </div>
                    <div>
                      <span className="stat-label">A / S / P</span>
                      <span className="stat-val">
                        {item.audioCategoryCount} / {item.screenCategoryCount} / {item.presenterCategoryCount}
                      </span>
                    </div>
                    <div>
                      <span className="stat-label">STATUS</span>
                      <span className={`stat-val ${item.mediaCount > 0 && item.classificationReady ? 'text-lime' : ''}`}>
                        {statusText}
                      </span>
                    </div>
                  </div>

                  <div className="project-card-footer">
                    <span className="mono-meta">
                      <FilmIcon size={12} /> Updated {fmtRelativeTime(item.updatedAt)}
                    </span>
                    <button
                      type="button"
                      className={`btn ${isActive ? 'btn-primary' : 'btn-secondary'} btn-sm`}
                      disabled={busy}
                      onClick={() => isActive ? onEnterWorkspace() : void onOpenProject(item.id)}
                    >
                      <span>{isActive ? 'Open workspace' : 'Switch & open'}</span>
                      <ArrowRightIcon size={13} />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
