import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type {
  Media,
  MediaAvailabilityItem,
  MediaDeletePreviewResponse,
  MediaImportMode,
  ProductionCategory,
  Stream,
  StreamPatch,
  UploadProgressState
} from '../types';
import {
  CATEGORY_LABELS,
  PRODUCTION_CATEGORIES,
  allowedCategoriesForStreamType,
  computeProductionSummary,
  fmtBitRate,
  fmtDuration,
  fmtFileSize,
  isEligibleStream,
  isUnclassified,
  summarizeStreamSpecs
} from '../format';
import {
  AudioIcon,
  ChevronDownIcon,
  FileDataIcon,
  FilmIcon,
  LockIcon,
  UploadIcon
} from './Icons';

type FilterKey = 'all' | 'enabled' | 'excluded' | 'unclassified';

type MediaInventoryPanelProps = {
  media: Media[];
  availabilityByMediaId?: Record<string, MediaAvailabilityItem>;
  busy: boolean;
  uploadState: UploadProgressState | null;
  maxUploadBytes?: number;
  onImportFiles: (files: FileList | null) => Promise<void>;
  onImportLocalMode: (mode: MediaImportMode) => Promise<void>;
  onNotifyReferenceDropBlocked: () => void;
  onPickRelinkFile: (mediaId: string) => Promise<{ filePath: string; name: string; targetProjectId: string } | null>;
  onConfirmRelink: (
    mediaId: string,
    payload: { filePath: string; confirmExternalTransition?: boolean; targetProjectId?: string }
  ) => Promise<{ ok: boolean; needsExternalConfirm?: boolean; message?: string }>;
  onUnlinkMedia: (mediaId: string) => Promise<{ ok: boolean; error?: string }>;
  onPreviewDeleteMedia: (mediaId: string) => Promise<MediaDeletePreviewResponse | null>;
  onConfirmDeleteMedia: (mediaId: string, confirmationToken: string) => Promise<{ ok: boolean; error?: string }>;
  onCancelUpload: () => void;
  onUpdateStream: (mediaId: string, streamId: string, patch: StreamPatch) => Promise<void>;
};

