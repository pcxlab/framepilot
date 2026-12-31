import { useEffect, useMemo, useState } from 'react';
import type {
  EffectiveSyncReference,
  Media,
  Project,
  Stream,
  SyncMethod,
  SyncState,
  SyncStatus,
  SyncStreamResult
} from '../types';
import { CATEGORY_LABELS, fmtDuration, fmtRelativeTime, isEligibleStream } from '../format';
import { AlertIcon, CheckIcon, RefreshIcon, SyncIcon } from './Icons';

type SynchronizationViewProps = {
  project: Project;
  sync: SyncState | null;
  effectiveReference: EffectiveSyncReference | null;
  busy: boolean;
  syncRunning: boolean;
  onRunSync: (preserveManual: boolean) => Promise<void>;
  onSelectExplicitReference: (mediaId: string, streamId: string | null) => Promise<void>;
  onUpdateManualOffset: (streamId: string, payload: { offsetSeconds?: number; reset?: boolean }) => Promise<void>;
  onBackToWorkspace: () => void;
};

const STATUS_LABELS: Record<SyncStatus, string> = {
  reference: 'REFERENCE',
  synchronized: 'SYNCHRONIZED',
  needs_review: 'NEEDS REVIEW',
  not_synchronized: 'NOT SYNCED'
};

const METHOD_LABELS: Record<SyncMethod, string> = {
  reference: 'Reference',
  'audio-waveform': 'Waveform FFT',
  'same-source': 'Same file',
  timecode: 'Timecode',
  'metadata-timestamp': 'Creation time',
  manual: 'Manual',
  none: 'No match'
};

const MODE_LABELS: Record<string, string> = {
  explicit: 'Explicit sync reference',
  'primary-audio': 'Fallback: Primary Audio',
  'primary-video': 'Fallback: Primary Video'
};

function fmtOffset(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return 'Unaligned';
  const sign = seconds > 0 ? '+' : seconds < 0 ? '−' : '';
  const abs = Math.abs(seconds);
  const mins = Math.floor(abs / 60);
  const rem = abs - mins * 60;
  if (mins > 0) {
    return `${sign}${mins}:${rem.toFixed(3).padStart(6, '0')}`;
  }
  return `${sign}${abs.toFixed(3)}s`;
}

