import { useMemo, useState, type DragEvent } from 'react';
import type { Media, Stream, UploadProgressState } from '../types';
import {
  STREAM_ROLES,
  fmtBitRate,
  fmtDuration,
  fmtFileSize,
  isUnassignedRole,
  roleLabel,
  summarizeStreamSpecs
} from '../format';
import {
  AudioIcon,
  ChevronDownIcon,
  FileDataIcon,
  FilmIcon,
  UploadIcon
} from './Icons';

type FilterKey = 'all' | 'enabled' | 'excluded' | 'unassigned';

type MediaInventoryPanelProps = {
  media: Media[];
  busy: boolean;
  uploadState: UploadProgressState | null;
  maxUploadBytes?: number;
  onImportFiles: (files: FileList | null) => Promise<void>;
  onCancelUpload: () => void;
  onUpdateStream: (mediaId: string, streamId: string, patch: { enabled?: boolean; role?: string }) => Promise<void>;
};

export function MediaInventoryPanel({
  media,
  busy,
  uploadState,
  maxUploadBytes,
  onImportFiles,
  onCancelUpload,
  onUpdateStream
}: MediaInventoryPanelProps) {
  const [expanded, setExpanded] = useState<string[]>(() => (media.length === 1 ? [media[0].id] : []));
  const [filter, setFilter] = useState<FilterKey>('all');
  const [isDragging, setIsDragging] = useState(false);

  const summary = useMemo(() => {
    const all = media.flatMap(m => m.streams);
    return {
      sources: media.length,
      total: all.length,
      enabled: all.filter(s => s.enabled).length,
      excluded: all.filter(s => !s.enabled).length,
      unassigned: all.filter(s => s.enabled && isUnassignedRole(s.role)).length,
      video: all.filter(s => s.type === 'video').length,
      audio: all.filter(s => s.type === 'audio').length
    };
  }, [media]);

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
      void onImportFiles(e.dataTransfer.files);
    }
  }

  function filterStreams(streams: Stream[]): Stream[] {
    if (filter === 'enabled') return streams.filter(s => s.enabled);
    if (filter === 'excluded') return streams.filter(s => !s.enabled);
    if (filter === 'unassigned') return streams.filter(s => s.enabled && isUnassignedRole(s.role));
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
      aria-label="Media source and stream inventory"
    >
      <div className="inventory-header">
        <div>
          <span className="eyebrow">SOURCE INVENTORY</span>
          <h2>Media &amp; streams</h2>
        </div>
        <label className={`btn btn-secondary btn-sm upload-trigger ${busy ? 'is-disabled' : ''}`}>
          <UploadIcon size={14} />
          <span>Import media</span>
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
      </div>

      <div className="inventory-stats">
        <div className="inv-stat">
          <span>SOURCES</span>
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
            ['unassigned', `Needs role (${summary.unassigned})`]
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
              Import camera footage, screen recordings, and separate audio tracks. FFprobe inspects every stream locally inside your workspace.
            </p>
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
            <span className="dropzone-hint">
              MP4 · MOV · MKV · WEBM · WAV · MP3 · M4A · FLAC · Streamed locally (up to {maxUploadBytes ? `${Math.round(maxUploadBytes / (1024 ** 3))} GB` : '50 GB'})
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
            const unassignedCount = item.streams.filter(s => s.enabled && isUnassignedRole(s.role)).length;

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
                      {unassignedCount > 0 ? (
                        <span className="mini-pill pill-warn">{unassignedCount} needs role</span>
                      ) : activeCount > 0 ? (
                        <span className="mini-pill pill-ready">roles set</span>
                      ) : null}
                    </span>
                  </span>
                  <span className={`source-chevron ${isOpen ? 'is-open' : ''}`}>
                    <ChevronDownIcon size={15} />
                  </span>
                </button>

                {isOpen && (
                  <div className="stream-list">
                    {streamsToShow.map(stream => {
                      const roleOptions = STREAM_ROLES[stream.type] ?? STREAM_ROLES.other;
                      const currentRole = stream.role ?? roleOptions[0].value;
                      const unassigned = stream.enabled && isUnassignedRole(currentRole);

                      return (
                        <div
                          key={stream.id}
                          className={`stream-item ${stream.enabled ? '' : 'is-excluded'} ${unassigned ? 'needs-role' : ''}`}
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
                                onChange={e => void onUpdateStream(item.id, stream.id, { enabled: e.target.checked })}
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

                          <div className="stream-role-row">
                            <span className="stream-role-label">Role</span>
                            <select
                              aria-label={`Role for stream ${stream.streamIndex}`}
                              value={currentRole}
                              disabled={!STREAM_ROLES[stream.type] && stream.type === 'unknown'}
                              onChange={e => void onUpdateStream(item.id, stream.id, { role: e.target.value })}
                            >
                              {roleOptions.map(opt => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                            <span className="sr-only">{roleLabel(currentRole)}</span>
                          </div>
                        </div>
                      );
                    })}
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