export function MediaInventoryPanel({
  media,
  availabilityByMediaId = {},
  busy,
  uploadState,
  maxUploadBytes,
  onImportFiles,
  onImportLocalMode,
  onNotifyReferenceDropBlocked,
  onPickRelinkFile,
  onConfirmRelink,
  onUnlinkMedia,
  onPreviewDeleteMedia,
  onConfirmDeleteMedia,
  onCancelUpload,
  onUpdateStream
}: MediaInventoryPanelProps) {
  const [expanded, setExpanded] = useState<string[]>(() => (media.length === 1 ? [media[0].id] : []));
  const [filter, setFilter] = useState<FilterKey>('all');
  const [importMode, setImportMode] = useState<MediaImportMode>('reference');
  const [isDragging, setIsDragging] = useState(false);
  const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
  const [unlinkErrorById, setUnlinkErrorById] = useState<Record<string, string>>({});
  const [deletePreviewById, setDeletePreviewById] = useState<Record<string, MediaDeletePreviewResponse>>({});
  const [deleteErrorById, setDeleteErrorById] = useState<Record<string, string>>({});
  const [pendingRelink, setPendingRelink] = useState<{
    mediaId: string;
    filePath: string;
    fileName: string;
    targetProjectId: string;
    needsExternalConfirm: boolean;
    message?: string;
  } | null>(null);

  const summary = useMemo(() => {
    const all = media.flatMap(m => m.streams);
    return {
      sources: media.length,
      total: all.length,
      enabled: all.filter(s => s.enabled).length,
      excluded: all.filter(s => !s.enabled).length,
      unclassified: all.filter(s => s.enabled && isUnclassified(s)).length,
      video: all.filter(s => s.type === 'video').length,
      audio: all.filter(s => s.type === 'audio').length
    };
  }, [media]);

  const production = useMemo(
    () => computeProductionSummary({ id: '', name: '', media }),
    [media]
  );

  function toggleExpand(mediaId: string) {
    setExpanded(current =>
      current.includes(mediaId) ? current.filter(id => id !== mediaId) : [...current, mediaId]
    );
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    if (busy) return;
    if (e.dataTransfer.files?.length) {
      if (importMode === 'reference') {
        onNotifyReferenceDropBlocked();
        return;
      }
      void onImportFiles(e.dataTransfer.files);
    }
  }

  function filterStreams(streams: Stream[]): Stream[] {
    if (filter === 'enabled') return streams.filter(s => s.enabled);
    if (filter === 'excluded') return streams.filter(s => !s.enabled);
    if (filter === 'unclassified') return streams.filter(s => s.enabled && isUnclassified(s));
    return streams;
  }

  const visibleMedia = media.filter(item => {
    if (filter === 'all') return true;
    return filterStreams(item.streams).length > 0;
  });

  return (
    <section
      className={`inventory-panel ${isDragging ? 'is-dragging' : ''}`}
      onDragOver={e => { e.preventDefault(); if (!busy) setIsDragging(true); }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDragging(false); }}
      onDrop={handleDrop}
      aria-label="Production sources and stream inventory"
    >
      <div className="inventory-header">
        <div>
          <span className="eyebrow">PRODUCTION SOURCES</span>
          <h2>Media &amp; streams</h2>
        </div>
        {importMode === 'reference' ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm upload-trigger"
            disabled={busy}
            onClick={() => void onImportLocalMode('reference')}
          >
            <UploadIcon size={14} />
            <span>Import media</span>
          </button>
        ) : (
          <label className={`btn btn-secondary btn-sm upload-trigger ${busy ? 'is-disabled' : ''}`}>
            <UploadIcon size={14} />
            <span>Copy media</span>
            <input
              type="file"
              multiple
              accept="video/*,audio/*,.mkv,.mov,.mp4,.wav,.mp3,.m4a,.webm,.flac,.aac,.ogg"
              disabled={busy}
              onChange={e => {
                void onImportFiles(e.target.files);
                e.currentTarget.value = '';
              }}
            />
          </label>
        )}
      </div>

      <div className="import-mode-bar" role="radiogroup" aria-label="Media import mode">
        <button
          type="button"
          role="radio"
          aria-checked={importMode === 'reference'}
          className={`import-mode-option ${importMode === 'reference' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => setImportMode('reference')}
        >
          <span className="import-mode-title">
            Reference original <span className="import-mode-default">Default</span>
          </span>
          <span className="import-mode-desc">Use the file in its current location. No copy is made.</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={importMode === 'copy'}
          className={`import-mode-option ${importMode === 'copy' ? 'is-active' : ''}`}
          disabled={busy}
          onClick={() => setImportMode('copy')}
        >
          <span className="import-mode-title">Copy into project</span>
          <span className="import-mode-desc">Copy the file into this project’s managed storage.</span>
        </button>
      </div>

      {/* Production Categories Overview: Audio / Screen / Presenter */}
      {media.length > 0 && (
        <div className="production-overview" aria-label="Production category assignments">
          {PRODUCTION_CATEGORIES.map(cat => {
            const info = production.categories[cat];
            const items = [
              ...(info.primary ? [info.primary] : []),
              ...info.secondaries
            ];
            return (
              <div className="category-group" key={cat}>
                <div className="category-group-head">
                  <span className={`category-dot cat-${cat}`} />
                  <span className="category-name">{CATEGORY_LABELS[cat]}</span>
                  <span className="category-count">
                    {info.total === 0
                      ? 'None'
                      : info.primary
                        ? `${info.enabled} active`
                        : 'No Primary'}
                  </span>
                </div>
                {items.length > 0 ? (
                  <div className="category-items">
                    {items.map(ref => (
                      <div
                        key={ref.streamId}
                        className={`category-chip ${ref.priority === 'primary' ? 'is-primary' : 'is-secondary'} ${ref.enabled ? '' : 'is-excluded'}`}
                      >
                        <span className={`priority-pill prio-${ref.priority ?? 'secondary'}`}>
                          {ref.priority === 'primary' ? 'P' : 'S'}
                        </span>
                        <span className="category-chip-label" title={`${ref.mediaName} #${ref.streamIndex}`}>
                          {ref.mediaName}
                          <span className="chip-stream-idx">#{ref.streamIndex}</span>
                          {ref.sourceLabel && <span className="chip-custom-label">· {ref.sourceLabel}</span>}
                        </span>
                        {ref.syncReference && (
                          <span className="sync-mini-badge" title="Designated sync reference (sync not yet run)">
                            SYNC
                          </span>
                        )}
                        {ref.priority !== 'primary' && (
                          <button
                            type="button"
                            className="promote-btn"
                            title={`Make ${ref.mediaName} #${ref.streamIndex} Primary ${CATEGORY_LABELS[cat]}`}
                            disabled={busy}
                            onClick={() => void onUpdateStream(ref.mediaId, ref.streamId, { priority: 'primary' })}
                          >
                            Primary
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="category-empty-hint">No {CATEGORY_LABELS[cat].toLowerCase()} streams assigned</div>
                )}
              </div>
            );
          })}

          <div className="sync-ref-strip">
            <div className="sync-ref-head">
              <span className="sync-ref-label">SYNC REFERENCE</span>
              <span className="sync-ref-note">
                <LockIcon size={10} /> Optional · Independent of Primary
              </span>
            </div>
            {production.syncReference ? (
              <div className="sync-ref-active">
                <span className="sync-ref-value">
                  {production.syncReference.mediaName} #{production.syncReference.streamIndex}
                  {production.syncReference.sourceLabel ? ` (${production.syncReference.sourceLabel})` : ''}
                </span>
                <button
                  type="button"
                  className="link-btn btn-xs"
                  disabled={busy}
                  onClick={() =>
                    void onUpdateStream(
                      production.syncReference!.mediaId,
                      production.syncReference!.streamId,
                      { syncReference: false }
                    )
                  }
                >
                  Clear
                </button>
              </div>
            ) : (
              <span className="sync-ref-none">None designated · Sync engine not yet implemented</span>
            )}
          </div>
        </div>
      )}

      <div className="inventory-stats">
        <div className="inv-stat">
          <span>FILES</span>
          <strong>{summary.sources}</strong>
        </div>
        <div className="inv-stat">
          <span>VIDEO</span>
          <strong>{summary.video}</strong>
        </div>
        <div className="inv-stat">
          <span>AUDIO</span>
          <strong>{summary.audio}</strong>
        </div>
        <div className="inv-stat">
          <span>ACTIVE</span>
          <strong className={summary.enabled > 0 ? 'text-lime' : ''}>
            {summary.enabled}/{summary.total}
          </strong>
        </div>
      </div>

      {media.length > 0 && (
        <div className="filter-bar" role="tablist" aria-label="Filter streams">
          {([
            ['all', `All (${summary.total})`],
            ['enabled', `Selected (${summary.enabled})`],
            ['excluded', `Excluded (${summary.excluded})`],
            ['unclassified', `Unclassified (${summary.unclassified})`]
          ] as [FilterKey, string][]).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={`filter-chip ${filter === key ? 'is-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {uploadState && (() => {
        const pct = uploadState.totalBytes > 0
          ? Math.min(100, Math.round((uploadState.loadedBytes / uploadState.totalBytes) * 100))
          : 0;
        const speedLabel = uploadState.bytesPerSecond && uploadState.bytesPerSecond > 0
          ? `${fmtFileSize(uploadState.bytesPerSecond)}/s`
          : null;
        return (
          <div className="upload-progress-card" role="status" aria-live="polite">
            <div className="upload-progress-top">
              <div className="upload-progress-title">
                <span className="spinner-dot" />
                <span className="upload-progress-name" title={uploadState.fileName}>
                  {uploadState.phase === 'probing'
                    ? `Inspecting streams: ${uploadState.fileName}`
                    : `Uploading ${uploadState.fileIndex}/${uploadState.fileCount}: ${uploadState.fileName}`}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={onCancelUpload}
              >
                Cancel
              </button>
            </div>
            <div className="upload-progress-track">
              <div
                className={`upload-progress-fill ${uploadState.phase === 'probing' ? 'is-probing' : ''}`}
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="upload-progress-meta">
              <span>
                {fmtFileSize(uploadState.loadedBytes)} / {fmtFileSize(uploadState.totalBytes)} ({pct}%)
              </span>
              <span>
                {uploadState.phase === 'probing'
                  ? 'Running FFprobe…'
                  : speedLabel ?? 'Starting stream…'}
              </span>
            </div>
          </div>
        );
      })()}

      <div className="media-list">
        {media.length === 0 ? (
          <div className="empty-dropzone">
            <div className="dropzone-icon">
              <UploadIcon size={20} />
            </div>
            <h3>Drop media files here</h3>
            <p>
              Import screen recordings, camera footage, and separate audio files. Classify each stream independently into Audio, Screen, or Presenter.
            </p>
            {importMode === 'reference' ? (
              <button
                type="button"
                className="btn btn-primary btn-sm upload-trigger"
                disabled={busy}
                onClick={() => void onImportLocalMode('reference')}
              >
                <UploadIcon size={14} />
                <span>Choose files</span>
              </button>
            ) : (
              <label className={`btn btn-primary btn-sm upload-trigger ${busy ? 'is-disabled' : ''}`}>
                <UploadIcon size={14} />
                <span>Choose files</span>
                <input
                  type="file"
                  multiple
                  accept="video/*,audio/*,.mkv,.mov,.mp4,.wav,.mp3,.m4a,.webm,.flac,.aac,.ogg"
                  disabled={busy}
                  onChange={e => {
                    void onImportFiles(e.target.files);
                    e.currentTarget.value = '';
                  }}
                />
              </label>
            )}
            <span className="dropzone-hint">
              {importMode === 'reference'
                ? 'Reference original uses the native file picker so no copy is made (MP4 · MOV · MKV · WEBM · WAV · MP3 · M4A · FLAC).'
                : `MP4 · MOV · MKV · WEBM · WAV · MP3 · M4A · FLAC · Streamed locally (up to ${maxUploadBytes ? `${Math.round(maxUploadBytes / (1024 ** 3))} GB` : '50 GB'})`}
            </span>
          </div>
        ) : visibleMedia.length === 0 ? (
          <div className="empty-filtered">
            <p>No streams match the “{filter}” filter.</p>
            <button type="button" className="link-btn" onClick={() => setFilter('all')}>
              Show all streams
            </button>
          </div>
        ) : (
          visibleMedia.map(item => {
            const isOpen = expanded.includes(item.id) || filter !== 'all';
            const streamsToShow = filterStreams(item.streams);
            const activeCount = item.streams.filter(s => s.enabled).length;
            const excludedCount = item.streams.length - activeCount;
            const unclassifiedCount = item.streams.filter(s => s.enabled && isUnclassified(s)).length;

            return (
              <article
                className={`source-card ${activeCount === 0 ? 'is-all-excluded' : ''}`}
                key={item.id}
              >
                <button
                  type="button"
                  className="source-header"
                  aria-expanded={isOpen}
                  onClick={() => toggleExpand(item.id)}
                >
                  <span className="source-icon">
                    {item.streams.some(s => s.type === 'video') ? <FilmIcon size={16} /> : <AudioIcon size={16} />}
                  </span>
                  <span className="source-meta">
                    <span className="source-name" title={item.name}>{item.name}</span>
                    <span className="source-sub">
                      {item.formatLongName ?? item.formatName ?? 'Media'} · {fmtDuration(item.durationSeconds)} · {fmtFileSize(item.sizeBytes)}
                      {item.totalBitRate ? ` · ${fmtBitRate(item.totalBitRate)}` : ''}
                    </span>
                    <span className="source-pills">
                      <span className={`mini-pill ${activeCount > 0 ? 'pill-selected' : 'pill-muted'}`}>
                        {activeCount}/{item.streams.length} selected
                      </span>
                      {excludedCount > 0 && (
                        <span className="mini-pill pill-excluded">{excludedCount} excluded</span>
                      )}
                      {unclassifiedCount > 0 ? (
                        <span className="mini-pill pill-warn">{unclassifiedCount} unclassified</span>
                      ) : activeCount > 0 ? (
                        <span className="mini-pill pill-ready">classified</span>
                      ) : null}
                      {item.storage?.ownership === 'external' ? (
                        <span className="mini-pill pill-storage-ext" title="Referenced in place — not copied into project storage">
                          External ref
                        </span>
                      ) : item.storage?.ownership === 'managed' ? (
                        <span className="mini-pill pill-storage-managed" title="Copied into project-managed storage">
                          Project copy
                        </span>
                      ) : null}
                      {(() => {
                        const avail = availabilityByMediaId[item.id];
                        if (!avail) return null;
                        if (avail.status === 'available') {
                          return <span className="mini-pill pill-avail-ok">Available</span>;
                        }
                        if (avail.status === 'missing') {
                          return (
                            <span className="mini-pill pill-avail-missing" title={avail.reason ?? undefined}>
                              Missing
                            </span>
                          );
                        }
                        return (
                          <span className="mini-pill pill-avail-unresolved" title={avail.reason ?? undefined}>
                            Unresolved
                          </span>
                        );
                      })()}
                    </span>
                  </span>
                  <span className={`source-chevron ${isOpen ? 'is-open' : ''}`}>
                    <ChevronDownIcon size={15} />
                  </span>
                </button>

                {(() => {
                  const avail = availabilityByMediaId[item.id];
                  if (!avail || avail.status === 'available') return null;
                  const isPendingHere = pendingRelink?.mediaId === item.id;
                  return (
                    <div className={`media-avail-banner is-${avail.status}`}>
                      <div className="media-avail-copy">
                        <strong>{avail.status === 'missing' ? 'File missing' : 'Status unresolved'}</strong>
                        <span>{avail.reason || 'Unable to verify file availability.'}</span>
                      </div>
                      {!isPendingHere ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={busy}
                          onClick={async () => {
                            const picked = await onPickRelinkFile(item.id);
                            if (!picked) return;
                            setPendingRelink({
                              mediaId: item.id,
                              filePath: picked.filePath,
                              fileName: picked.name,
                              targetProjectId: picked.targetProjectId,
                              needsExternalConfirm: false
                            });
                          }}
                        >
                          Relink
                        </button>
                      ) : (
                        <div className="media-relink-confirm">
                          <span className="media-relink-name" title={pendingRelink.fileName}>
                            Relink to <strong>{pendingRelink.fileName}</strong>
                            {pendingRelink.needsExternalConfirm ? (
                              <> — {pendingRelink.message ?? 'Will switch from managed copy to external reference (no copy).'}</>
                            ) : null}
                          </span>
                          <div className="media-relink-actions">
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              disabled={busy}
                              onClick={async () => {
                                const res = await onConfirmRelink(item.id, {
                                  filePath: pendingRelink.filePath,
                                  targetProjectId: pendingRelink.targetProjectId,
                                  confirmExternalTransition: pendingRelink.needsExternalConfirm
                                });
                                if (res.needsExternalConfirm) {
                                  setPendingRelink(cur =>
                                    cur ? { ...cur, needsExternalConfirm: true, message: res.message } : null
                                  );
                                  return;
                                }
                                if (res.ok) {
                                  setPendingRelink(null);
                                }
                              }}
                            >
                              {pendingRelink.needsExternalConfirm ? 'Confirm external ref' : 'Confirm relink'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              disabled={busy}
                              onClick={() => setPendingRelink(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {isOpen && (
                  <div className="stream-list">
                    {streamsToShow.map(stream => {
                      const eligible = isEligibleStream(stream);
                      const allowedCats = allowedCategoriesForStreamType(stream.type);
                      const unclassified = stream.enabled && isUnclassified(stream);

                      return (
                        <StreamRow
                          key={stream.id}
                          mediaId={item.id}
                          stream={stream}
                          eligible={eligible}
                          allowedCats={allowedCats}
                          unclassified={unclassified}
                          busy={busy}
                          onUpdateStream={onUpdateStream}
                        />
                      );
                    })}
                  </div>
                )}

                {isOpen && (
                  <div className="source-card-footer">
                    {(() => {
                      const delPreview = deletePreviewById[item.id];
                      const isExternalExplicit = item.storage?.ownership === 'external';
                      return (
                        <div className="source-footer-actions">
                          {confirmUnlinkId !== item.id && !delPreview && (
                            <>
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs source-unlink-btn"
                                disabled={busy}
                                onClick={() => {
                                  setUnlinkErrorById(cur => {
                                    const next = { ...cur };
                                    delete next[item.id];
                                    return next;
                                  });
                                  setConfirmUnlinkId(item.id);
                                }}
                              >
                                Remove from project
                              </button>
                              {!isExternalExplicit && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs source-delete-btn"
                                  disabled={busy}
                                  onClick={async () => {
                                    setDeleteErrorById(cur => {
                                      const next = { ...cur };
                                      delete next[item.id];
                                      return next;
                                    });
                                    const preview = await onPreviewDeleteMedia(item.id);
                                    if (preview) {
                                      setDeletePreviewById(cur => ({ ...cur, [item.id]: preview }));
                                    }
                                  }}
                                >
                                  Delete physical file
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })()}

                    {confirmUnlinkId === item.id && (
                      <div className="source-unlink-confirm" role="alertdialog" aria-label={`Remove ${item.name} from project`}>
                        <span className="source-unlink-copy">
                          This removes the media from this project only. The original file will not be deleted.
                        </span>
                        <div className="media-relink-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy}
                            onClick={async () => {
                              const res = await onUnlinkMedia(item.id);
                              setConfirmUnlinkId(null);
                              if (!res.ok && res.error) {
                                setUnlinkErrorById(cur => ({ ...cur, [item.id]: res.error! }));
                              }
                            }}
                          >
                            Confirm remove
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs"
                            disabled={busy}
                            onClick={() => setConfirmUnlinkId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {deletePreviewById[item.id] && (() => {
                      const prev = deletePreviewById[item.id];
                      const dismiss = () => setDeletePreviewById(cur => {
                        const next = { ...cur };
                        delete next[item.id];
                        return next;
                      });
                      if (!prev.eligible || !prev.confirmationToken) {
                        return (
                          <div className="source-delete-blocked" role="status">
                            <strong>Physical deletion unavailable</strong>
                            <span>{prev.blockers.map(b => b.message).join(' · ') || 'File is not eligible for physical deletion.'}</span>
                            <div className="media-relink-actions">
                              <button type="button" className="btn btn-ghost btn-xs" onClick={dismiss}>
                                Close
                              </button>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div className="source-delete-confirm" role="alertdialog" aria-label={`Delete ${prev.fileName ?? item.name} permanently`}>
                          <span className="source-delete-copy">
                            <strong>Permanent deletion:</strong> <code>{prev.fileName ?? item.name}</code> ({fmtFileSize(prev.sizeBytes)}) is managed by FramePilot and no other project references it. Deleting the physical file cannot be undone.
                          </span>
                          <div className="media-relink-actions">
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              disabled={busy}
                              onClick={async () => {
                                const res = await onConfirmDeleteMedia(item.id, prev.confirmationToken!);
                                dismiss();
                                if (!res.ok && res.error) {
                                  setDeleteErrorById(cur => ({ ...cur, [item.id]: res.error! }));
                                }
                              }}
                            >
                              Confirm permanent delete
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={dismiss}>
                              Cancel
                            </button>
                          </div>
                        </div>
                      );
                    })()}

                    {unlinkErrorById[item.id] && (
                      <div className="source-unlink-error" role="alert">
                        {unlinkErrorById[item.id]}
                      </div>
                    )}
                    {deleteErrorById[item.id] && (
                      <div className="source-unlink-error" role="alert">
                        {deleteErrorById[item.id]}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}

function StreamRow({
  mediaId,
  stream,
  eligible,
  allowedCats,
  unclassified,
  busy,
  onUpdateStream
}: {
  mediaId: string;
  stream: Stream;
  eligible: boolean;
  allowedCats: ProductionCategory[];
  unclassified: boolean;
  busy: boolean;
  onUpdateStream: (mediaId: string, streamId: string, patch: StreamPatch) => Promise<void>;
}) {
  const [labelDraft, setLabelDraft] = useState(stream.sourceLabel ?? '');
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setLabelDraft(stream.sourceLabel ?? '');
  }, [stream.id, stream.sourceLabel]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, []);

  function commitLabel(nextValue: string) {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const cleaned = nextValue.trim();
    const existing = (stream.sourceLabel ?? '').trim();
    if (cleaned !== existing) {
      void onUpdateStream(mediaId, stream.id, { sourceLabel: cleaned || null });
    }
  }

  function handleLabelChange(value: string) {
    setLabelDraft(value);
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      const cleaned = value.trim();
      const existing = (stream.sourceLabel ?? '').trim();
      if (cleaned !== existing) {
        void onUpdateStream(mediaId, stream.id, { sourceLabel: cleaned || null });
      }
    }, 300);
  }

  return (
    <div
      className={`stream-item ${stream.enabled ? '' : 'is-excluded'} ${unclassified ? 'needs-role' : ''}`}
    >
      <div className="stream-item-top">
        <span className={`stream-type-badge type-${stream.type === 'video' || stream.type === 'audio' ? stream.type : 'other'}`}>
          {stream.type === 'video' ? <FilmIcon size={12} /> : stream.type === 'audio' ? <AudioIcon size={12} /> : <FileDataIcon size={12} />}
          <span>{stream.type.toUpperCase()} #{stream.streamIndex}</span>
        </span>

        <label className="stream-toggle" title={stream.enabled ? 'Exclude stream from project' : 'Include stream in project'}>
          <input
            type="checkbox"
            checked={stream.enabled}
            aria-label={`Use stream ${stream.streamIndex}`}
            onChange={e => void onUpdateStream(mediaId, stream.id, { enabled: e.target.checked })}
          />
          <span className="toggle-track"><span className="toggle-thumb" /></span>
          <span className="toggle-label">{stream.enabled ? 'Included' : 'Excluded'}</span>
        </label>
      </div>

      <div className="stream-codec-line">
        <strong>{stream.codecLongName ?? stream.codec ?? 'Unknown codec'}</strong>
        {stream.profile && <span className="stream-profile">{stream.profile}</span>}
        {stream.disposition?.default && <span className="disp-tag">Default</span>}
        {stream.disposition?.forced && <span className="disp-tag">Forced</span>}
        {stream.disposition?.attachedPicture && <span className="disp-tag">Cover art</span>}
      </div>

      <div className="stream-specs-primary">{summarizeStreamSpecs(stream)}</div>

      <div className="stream-specs-secondary">
        <span>TB {stream.timeBase ?? '—'}</span>
        <span>Start {stream.startTimeSeconds != null ? `${stream.startTimeSeconds}s` : '—'}</span>
        {stream.frameRate && stream.type === 'video' && <span>Raw {stream.frameRate}</span>}
        {stream.language && <span>Lang {stream.language}</span>}
        {stream.title && <span title={stream.title}>“{stream.title}”</span>}
      </div>

      {eligible && (
        <div className="stream-classify-box">
          <div className="classify-row">
            <span className="stream-role-label">Category</span>
            <select
              aria-label={`Category for stream ${stream.streamIndex}`}
              value={stream.category ?? ''}
              disabled={busy}
              onChange={e => {
                const value = e.target.value;
                void onUpdateStream(mediaId, stream.id, {
                  category: value === '' ? null : (value as ProductionCategory)
                });
              }}
            >
              <option value="">Unclassified</option>
              {allowedCats.map(cat => (
                <option key={cat} value={cat}>
                  {CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
          </div>

          {stream.category && (
            <div className="classify-row">
              <span className="stream-role-label">Priority</span>
              <div className="priority-segmented" role="group" aria-label={`Priority for stream ${stream.streamIndex}`}>
                <button
                  type="button"
                  disabled={busy}
                  className={stream.priority === 'primary' ? 'is-active is-primary' : ''}
                  onClick={() => void onUpdateStream(mediaId, stream.id, { priority: 'primary' })}
                >
                  Primary
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={stream.priority === 'secondary' ? 'is-active is-secondary' : ''}
                  onClick={() => void onUpdateStream(mediaId, stream.id, { priority: 'secondary' })}
                >
                  Secondary
                </button>
              </div>
            </div>
          )}

          <div className="classify-row classify-row-bottom">
            <input
              type="text"
              className="source-label-input"
              placeholder="Source label (optional)"
              aria-label={`Source label for stream ${stream.streamIndex}`}
              value={labelDraft}
              maxLength={60}
              disabled={busy}
              onChange={e => handleLabelChange(e.target.value)}
              onBlur={() => commitLabel(labelDraft)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  commitLabel(labelDraft);
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  if (saveTimerRef.current !== null) {
                    window.clearTimeout(saveTimerRef.current);
                    saveTimerRef.current = null;
                  }
                  setLabelDraft(stream.sourceLabel ?? '');
                  e.currentTarget.blur();
                }
              }}
            />
            <button
              type="button"
              className={`sync-ref-btn ${stream.syncReference ? 'is-active' : ''}`}
              disabled={busy}
              title="Toggle optional sync reference (independent of Primary priority)"
              onClick={() =>
                void onUpdateStream(mediaId, stream.id, {
                  syncReference: !stream.syncReference
                })
              }
            >
              {stream.syncReference ? 'Sync ref ✓' : 'Set sync ref'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
