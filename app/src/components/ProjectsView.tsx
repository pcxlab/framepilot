import { useState, type FormEvent } from 'react';
import type { ProjectDeletePreviewResponse, ProjectSummary } from '../types';
import { fmtFileSize, fmtRelativeTime } from '../format';
import { ArrowRightIcon, CheckIcon, FilmIcon, FolderIcon, PlusIcon } from './Icons';
import { PageHeader } from './PageHeader';
import { StoragePanel } from './StoragePanel';

type ProjectsViewProps = {
  projects: ProjectSummary[];
  activeProjectId: string | null;
  busy: boolean;
  onCreateProject: (name: string, description: string) => Promise<void>;
  onOpenProject: (projectId: string) => Promise<void>;
  onArchiveProject: (projectId: string) => Promise<{ ok: boolean; error?: string }>;
  onRestoreProject: (projectId: string) => Promise<{ ok: boolean; error?: string }>;
  onPreviewDeleteProject: (projectId: string) => Promise<ProjectDeletePreviewResponse | null>;
  onConfirmDeleteProject: (projectId: string, confirmationToken: string) => Promise<{ ok: boolean; error?: string }>;
  onEnterWorkspace: () => void;
};

export function ProjectsView({
  projects,
  activeProjectId,
  busy,
  onCreateProject,
  onOpenProject,
  onArchiveProject,
  onRestoreProject,
  onPreviewDeleteProject,
  onConfirmDeleteProject,
  onEnterWorkspace
}: ProjectsViewProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState<'active' | 'archived'>('active');
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [deletePreview, setDeletePreview] = useState<ProjectDeletePreviewResponse | null>(null);
  const [deleteNameInput, setDeleteNameInput] = useState('');
  const [submittingDelete, setSubmittingDelete] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);

  const activeProjects = projects.filter(p => !p.archived);
  const archivedProjects = projects.filter(p => Boolean(p.archived));
  const visibleProjects = filter === 'active' ? activeProjects : archivedProjects;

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
      <PageHeader
        eyebrow="LOCAL WORKSPACE"
        title="Projects"
        description="Create a production workspace or reopen a recent local project. Each project stores its own media inventory, stream choices, and editing brief."
      />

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
        <div className="panel-head-inline projects-section-head">
          <div className="panel-head-title">
            <FolderIcon size={16} />
            <h2 id="recent-projects-heading">Recent projects</h2>
          </div>
          <div className="projects-filter-bar" role="tablist" aria-label="Project list filter">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'active'}
              className={`storage-filter-chip ${filter === 'active' ? 'is-active' : ''}`}
              onClick={() => setFilter('active')}
            >
              Active ({activeProjects.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'archived'}
              className={`storage-filter-chip ${filter === 'archived' ? 'is-active' : ''}`}
              onClick={() => setFilter('archived')}
            >
              Archived ({archivedProjects.length})
            </button>
          </div>
        </div>

        {lifecycleError && (
          <div className="storage-alert is-error" role="alert">
            <div>
              <strong>Project action failed</strong>
              <p>{lifecycleError}</p>
            </div>
          </div>
        )}

        {visibleProjects.length === 0 ? (
          <div className="empty-state">
            <FolderIcon size={24} className="empty-icon-svg" />
            <h3>{filter === 'archived' ? 'No archived projects' : 'No local projects yet'}</h3>
            <p>
              {filter === 'archived'
                ? 'Archived projects remain safely stored here and can be restored anytime.'
                : 'Create your first project above to import media and work with the FramePilot agent.'}
            </p>
          </div>
        ) : (
          <div className="project-grid">
            {visibleProjects.map(item => {
              const isActive = item.id === activeProjectId || item.active;
              const isArchived = Boolean(item.archived);
              const isConfirmingArchive = confirmArchiveId === item.id;
              const isPreviewingDelete = deletePreview?.projectId === item.id;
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
                  className={`project-card ${isActive ? 'is-active' : ''} ${isArchived ? 'is-archived' : ''}`}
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
                      {isArchived && (
                        <span className="storage-mini-pill is-warn">Archived</span>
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
                    <div className="project-card-actions">
                      {isArchived ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || submittingDelete}
                          onClick={async () => {
                            setLifecycleError(null);
                            const res = await onRestoreProject(item.id);
                            if (!res.ok && res.error) setLifecycleError(res.error);
                          }}
                        >
                          Restore
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={`btn ${isActive ? 'btn-primary' : 'btn-secondary'} btn-sm`}
                          disabled={busy || submittingDelete}
                          onClick={() => isActive ? onEnterWorkspace() : void onOpenProject(item.id)}
                        >
                          <span>{isActive ? 'Open workspace' : 'Switch & open'}</span>
                          <ArrowRightIcon size={13} />
                        </button>
                      )}
                    </div>
                  </div>

                  {!isActive && (
                    <div className="project-card-lifecycle">
                      {!isConfirmingArchive && !isPreviewingDelete && (
                        <div className="source-footer-actions">
                          {!isArchived && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              disabled={busy || submittingDelete}
                              onClick={() => {
                                setLifecycleError(null);
                                setDeletePreview(null);
                                setConfirmArchiveId(item.id);
                              }}
                            >
                              Archive
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs source-delete-btn"
                            disabled={busy || submittingDelete}
                            onClick={async () => {
                              setLifecycleError(null);
                              setConfirmArchiveId(null);
                              setDeleteNameInput('');
                              const prev = await onPreviewDeleteProject(item.id);
                              if (prev) setDeletePreview(prev);
                            }}
                          >
                            Delete project
                          </button>
                        </div>
                      )}

                      {isConfirmingArchive && (
                        <div className="source-unlink-confirm" role="alertdialog" aria-label={`Archive ${item.name}`}>
                          <span className="source-unlink-copy">
                            Archive “{item.name}”? Media, EDL, sync, deliverables, and history stay untouched and can be restored anytime.
                          </span>
                          <div className="media-relink-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={busy}
                              onClick={async () => {
                                const res = await onArchiveProject(item.id);
                                setConfirmArchiveId(null);
                                if (!res.ok && res.error) setLifecycleError(res.error);
                              }}
                            >
                              Confirm archive
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmArchiveId(null)}>
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      {isPreviewingDelete && deletePreview && (
                        <div className={deletePreview.eligible ? 'source-delete-confirm' : 'source-delete-blocked'} role="alertdialog" aria-label={`Delete preview for ${item.name}`}>
                          <strong>
                            {deletePreview.eligible ? 'Permanent project deletion' : 'Project deletion blocked'}
                          </strong>
                          <span className="source-delete-copy">
                            <strong>{deletePreview.projectName ?? item.name}</strong> (<code>{item.id}</code>) ·{' '}
                            {deletePreview.candidateCount} file{deletePreview.candidateCount === 1 ? '' : 's'},{' '}
                            {deletePreview.candidateDirectoryCount} folder{deletePreview.candidateDirectoryCount === 1 ? '' : 's'} ({fmtFileSize(deletePreview.totalCandidateBytes)})
                          </span>
                          {deletePreview.retainedFiles.length > 0 && (
                            <span className="storage-muted">
                              Retained (never deleted): {deletePreview.retainedFiles.map(f => f.name).join(', ')}
                            </span>
                          )}
                          {!deletePreview.eligible ? (
                            <ul className="storage-warning-list">
                              {deletePreview.blockers.map((b, i) => (
                                <li key={`${b.code}-${i}`}>
                                  <code>{b.code}</code>: {b.message}
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <>
                              <span className="source-delete-copy">
                                This permanently deletes this project’s snapshot and project-owned files. Type <strong>{deletePreview.projectName ?? item.name}</strong> to confirm.
                              </span>
                              <input
                                type="text"
                                className="project-delete-input"
                                placeholder="Type exact project name"
                                value={deleteNameInput}
                                disabled={busy || submittingDelete}
                                onChange={e => setDeleteNameInput(e.target.value)}
                              />
                            </>
                          )}
                          <div className="media-relink-actions">
                            {deletePreview.eligible && deletePreview.confirmationToken && (
                              <button
                                type="button"
                                className="btn btn-danger btn-xs"
                                disabled={
                                  busy ||
                                  submittingDelete ||
                                  deleteNameInput.trim() !== (deletePreview.projectName ?? item.name)
                                }
                                onClick={async () => {
                                  setSubmittingDelete(true);
                                  try {
                                    const res = await onConfirmDeleteProject(item.id, deletePreview.confirmationToken!);
                                    if (res.ok) {
                                      setDeletePreview(null);
                                      setDeleteNameInput('');
                                    } else if (res.error) {
                                      setLifecycleError(res.error);
                                    }
                                  } finally {
                                    setSubmittingDelete(false);
                                  }
                                }}
                              >
                                {submittingDelete ? 'Deleting…' : 'Permanently delete project'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              disabled={submittingDelete}
                              onClick={() => {
                                setDeletePreview(null);
                                setDeleteNameInput('');
                              }}
                            >
                              Cancel
                            </button>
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
      </section>

      <StoragePanel />
    </div>
  );
}