export function SynchronizationView({
  project,
  sync,
  effectiveReference,
  busy,
  syncRunning,
  onRunSync,
  onSelectExplicitReference,
  onUpdateManualOffset,
  onBackToWorkspace
}: SynchronizationViewProps) {
  const [preserveManual, setPreserveManual] = useState(true);

  const activeEntries = useMemo(
    () =>
      project.media.flatMap(media =>
        media.streams
          .filter(s => s.enabled !== false && isEligibleStream(s))
          .map(stream => ({ media, stream }))
      ),
    [project.media]
  );

  const explicitRefEntry = activeEntries.find(e => Boolean(e.stream.syncReference)) ?? null;
  const results = sync?.results ?? {};

  const counts = useMemo(() => {
    let aligned = 0;
    let review = 0;
    let unaligned = 0;
    let manual = 0;
    for (const e of activeEntries) {
      const r = results[e.stream.id];
      if (!r) continue;
      if (r.status === 'reference' || r.status === 'synchronized') aligned++;
      else if (r.status === 'needs_review') review++;
      else unaligned++;
      if (r.manual) manual++;
    }
    return { aligned, review, unaligned, manual };
  }, [activeEntries, results]);

  const timelineBounds = useMemo(() => {
    let minStart = 0;
    let maxEnd = 0;
    for (const e of activeEntries) {
      const r = results[e.stream.id];
      if (!r || r.offsetSeconds == null) continue;
      const dur = e.stream.durationSeconds ?? e.media.durationSeconds ?? 0;
      minStart = Math.min(minStart, r.offsetSeconds);
      maxEnd = Math.max(maxEnd, r.offsetSeconds + dur);
    }
    const span = Math.max(1, maxEnd - minStart);
    return { minStart, maxEnd, span };
  }, [activeEntries, results]);

  return (
    <div className="page-view">
      <div className="page-header">
        <div>
          <span className="eyebrow">COMMON PROJECT TIMELINE</span>
          <h1>Synchronization</h1>
          <p className="page-subtitle">
            Align active audio and video streams onto a shared timeline using real local evidence (timestamps, same-source pairing, and FFmpeg + FFT audio waveform correlation). Source files are never modified.
          </p>
        </div>
        <div className="sync-header-actions">
          <button type="button" className="btn btn-secondary" onClick={onBackToWorkspace}>
            Workspace
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || syncRunning || !effectiveReference}
            onClick={() => void onRunSync(preserveManual)}
          >
            {sync?.lastRunAt ? <RefreshIcon size={15} /> : <SyncIcon size={15} />}
            <span>
              {syncRunning
                ? 'Analyzing audio & metadata…'
                : sync?.lastRunAt
                  ? 'Run sync again'
                  : 'Run synchronization'}
            </span>
          </button>
        </div>
      </div>

      {/* Reference Selection Bar */}
      <section className="sync-ref-panel" aria-label="Synchronization reference configuration">
        <div className="sync-ref-info">
          <span className="eyebrow">ACTIVE REFERENCE (OFFSET 0.000s)</span>
          {effectiveReference ? (
            <>
              <div className="sync-ref-title-row">
                <h2>
                  {effectiveReference.mediaName} #{effectiveReference.streamIndex}
                  {effectiveReference.sourceLabel ? ` (${effectiveReference.sourceLabel})` : ''}
                </h2>
                <span className="badge badge-lime">
                  {MODE_LABELS[effectiveReference.mode]}
                </span>
              </div>
              <p className="sync-ref-sub">
                Changing the sync reference recalculates relative offsets without changing Audio/Screen/Presenter Primary priority.
              </p>
            </>
          ) : (
            <p className="sync-ref-sub">
              Import media and assign a Primary Audio / Primary Video stream (or designate an explicit sync reference) to begin synchronization.
            </p>
          )}
        </div>

        <div className="sync-ref-controls">
          <label htmlFor="sync-ref-select" className="stream-role-label">
            Reference override
          </label>
          <select
            id="sync-ref-select"
            value={explicitRefEntry ? `${explicitRefEntry.media.id}::${explicitRefEntry.stream.id}` : 'auto'}
            disabled={busy || syncRunning || activeEntries.length === 0}
            onChange={e => {
              const val = e.target.value;
              if (val === 'auto') {
                if (explicitRefEntry) {
                  void onSelectExplicitReference(explicitRefEntry.media.id, null);
                }
              } else {
                const [mediaId, streamId] = val.split('::');
                void onSelectExplicitReference(mediaId, streamId);
              }
            }}
          >
            <option value="auto">Automatic (Primary Audio → Primary Video)</option>
            {activeEntries.map(e => (
              <option key={e.stream.id} value={`${e.media.id}::${e.stream.id}`}>
                {e.media.name} #{e.stream.streamIndex} ({e.stream.type}
                {e.stream.sourceLabel ? ` · ${e.stream.sourceLabel}` : ''})
              </option>
            ))}
          </select>

          <label className="sync-preserve-toggle">
            <input
              type="checkbox"
              checked={preserveManual}
              onChange={e => setPreserveManual(e.target.checked)}
              disabled={syncRunning}
            />
            <span>Preserve manual offsets on re-run</span>
          </label>
        </div>
      </section>

      {/* Stale / Summary strip */}
      {sync?.stale && (
        <div className="sync-stale-banner" role="alert">
          <AlertIcon size={15} />
          <span>
            <strong>Recalculation recommended:</strong> {sync.staleReason}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy || syncRunning || !effectiveReference}
            onClick={() => void onRunSync(preserveManual)}
          >
            Recalculate
          </button>
        </div>
      )}

      {sync?.lastRunAt && (
        <div className="sync-summary-metrics">
          <div className="top-metric">
            <span>ALIGNED</span>
            <strong className="text-lime">{counts.aligned}</strong>
          </div>
          <div className="top-metric">
            <span>NEEDS REVIEW</span>
            <strong className={counts.review > 0 ? 'text-warn' : ''}>{counts.review}</strong>
          </div>
          <div className="top-metric">
            <span>NOT SYNCED</span>
            <strong className={counts.unaligned > 0 ? 'text-warn' : ''}>{counts.unaligned}</strong>
          </div>
          <div className="top-metric">
            <span>MANUAL</span>
            <strong>{counts.manual}</strong>
          </div>
          <div className="top-metric top-metric-wide">
            <span>LAST RUN</span>
            <strong>{fmtRelativeTime(sync.lastRunAt)}</strong>
          </div>
        </div>
      )}

      {/* Read-only Overlap Diagram */}
      {sync?.lastRunAt && timelineBounds.maxEnd > timelineBounds.minStart && (
        <section className="sync-overlap-panel" aria-label="Relative timeline overlap">
          <div className="panel-head-inline">
            <div className="panel-head-title">
              <SyncIcon size={15} className="accent-icon" />
              <h2>Relative timeline overlap</h2>
            </div>
            <span className="mono-meta">
              Span {fmtDuration(timelineBounds.span)} (read-only preview)
            </span>
          </div>
          <div className="overlap-list">
            {activeEntries.map(e => {
              const r = results[e.stream.id];
              const dur = e.stream.durationSeconds ?? e.media.durationSeconds ?? 0;
              const aligned = r && r.offsetSeconds != null;
              const leftPct = aligned
                ? ((r.offsetSeconds! - timelineBounds.minStart) / timelineBounds.span) * 100
                : 0;
              const widthPct = aligned
                ? Math.max(2, (dur / timelineBounds.span) * 100)
                : 0;
              return (
                <div className="overlap-row" key={e.stream.id}>
                  <div className="overlap-label" title={`${e.media.name} #${e.stream.streamIndex}`}>
                    <span>{e.stream.sourceLabel || `${e.media.name} #${e.stream.streamIndex}`}</span>
                    <small>{e.stream.type}</small>
                  </div>
                  <div className="overlap-track">
                    {aligned ? (
                      <div
                        className={`overlap-bar status-${r.status}`}
                        style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                        title={`${fmtOffset(r.offsetSeconds)} · duration ${fmtDuration(dur)}`}
                      />
                    ) : (
                      <span className="overlap-unaligned">Unaligned — manual offset required</span>
                    )}
                  </div>
                  <span className="overlap-offset">{fmtOffset(r?.offsetSeconds)}</span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Per-stream Results & Manual Offset Table */}
      <section className="sync-table-panel" aria-label="Stream synchronization results">
        <div className="panel-head-inline">
          <div className="panel-head-title">
            <h2>Active streams</h2>
          </div>
          <span className="mono-meta">{activeEntries.length} active audio/video stream(s)</span>
        </div>

        {activeEntries.length === 0 ? (
          <div className="empty-state">
            <SyncIcon size={24} className="empty-icon-svg" />
            <h3>No active audio or video streams</h3>
            <p>Import media inside the Workspace to run synchronization.</p>
          </div>
        ) : (
          <div className="sync-rows">
            {activeEntries.map(entry => (
              <SyncStreamRow
                key={entry.stream.id}
                media={entry.media}
                stream={entry.stream}
                result={results[entry.stream.id] ?? null}
                isReference={effectiveReference?.streamId === entry.stream.id}
                busy={busy || syncRunning}
                onUpdateManualOffset={onUpdateManualOffset}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function SyncStreamRow({
  media,
  stream,
  result,
  isReference,
  busy,
  onUpdateManualOffset
}: {
  media: Media;
  stream: Stream;
  result: SyncStreamResult | null;
  isReference: boolean;
  busy: boolean;
  onUpdateManualOffset: (streamId: string, payload: { offsetSeconds?: number; reset?: boolean }) => Promise<void>;
}) {
  const [draftOffset, setDraftOffset] = useState(
    result?.offsetSeconds != null ? String(result.offsetSeconds) : ''
  );

  useEffect(() => {
    setDraftOffset(result?.offsetSeconds != null ? String(result.offsetSeconds) : '');
  }, [result?.offsetSeconds, stream.id]);

  function saveManual() {
    const parsed = Number(draftOffset.trim());
    if (!Number.isFinite(parsed)) return;
    void onUpdateManualOffset(stream.id, { offsetSeconds: parsed });
  }

  const status: SyncStatus | 'pending' = result?.status ?? 'pending';
  const confidencePct = result ? Math.round(result.confidence * 100) : null;

  return (
    <article className={`sync-row-card status-${status}`}>
      <div className="sync-row-main">
        <div className="sync-row-identity">
          <div className="sync-row-title">
            <strong>{media.name}</strong>
            <span className="chip-stream-idx">#{stream.streamIndex}</span>
            <span className={`stream-type-badge type-${stream.type}`}>
              {stream.type.toUpperCase()}
            </span>
            {stream.category && (
              <span className="mini-pill pill-selected">
                {CATEGORY_LABELS[stream.category]} · {stream.priority === 'primary' ? 'P' : 'S'}
              </span>
            )}
            {stream.sourceLabel && (
              <span className="chip-custom-label">{stream.sourceLabel}</span>
            )}
          </div>
          <span className="mono-meta">
            Duration {fmtDuration(stream.durationSeconds ?? media.durationSeconds)} · Start{' '}
            {stream.startTimeSeconds != null ? `${stream.startTimeSeconds}s` : '0s'}
          </span>
        </div>

        <div className="sync-row-stats">
          <div className="sync-stat-cell">
            <span className="stat-label">STATUS</span>
            <span className={`sync-status-badge status-${status}`}>
              {status === 'reference' || status === 'synchronized' ? <CheckIcon size={11} /> : null}
              {status === 'pending' ? 'NOT RUN' : STATUS_LABELS[status]}
            </span>
          </div>
          <div className="sync-stat-cell">
            <span className="stat-label">OFFSET</span>
            <span className="sync-offset-val">{fmtOffset(result?.offsetSeconds)}</span>
          </div>
          <div className="sync-stat-cell">
            <span className="stat-label">CONFIDENCE</span>
            <span className="mono-meta">
              {confidencePct != null && result?.method !== 'none' ? `${confidencePct}%` : '—'}
            </span>
          </div>
          <div className="sync-stat-cell">
            <span className="stat-label">METHOD</span>
            <span className="mono-meta">
              {result ? METHOD_LABELS[result.method] : '—'}
              {result?.manual ? ' (locked)' : ''}
            </span>
          </div>
        </div>
      </div>

      {!isReference && (
        <div className="sync-row-manual">
          <span className="stream-role-label">Manual offset (s)</span>
          <input
            type="number"
            step="0.001"
            placeholder="e.g. 49.120"
            aria-label={`Manual offset in seconds for ${media.name} stream ${stream.streamIndex}`}
            value={draftOffset}
            disabled={busy}
            onChange={e => setDraftOffset(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') saveManual();
            }}
          />
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            disabled={busy || draftOffset.trim() === '' || !Number.isFinite(Number(draftOffset))}
            onClick={saveManual}
          >
            Save offset
          </button>
          {result?.manual && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              disabled={busy}
              onClick={() => void onUpdateManualOffset(stream.id, { reset: true })}
            >
              Reset to auto
            </button>
          )}
        </div>
      )}

      {result && result.warnings.length > 0 && (
        <div className="sync-warnings">
          {result.warnings.map((w, i) => (
            <p key={i} className="sync-warning-item">
              <AlertIcon size={12} />
              <span>{w}</span>
            </p>
          ))}
        </div>
      )}
    </article>
  );
}
