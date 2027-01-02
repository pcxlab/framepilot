import { useState } from 'react';
import { api } from '../api';
import type {
  DuplicateReferenceItem,
  StorageDuplicatesResponse,
  StorageMediaReferencesResponse,
  StorageReferenceClassification,
  StorageSummaryResponse
} from '../types';
import { fmtClock, fmtFileSize } from '../format';
import { AlertIcon, HardDriveIcon, RefreshIcon } from './Icons';

type StorageTab = 'overview' | 'references' | 'duplicates';
type RefFilter = 'all' | 'shared' | 'repeated' | 'weak_duplicate' | 'issues';

const CLASS_LABELS: Record<StorageReferenceClassification, string> = {
  single_reference: 'Single ref',
  repeated_reference_same_project: 'Repeated ref',
  shared_across_projects: 'Shared across projects',
  missing_file: 'Missing file',
  path_unresolved: 'Path unresolved',
  weak_duplicate_candidate: 'Weak dup candidate',
  unknown: 'Unknown'
};

function classBadgeTone(classification: StorageReferenceClassification): string {
  switch (classification) {
    case 'shared_across_projects':
      return 'is-warn';
    case 'repeated_reference_same_project':
    case 'weak_duplicate_candidate':
      return 'is-info';
    case 'missing_file':
    case 'path_unresolved':
      return 'is-error';
    case 'unknown':
      return 'is-muted';
    default:
      return 'is-ok';
  }
}

function weakStatusLabel(status: StorageDuplicatesResponse['weakCandidateGroups'][number]['contentStatus']): string {
  switch (status) {
    case 'hashes_differ':
      return 'Hashes differ (not duplicates)';
    case 'partial':
      return 'Partially verified (some skipped)';
    case 'unavailable_or_skipped':
      return 'Unverified (files skipped/unavailable)';
    default:
      return 'Not content verified';
  }
}

function formatOwnershipLabel(ref: DuplicateReferenceItem): string {
  const base =
    ref.ownership === 'managed'
      ? 'Managed local'
      : ref.ownership === 'external'
        ? 'External ref'
        : 'Ambiguous/unknown';
  return ref.metadataStatus === 'legacy_inferred' ? `${base} · legacy inferred` : base;
}

function truncateHash(hash: string): string {
  if (hash.length <= 20) return hash;
  return `${hash.slice(0, 12)}…${hash.slice(-8)}`;
}

export function StoragePanel() {
  const [summary, setSummary] = useState<StorageSummaryResponse | null>(null);
  const [mediaRefs, setMediaRefs] = useState<StorageMediaReferencesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<StorageTab>('overview');
  const [refFilter, setRefFilter] = useState<RefFilter>('all');

  const [dupReport, setDupReport] = useState<StorageDuplicatesResponse | null>(null);
  const [dupLoading, setDupLoading] = useState(false);
  const [dupError, setDupError] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState<string | null>(null);

  async function runScan() {
    setLoading(true);
    setError(null);
    try {
      const [nextSummary, nextRefs] = await Promise.all([
        api.getStorageSummary(),
        api.getStorageMediaReferences()
      ]);
      setSummary(nextSummary);
      setMediaRefs(nextRefs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to scan workspace storage.');
    } finally {
      setLoading(false);
    }
  }

  async function runDuplicateScan() {
    if (dupLoading) return;
    setDupLoading(true);
    setDupError(null);
    try {
      const next = await api.getStorageDuplicates();
      setDupReport(next);
    } catch (err) {
      setDupError(err instanceof Error ? err.message : 'Unable to run duplicate media detection.');
    } finally {
      setDupLoading(false);
    }
  }

  async function copyFullHash(hash: string) {
    try {
      await navigator.clipboard.writeText(hash);
      setCopiedHash(hash);
      setTimeout(() => {
        setCopiedHash(curr => (curr === hash ? null : curr));
      }, 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts; full hash remains visible in details.
    }
  }

  const references = mediaRefs?.references ?? [];
  const filteredReferences = references.filter(ref => {
    if (refFilter === 'all') return true;
    if (refFilter === 'shared') return ref.sharedAcrossProjects;
    if (refFilter === 'repeated') return ref.repeatedSameProject;
    if (refFilter === 'weak_duplicate') return ref.weakDuplicateCandidate;
    if (refFilter === 'issues') {
      return (
        ref.classification === 'missing_file' ||
        ref.classification === 'path_unresolved' ||
        ref.classification === 'unknown'
      );
    }
    return true;
  });

  const duplicateGroups = mediaRefs?.duplicateGroups ?? [];
  const weakDuplicates = mediaRefs?.weakDuplicateCandidates ?? [];
  const issueCount =
    (summary?.referenceSummary.counts.missing_file ?? 0) +
    (summary?.referenceSummary.counts.path_unresolved ?? 0) +
    (summary?.referenceSummary.counts.unknown ?? 0);

  const hasEmptyWorkspace =
    summary !== null &&
    summary.totals.projectsScanned === 0 &&
    summary.totals.physicalFiles === 0;

  return (
    <section className="storage-panel" aria-labelledby="workspace-storage-heading">
      <div className="panel-head-inline storage-panel-head">
        <div className="panel-head-title">
          <HardDriveIcon size={16} />
          <h2 id="workspace-storage-heading">Workspace storage</h2>
          <span className="storage-readonly-pill">Read-only</span>
        </div>

        <div className="storage-head-actions">
          {summary && (
            <span className="mono-meta" title={summary.scan.scannedAt}>
              Scanned {fmtClock(summary.scan.scannedAt)} · {summary.scan.durationMs} ms
            </span>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => void runScan()}
          >
            <RefreshIcon size={13} />
            <span>
              {loading
                ? 'Scanning…'
                : summary
                  ? 'Refresh scan'
                  : 'Scan storage'}
            </span>
          </button>
        </div>
      </div>

      <p className="storage-intro">
        Inspect disk usage, category totals, shared media, and duplicate candidates across the local{' '}
        <code>workspace/</code> root without reading or hashing media files. This phase is strictly
        read-only and does not delete, move, archive, or clean up any files.
      </p>

      {error && (
        <div className="storage-alert is-error" role="alert">
          <AlertIcon size={15} />
          <div>
            <strong>Storage scan failed</strong>
            <p>{error}</p>
          </div>
        </div>
      )}

      {!summary && !loading && !error && (
        <div className="storage-empty-state">
          <p>
            Run a manual metadata scan to measure physical workspace usage, logical per-project
            references, shared files, and weak duplicate candidates.
          </p>
        </div>
      )}

      {loading && !summary && (
        <div className="storage-empty-state" aria-live="polite">
          <p>Scanning workspace metadata and project snapshots…</p>
        </div>
      )}

      {summary && (
        <div className="storage-body">
          {summary.scan.partial && (
            <div className="storage-alert is-warn" role="status">
              <AlertIcon size={15} />
              <div>
                <strong>Partial scan ({summary.scan.warningCount} warning{summary.scan.warningCount === 1 ? '' : 's'})</strong>
                <p>
                  Some paths could not be fully inspected (for example symlinks, external paths,
                  locked files, or scan limits). Reported totals reflect only accessible metadata.
                </p>
                {summary.scan.warnings.length > 0 && (
                  <ul className="storage-warning-list">
                    {summary.scan.warnings.slice(0, 6).map((w, idx) => (
                      <li key={`${w.code}-${idx}`}>
                        <code>{w.code}</code>: {w.message}
                        {w.path ? <> (<code>{w.path}</code>)</> : null}
                      </li>
                    ))}
                    {summary.scan.warnings.length > 6 && (
                      <li>…and {summary.scan.warnings.length - 6} more warning(s).</li>
                    )}
                  </ul>
                )}
              </div>
            </div>
          )}

          {hasEmptyWorkspace ? (
            <div className="storage-empty-state">
              <p>No projects or workspace files were found in <code>{summary.scan.workspaceLabel}</code>.</p>
            </div>
          ) : (
            <>
              <div className="storage-kpi-grid">
                <div className="storage-kpi">
                  <span className="stat-label">PHYSICAL WORKSPACE</span>
                  <span className="stat-val">{fmtFileSize(summary.totals.physicalBytes)}</span>
                  <span className="storage-kpi-sub">{summary.totals.physicalFiles} unique file{summary.totals.physicalFiles === 1 ? '' : 's'}</span>
                </div>
                <div className="storage-kpi">
                  <span className="stat-label">LOGICAL ATTRIBUTED</span>
                  <span className="stat-val">{fmtFileSize(summary.totals.logicalProjectBytes)}</span>
                  <span className="storage-kpi-sub">Includes shared external refs</span>
                </div>
                <div className="storage-kpi">
                  <span className="stat-label">SHARED MEDIA</span>
                  <span className={`stat-val ${summary.totals.sharedMediaBytes > 0 ? 'storage-text-warn' : ''}`}>
                    {fmtFileSize(summary.totals.sharedMediaBytes)}
                  </span>
                  <span className="storage-kpi-sub">{summary.totals.sharedMediaFiles} shared file{summary.totals.sharedMediaFiles === 1 ? '' : 's'}</span>
                </div>
                <div className="storage-kpi">
                  <span className="stat-label">PROJECTS SCANNED</span>
                  <span className="stat-val">{summary.totals.projectsScanned}</span>
                  <span className="storage-kpi-sub">{summary.totals.projectDirectoriesFound} dir{summary.totals.projectDirectoriesFound === 1 ? '' : 's'} on disk</span>
                </div>
                <div className="storage-kpi">
                  <span className="stat-label">FREE DISK SPACE</span>
                  <span className="stat-val">{fmtFileSize(summary.freeDiskBytes)}</span>
                  <span className="storage-kpi-sub">Host volume available</span>
                </div>
                <div className="storage-kpi">
                  <span className="stat-label">MISSING / UNRESOLVED</span>
                  <span className={`stat-val ${issueCount > 0 ? 'storage-text-error' : ''}`}>{issueCount}</span>
                  <span className="storage-kpi-sub">of {summary.referenceSummary.counts.total} media ref{summary.referenceSummary.counts.total === 1 ? '' : 's'}</span>
                </div>
              </div>

              <div className="storage-tabs" role="tablist" aria-label="Storage inspection views">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'overview'}
                  className={`storage-tab ${tab === 'overview' ? 'is-active' : ''}`}
                  onClick={() => setTab('overview')}
                >
                  Overview &amp; projects
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'references'}
                  className={`storage-tab ${tab === 'references' ? 'is-active' : ''}`}
                  onClick={() => setTab('references')}
                >
                  Media references ({summary.referenceSummary.counts.total})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'duplicates'}
                  className={`storage-tab ${tab === 'duplicates' ? 'is-active' : ''}`}
                  onClick={() => setTab('duplicates')}
                >
                  Duplicates ({duplicateGroups.length + weakDuplicates.length})
                </button>
              </div>

              {tab === 'overview' && (
                <div className="storage-section-grid">
                  <div className="storage-subpanel">
                    <h3>By category (physical bytes)</h3>
                    <div className="storage-table-wrap">
                      <table className="storage-table">
                        <thead>
                          <tr>
                            <th>Category</th>
                            <th className="num">Files</th>
                            <th className="num">Size</th>
                          </tr>
                        </thead>
                        <tbody>
                          {summary.categories.map(cat => (
                            <tr key={cat.key}>
                              <td>{cat.label}</td>
                              <td className="num">{cat.files}</td>
                              <td className="num">{fmtFileSize(cat.bytes)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="storage-subpanel">
                    <h3>Per-project usage</h3>
                    <div className="storage-table-wrap">
                      <table className="storage-table">
                        <thead>
                          <tr>
                            <th>Project</th>
                            <th className="num">Owned</th>
                            <th className="num">Logical</th>
                            <th className="num">Shared</th>
                            <th className="num">Refs</th>
                          </tr>
                        </thead>
                        <tbody>
                          {summary.projects.map(p => (
                            <tr key={p.projectId}>
                              <td>
                                <span className="storage-proj-name">{p.projectName}</span>
                                {p.isActive && <span className="storage-mini-pill">Active</span>}
                                {!p.snapshotFound && <span className="storage-mini-pill is-warn">Dir only</span>}
                                {p.missingMediaCount + p.unresolvedMediaCount > 0 && (
                                  <span className="storage-mini-pill is-error">
                                    {p.missingMediaCount + p.unresolvedMediaCount} issue{p.missingMediaCount + p.unresolvedMediaCount === 1 ? '' : 's'}
                                  </span>
                                )}
                              </td>
                              <td className="num">{fmtFileSize(p.ownedPhysicalBytes)}</td>
                              <td className="num">{fmtFileSize(p.logicalBytes)}</td>
                              <td className="num">{p.sharedMediaBytes > 0 ? fmtFileSize(p.sharedMediaBytes) : '—'}</td>
                              <td className="num">{p.mediaReferenceCount}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'references' && (
                <div className="storage-subpanel">
                  <div className="storage-filter-row">
                    {([
                      ['all', `All (${references.length})`],
                      ['shared', `Shared (${references.filter(r => r.sharedAcrossProjects).length})`],
                      ['repeated', `Repeated (${references.filter(r => r.repeatedSameProject).length})`],
                      ['weak_duplicate', `Weak dup (${references.filter(r => r.weakDuplicateCandidate).length})`],
                      ['issues', `Missing / unresolved (${issueCount})`]
                    ] as Array<[RefFilter, string]>).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        className={`storage-filter-chip ${refFilter === key ? 'is-active' : ''}`}
                        onClick={() => setRefFilter(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {filteredReferences.length === 0 ? (
                    <p className="storage-muted">No media references match the current filter.</p>
                  ) : (
                    <div className="storage-table-wrap">
                      <table className="storage-table">
                        <thead>
                          <tr>
                            <th>Classification</th>
                            <th>Project</th>
                            <th>Media</th>
                            <th className="num">Size</th>
                            <th>Usage</th>
                            <th>Path</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredReferences.map((ref, idx) => (
                            <tr key={`${ref.projectId}-${ref.mediaId ?? idx}-${idx}`}>
                              <td>
                                <span className={`storage-class-badge ${classBadgeTone(ref.classification)}`}>
                                  {CLASS_LABELS[ref.classification]}
                                </span>
                              </td>
                              <td>{ref.projectName}</td>
                              <td>{ref.mediaName || '—'}</td>
                              <td className="num">{fmtFileSize(ref.sizeBytes ?? ref.declaredSizeBytes)}</td>
                              <td className="storage-usage-cell">
                                {ref.edlReferenced ? 'EDL ' : ''}
                                {ref.syncReferenced ? 'Sync ' : ''}
                                {ref.roles.length > 0 ? ref.roles.slice(0, 2).join(', ') : ref.enabledStreamCount === 0 ? 'Excluded' : '—'}
                              </td>
                              <td className="storage-path-cell" title={ref.canonicalPath || ref.storedPath || undefined}>
                                <code>{ref.workspaceRelativePath || ref.canonicalPath || ref.storedPath || '—'}</code>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {tab === 'duplicates' && (
                <div className="storage-dup-stack">
                  <div className="storage-subpanel storage-dup-panel" aria-labelledby="duplicate-detection-heading">
                    <div className="panel-head-inline storage-dup-head">
                      <div className="panel-head-title">
                        <h3 id="duplicate-detection-heading">Duplicate detection</h3>
                        <span className="storage-readonly-pill">Reporting only</span>
                        {dupReport && (
                          <span className={`storage-class-badge ${dupReport.scan.complete ? 'is-ok' : 'is-warn'}`}>
                            {dupReport.scan.complete ? 'Complete' : 'Partial'}
                          </span>
                        )}
                      </div>
                      <div className="storage-head-actions">
                        {dupReport && (
                          <span className="mono-meta" title={dupReport.scan.scannedAt}>
                            Checked {fmtClock(dupReport.scan.scannedAt)} · {dupReport.scan.durationMs} ms · {dupReport.hashAlgorithm.toUpperCase()}
                          </span>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={dupLoading}
                          onClick={() => void runDuplicateScan()}
                        >
                          <RefreshIcon size={13} />
                          <span>
                            {dupLoading
                              ? 'Hashing…'
                              : dupReport
                                ? 'Rescan duplicates'
                                : 'Run duplicate check'}
                          </span>
                        </button>
                      </div>
                    </div>

                    <p className="storage-muted">
                      Streams eligible local regular files with bounded memory ({fmtFileSize(dupReport?.scan.streamBufferBytes ?? 1024 * 1024)} buffer)
                      using SHA-256 to verify byte-identical duplicates without modifying media or project data.
                      Cleanup and remediation actions are intentionally outside this milestone.
                    </p>

                    {dupError && (
                      <div className="storage-alert is-error" role="alert">
                        <AlertIcon size={15} />
                        <div>
                          <strong>Duplicate check failed</strong>
                          <p>{dupError}</p>
                        </div>
                      </div>
                    )}

                    {!dupReport && !dupLoading && !dupError && (
                      <div className="storage-empty-state">
                        <p>
                          Run a manual content-hash scan to distinguish verified byte-identical duplicate
                          files from weak filename/size matches and shared multi-project references.
                        </p>
                      </div>
                    )}

                    {dupLoading && !dupReport && (
                      <div className="storage-empty-state" aria-live="polite">
                        <p>Streaming eligible local media files for SHA-256 verification…</p>
                      </div>
                    )}

                    {dupReport && (
                      <div className="storage-dup-body">
                        {dupReport.scan.partial && (
                          <div className="storage-alert is-warn" role="status">
                            <AlertIcon size={15} />
                            <div>
                              <strong>Partial verification ({dupReport.summary.skippedFiles} skipped)</strong>
                              <p>
                                One or more files were skipped because they are missing, unresolved,
                                outside safe local conditions, symlinked, unstable during hashing,
                                or currently in use by an active operation.
                              </p>
                            </div>
                          </div>
                        )}

                        <div className="storage-kpi-grid">
                          <div className="storage-kpi">
                            <span className="stat-label">EXACT DUP GROUPS</span>
                            <span className={`stat-val ${dupReport.summary.exactDuplicateGroups > 0 ? 'storage-text-warn' : ''}`}>
                              {dupReport.summary.exactDuplicateGroups}
                            </span>
                            <span className="storage-kpi-sub">
                              {dupReport.summary.filesInExactDuplicateGroups} file{dupReport.summary.filesInExactDuplicateGroups === 1 ? '' : 's'} · {dupReport.summary.redundantPhysicalCopies} extra cop{dupReport.summary.redundantPhysicalCopies === 1 ? 'y' : 'ies'}
                            </span>
                          </div>
                          <div className="storage-kpi">
                            <span className="stat-label">EXACT EXTRA BYTES</span>
                            <span className={`stat-val ${dupReport.summary.estimatedReclaimableBytes > 0 ? 'storage-text-warn' : ''}`}>
                              {fmtFileSize(dupReport.summary.estimatedReclaimableBytes)}
                            </span>
                            <span className="storage-kpi-sub">
                              Workspace: {fmtFileSize(dupReport.summary.workspaceReclaimableBytes)}
                              {dupReport.summary.externalReclaimableBytes > 0 ? ` · Ext: ${fmtFileSize(dupReport.summary.externalReclaimableBytes)}` : ''}
                              {dupReport.summary.crossBoundaryCopies > 0 ? ` · ${dupReport.summary.crossBoundaryCopies} cross-boundary` : ''}
                            </span>
                          </div>
                          <div className="storage-kpi">
                            <span className="stat-label">WEAK CANDIDATES</span>
                            <span className="stat-val">{dupReport.summary.weakCandidateGroups}</span>
                            <span className="storage-kpi-sub">Unverified · 0 reclaimable claimed</span>
                          </div>
                          <div className="storage-kpi">
                            <span className="stat-label">SHARED REFERENCES</span>
                            <span className="stat-val">{dupReport.summary.sharedReferenceGroups}</span>
                            <span className="storage-kpi-sub">One file · multiple projects</span>
                          </div>
                          <div className="storage-kpi">
                            <span className="stat-label">SKIPPED FILES</span>
                            <span className={`stat-val ${dupReport.summary.skippedFiles > 0 ? 'storage-text-error' : ''}`}>
                              {dupReport.summary.skippedFiles}
                            </span>
                            <span className="storage-kpi-sub">of {dupReport.summary.uniquePhysicalFilesConsidered} considered</span>
                          </div>
                          <div className="storage-kpi">
                            <span className="stat-label">STREAMED &amp; HASHED</span>
                            <span className="stat-val">{fmtFileSize(dupReport.scan.bytesHashed)}</span>
                            <span className="storage-kpi-sub">
                              {dupReport.scan.hashesComputed} unique file{dupReport.scan.hashesComputed === 1 ? '' : 's'} · no cache
                            </span>
                          </div>
                        </div>

                        <div className="storage-subpanel">
                          <h3>Verified exact duplicate groups ({dupReport.exactDuplicateGroups.length})</h3>
                          <p className="storage-muted">
                            Each group contains distinct physical files with identical byte size and full{' '}
                            {dupReport.hashAlgorithm.toUpperCase()} content hash. Reclaimable bytes equal{' '}
                            <code>(physical copies - 1) × file size</code> — mathematical extra copies only;
                            ownership, EDL/sync/sidecar dependencies, and cross-project references still require review.
                          </p>
                          {dupReport.exactDuplicateGroups.length === 0 ? (
                            <p className="storage-muted">No verified byte-identical duplicate files were found among eligible scanned files.</p>
                          ) : (
                            <div className="storage-dup-group-list">
                              {dupReport.exactDuplicateGroups.map(group => (
                                <div key={group.groupKey} className="storage-dup-group-card">
                                  <div className="storage-dup-group-head">
                                    <div>
                                      <code className="storage-hash-chip" title={group.hash}>
                                        {group.algorithm}:{truncateHash(group.hash)}
                                      </code>
                                      <button
                                        type="button"
                                        className="storage-copy-hash-btn"
                                        onClick={() => void copyFullHash(group.hash)}
                                      >
                                        {copiedHash === group.hash ? 'Copied' : 'Copy full hash'}
                                      </button>
                                    </div>
                                    <div className="storage-dup-group-metrics">
                                      <span>{fmtFileSize(group.sizeBytes)} each</span>
                                      <span>{group.physicalFileCount} distinct copies</span>
                                      <span className="storage-text-warn">
                                        {fmtFileSize(group.estimatedReclaimableBytes)} extra
                                      </span>
                                    </div>
                                  </div>
                                  <details className="storage-dup-details">
                                    <summary>Full hash &amp; accounting breakdown</summary>
                                    <div className="storage-sub-meta">
                                      <div>Full {group.algorithm.toUpperCase()}: <code className="storage-hash-full">{group.hash}</code></div>
                                      <div>
                                        Workspace extra: {fmtFileSize(group.workspaceReclaimableBytes)} ({group.workspacePhysicalFileCount} in workspace) ·
                                        External extra: {fmtFileSize(group.externalReclaimableBytes)} ({group.externalPhysicalFileCount} external)
                                        {group.crossBoundaryCopies > 0 ? ` · Cross-boundary copies: ${group.crossBoundaryCopies}` : ''}
                                      </div>
                                      <div>{group.reclaimNote}</div>
                                    </div>
                                  </details>
                                  <div className="storage-table-wrap">
                                    <table className="storage-table">
                                      <thead>
                                        <tr>
                                          <th>Physical file</th>
                                          <th>Location</th>
                                          <th>Project / media references</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {group.files.map((file, idx) => (
                                          <tr key={`${group.groupKey}-${idx}`}>
                                            <td className="storage-path-cell">
                                              <strong>{file.fileName}</strong>
                                              <code className="storage-path-line">{file.displayPath}</code>
                                            </td>
                                            <td>
                                              <span className={`storage-class-badge ${file.inWorkspace ? 'is-info' : 'is-warn'}`}>
                                                {file.inWorkspace ? 'Workspace' : 'External'}
                                              </span>
                                            </td>
                                            <td>
                                              {file.references.map((ref, rIdx) => (
                                                <div key={`${ref.projectId}-${ref.mediaId ?? rIdx}`} className="storage-dup-ref-row">
                                                  <span>{ref.projectName}</span>
                                                  <span className="storage-mini-pill is-warn">{formatOwnershipLabel(ref)}</span>
                                                  {ref.edlReferenced && <span className="storage-mini-pill">EDL</span>}
                                                  {ref.syncReferenced && <span className="storage-mini-pill">Sync</span>}
                                                </div>
                                              ))}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="storage-section-grid">
                          <div className="storage-subpanel">
                            <h3>Weak candidates — Possible match — not content verified ({dupReport.weakCandidateGroups.length})</h3>
                            <p className="storage-muted">
                              Grouped by matching filename and byte size only. Never counted toward reclaimable space.
                            </p>
                            {dupReport.weakCandidateGroups.length === 0 ? (
                              <p className="storage-muted">No unverified weak filename/size candidates remain.</p>
                            ) : (
                              <div className="storage-table-wrap">
                                <table className="storage-table">
                                  <thead>
                                    <tr>
                                      <th>File &amp; status</th>
                                      <th className="num">Paths</th>
                                      <th className="num">Size each</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {dupReport.weakCandidateGroups.map(g => (
                                      <tr key={g.groupKey}>
                                        <td>
                                          <strong>{g.fileName || '—'}</strong>
                                          <div>
                                            <span className={`storage-class-badge ${g.contentStatus === 'hashes_differ' ? 'is-ok' : 'is-info'}`}>
                                              {weakStatusLabel(g.contentStatus)}
                                            </span>
                                          </div>
                                          <div className="storage-sub-meta">
                                            {g.label}
                                            {g.entries.map((entry, i) => (
                                              <code key={i} className="storage-path-line">
                                                {entry.projectName}: {entry.displayPath} ({entry.verificationStatus})
                                              </code>
                                            ))}
                                          </div>
                                        </td>
                                        <td className="num">{g.distinctPathCount}</td>
                                        <td className="num">{fmtFileSize(g.sizeBytes)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>

                          <div className="storage-subpanel">
                            <h3>Shared physical files ({dupReport.sharedReferenceGroups.length})</h3>
                            <p className="storage-muted">
                              Multiple projects reference the same single physical file on disk. Shared references
                              do <strong>not</strong> represent duplicate physical storage or reclaimable space.
                            </p>
                            {dupReport.sharedReferenceGroups.length === 0 ? (
                              <p className="storage-muted">No physical file is shared across multiple projects.</p>
                            ) : (
                              <div className="storage-table-wrap">
                                <table className="storage-table">
                                  <thead>
                                    <tr>
                                      <th>Physical file</th>
                                      <th className="num">Projects</th>
                                      <th className="num">Size</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {dupReport.sharedReferenceGroups.map(g => (
                                      <tr key={g.groupKey}>
                                        <td className="storage-path-cell">
                                          <strong>{g.fileName || '—'}</strong>
                                          <code className="storage-path-line">{g.displayPath}</code>
                                          <div className="storage-sub-meta">
                                            {g.references.map((r, i) => (
                                              <span key={i} className="storage-dup-inline-ref">
                                                {r.projectName} ({formatOwnershipLabel(r)})
                                              </span>
                                            ))}
                                          </div>
                                          <div className="storage-sub-meta">{g.note}</div>
                                        </td>
                                        <td className="num">{g.projectCount}</td>
                                        <td className="num">{fmtFileSize(g.sizeBytes)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>
                        </div>

                        {dupReport.skipped.length > 0 && (
                          <details className="storage-subpanel storage-dup-skipped">
                            <summary>Skipped / unresolved items ({dupReport.skipped.length})</summary>
                            <div className="storage-table-wrap">
                              <table className="storage-table">
                                <thead>
                                  <tr>
                                    <th>File</th>
                                    <th>Reason</th>
                                    <th>Projects</th>
                                    <th>Details</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {dupReport.skipped.map(item => (
                                    <tr key={item.id}>
                                      <td className="storage-path-cell">
                                        <strong>{item.fileName || '—'}</strong>
                                        <code className="storage-path-line">{item.displayPath}</code>
                                      </td>
                                      <td>
                                        <span className="storage-class-badge is-error">{item.reasonLabel}</span>
                                      </td>
                                      <td>{item.projectNames.join(', ') || '—'}</td>
                                      <td className="storage-sub-meta">{item.detail}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </details>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="storage-section-grid">
                    <div className="storage-subpanel">
                      <h3>Repeated or shared canonical paths (metadata scan)</h3>
                      <p className="storage-muted">
                        Repeated references to one physical path do not mean multiple copies exist on
                        disk. Shared media cannot be safely deleted based on one project’s view.
                      </p>
                      {duplicateGroups.length === 0 ? (
                        <p className="storage-muted">No canonical path is referenced more than once.</p>
                      ) : (
                        <div className="storage-table-wrap">
                          <table className="storage-table">
                            <thead>
                              <tr>
                                <th>Path</th>
                                <th className="num">Refs</th>
                                <th className="num">Projects</th>
                                <th className="num">Size</th>
                              </tr>
                            </thead>
                            <tbody>
                              {duplicateGroups.map(g => (
                                <tr key={g.identityKey}>
                                  <td className="storage-path-cell" title={g.canonicalPath || undefined}>
                                    <code>{g.workspaceRelativePath || g.canonicalPath || '—'}</code>
                                    <div className="storage-sub-meta">
                                      {g.projectNames.join(', ')}
                                    </div>
                                  </td>
                                  <td className="num">{g.referenceCount}</td>
                                  <td className="num">{g.projectCount}</td>
                                  <td className="num">{fmtFileSize(g.sizeBytes)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>

                    <div className="storage-subpanel">
                      <h3>Weak duplicate candidates (metadata scan, unverified)</h3>
                      <p className="storage-muted">
                        A weak duplicate candidate matches filename and byte size only. No file hashing
                        was performed during the overview metadata scan, so this is not proof of identical content.
                      </p>
                      {weakDuplicates.length === 0 ? (
                        <p className="storage-muted">No weak duplicate candidates found.</p>
                      ) : (
                        <div className="storage-table-wrap">
                          <table className="storage-table">
                            <thead>
                              <tr>
                                <th>File name</th>
                                <th className="num">Paths</th>
                                <th className="num">Size each</th>
                              </tr>
                            </thead>
                            <tbody>
                              {weakDuplicates.map(g => (
                                <tr key={g.groupKey}>
                                  <td>
                                    <strong>{g.fileName || '—'}</strong>
                                    <div className="storage-sub-meta">
                                      {g.paths.map((p, i) => (
                                        <code key={i} className="storage-path-line">{p || '—'}</code>
                                      ))}
                                    </div>
                                  </td>
                                  <td className="num">{g.distinctPathCount}</td>
                                  <td className="num">{fmtFileSize(g.sizeBytes)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              <p className="storage-footnote">
                Metadata-only scan · No file hashing performed · Repeated references are not
                double-counted globally · Shared media requires cross-project awareness · No files
                were modified or deleted.
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}
