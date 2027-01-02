import fs from 'node:fs/promises';
import path from 'node:path';

export const STORAGE_SCHEMA_VERSION = '1.0.0';

export const STORAGE_CATEGORIES = [
  'media',
  'deliverables',
  'logs_executions',
  'snapshots_metadata',
  'qa_reports',
  'temp_cache',
  'other'
];

export const STORAGE_CATEGORY_LABELS = {
  media: 'Imported / source media',
  deliverables: 'Rendered deliverables',
  logs_executions: 'Logs & execution records',
  snapshots_metadata: 'Snapshots & project metadata',
  qa_reports: 'QA / evidence / reports',
  temp_cache: 'Temporary / cache / derived assets',
  other: 'Other / unclassified'
};

export const REFERENCE_CLASSIFICATIONS = [
  'single_reference',
  'repeated_reference_same_project',
  'shared_across_projects',
  'missing_file',
  'path_unresolved',
  'weak_duplicate_candidate',
  'unknown'
];

const MEDIA_EXTENSIONS = new Set([
  '.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.ts', '.mts', '.m2ts',
  '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma',
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.svg'
]);

const DEFAULT_MAX_ENTRIES = 50_000;
const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_SIDECAR_BYTES = 10 * 1024 * 1024; // 10 MiB read cap per JSON sidecar

const KNOWN_SIDECAR_FILES = [
  { fileName: 'intelligence.json', sidecarType: 'intelligence' },
  { fileName: 'semantic.json', sidecarType: 'semantic' },
  { fileName: 'recommendations.json', sidecarType: 'recommendations' },
  { fileName: 'proposals.json', sidecarType: 'proposals' },
  { fileName: 'executions.json', sidecarType: 'executions' },
  { fileName: 'qa-reports.json', sidecarType: 'qa_reports' }
];

const WEAK_DUPLICATE_DISCLAIMER =
  'Weak duplicate candidate based on filename and file size metadata only. No file contents were read or hashed; this is not proof of identical content.';

const DEFAULT_LIMITATIONS = [
  'Read-only metadata scan only: media file contents are never read or hashed.',
  'Duplicate candidates based on filename and size are weak metadata matches, not proof of byte-identical files.',
  'NTFS/POSIX hardlink deduplication is not performed; canonical normalized path identity is used.',
  'Only files inside the configured FramePilot workspace root are traversed; symlinks and external paths are skipped.'
];

function createEmptyCategories() {
  const out = {};
  for (const key of STORAGE_CATEGORIES) {
    out[key] = { bytes: 0, files: 0 };
  }
  return out;
}

function getPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function toIdentityKey(normalizedPath, platform) {
  if (!normalizedPath) return null;
  return platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
}

function toSlashes(relPath) {
  return String(relPath || '').replace(/\\/g, '/');
}

function formatWorkspaceRelative(workspaceRoot, candidatePath, platform) {
  const pathApi = getPathApi(platform);
  const rel = pathApi.relative(pathApi.resolve(workspaceRoot), pathApi.resolve(candidatePath));
  if (!rel) return '.';
  return toSlashes(rel);
}

/**
 * Checks whether `candidatePath` resolves strictly inside (or equal to when `allowRoot`) `rootPath`.
 */
export function isPathWithinRoot(rootPath, candidatePath, { platform = process.platform, allowRoot = false } = {}) {
  if (typeof rootPath !== 'string' || typeof candidatePath !== 'string') return false;
  if (!rootPath.trim() || !candidatePath.trim()) return false;
  if (rootPath.includes('\0') || candidatePath.includes('\0')) return false;

  const pathApi = getPathApi(platform);
  const rootResolved = pathApi.resolve(rootPath);
  const candResolved = pathApi.resolve(candidatePath);
  const cmpRoot = platform === 'win32' ? rootResolved.toLowerCase() : rootResolved;
  const cmpCand = platform === 'win32' ? candResolved.toLowerCase() : candResolved;
  const rel = pathApi.relative(cmpRoot, cmpCand);
  if (rel === '') return allowRoot;
  return !rel.startsWith('..') && !pathApi.isAbsolute(rel);
}

/**
 * Normalizes a stored media path into display path + canonical identity key without reading file bytes.
 */
export function normalizeCanonicalPath(rawPath, { workspaceRoot, platform = process.platform } = {}) {
  if (typeof rawPath !== 'string') {
    return {
      ok: false,
      rawPath: null,
      displayPath: null,
      canonicalPath: null,
      identityKey: null,
      inWorkspace: false,
      pathIdentity: 'uncertain',
      reason: 'Missing or non-string media path.'
    };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return {
      ok: false,
      rawPath,
      displayPath: null,
      canonicalPath: null,
      identityKey: null,
      inWorkspace: false,
      pathIdentity: 'uncertain',
      reason: 'Media path is empty.'
    };
  }
  if (trimmed.includes('\0')) {
    return {
      ok: false,
      rawPath,
      displayPath: null,
      canonicalPath: null,
      identityKey: null,
      inWorkspace: false,
      pathIdentity: 'uncertain',
      reason: 'Media path contains invalid NUL character.'
    };
  }

  const pathApi = getPathApi(platform);
  const isAbs = pathApi.isAbsolute(trimmed);
  if (!isAbs) {
    return {
      ok: false,
      rawPath: trimmed,
      displayPath: trimmed,
      canonicalPath: null,
      identityKey: null,
      inWorkspace: false,
      pathIdentity: 'uncertain',
      reason: 'Relative media path cannot be resolved unambiguously.'
    };
  }

  const normalized = pathApi.normalize(pathApi.resolve(trimmed));
  const identityKey = toIdentityKey(normalized, platform);
  const inWorkspace = workspaceRoot
    ? isPathWithinRoot(workspaceRoot, normalized, { platform, allowRoot: false })
    : false;

  return {
    ok: true,
    rawPath: trimmed,
    displayPath: normalized,
    canonicalPath: normalized,
    identityKey,
    inWorkspace,
    pathIdentity: inWorkspace ? 'known' : 'uncertain',
    reason: inWorkspace ? null : 'Path is outside the configured FramePilot workspace root.'
  };
}

/**
 * Classifies a workspace-relative POSIX-style path into one of the Phase 1 storage categories.
 */
export function classifyWorkspaceFile(workspaceRelPath, { registeredMediaKeys = null, workspaceRoot = null, platform = process.platform } = {}) {
  const rel = toSlashes(workspaceRelPath).replace(/^\/+/, '');
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0) return 'other';

  const lowerRel = rel.toLowerCase();
  const baseName = parts[parts.length - 1];
  const lowerBase = baseName.toLowerCase();
  const ext = path.posix.extname(lowerBase);

  // Temp / partial / cache / derived assets always win regardless of folder
  if (
    lowerBase.endsWith('.part') ||
    lowerBase.endsWith('.tmp') ||
    lowerBase.includes('.tmp.') ||
    lowerBase.endsWith('.partial') ||
    parts.some(p => {
      const lp = p.toLowerCase();
      return lp === 'intelligence-frames' || lp === 'cache' || lp === 'tmp' || lp === 'temp' || lp === 'previews' || lp === 'thumbnails';
    })
  ) {
    return 'temp_cache';
  }

  // Root-level project pointer and snapshots directory
  if (parts.length === 1 && lowerBase === 'project.json') {
    return 'snapshots_metadata';
  }
  if (parts[0] === 'projects' && parts.length === 2 && lowerBase.endsWith('.json')) {
    return 'snapshots_metadata';
  }

  // Inside workspace/<projectId>/...
  if (parts.length >= 2 && parts[0] !== 'projects') {
    const sub = parts.slice(1);
    const firstSub = sub[0].toLowerCase();

    if (firstSub === 'deliverables') {
      return 'deliverables';
    }
    if (firstSub === 'qa' || lowerBase === 'qa-reports.json') {
      return 'qa_reports';
    }
    if (
      lowerBase === 'executions.json' ||
      lowerBase === 'audit.log.jsonl' ||
      ext === '.log' ||
      ext === '.jsonl'
    ) {
      return 'logs_executions';
    }
    if (
      lowerBase === 'intelligence.json' ||
      lowerBase === 'semantic.json' ||
      lowerBase === 'recommendations.json' ||
      lowerBase === 'proposals.json'
    ) {
      return 'snapshots_metadata';
    }

    // Registered media path match takes priority inside project dir
    if (registeredMediaKeys && workspaceRoot) {
      const pathApi = getPathApi(platform);
      const absCandidate = pathApi.resolve(workspaceRoot, ...parts);
      if (registeredMediaKeys.has(toIdentityKey(absCandidate, platform))) {
        return 'media';
      }
    }

    if (sub.length === 1 && MEDIA_EXTENSIONS.has(ext)) {
      return 'media';
    }
  }

  if (lowerRel === '.gitkeep') {
    return 'other';
  }
  return 'other';
}

function summarizeMediaRoles(media) {
  const streams = Array.isArray(media?.streams) ? media.streams : [];
  if (streams.length === 0) return { roles: [], enabledStreamCount: 0, totalStreamCount: 0 };
  const roles = [];
  let enabledCount = 0;
  for (const s of streams) {
    if (!s || typeof s !== 'object') continue;
    if (!s.enabled) continue;
    enabledCount++;
    const bits = [];
    if (s.category) bits.push(String(s.category));
    else if (s.type) bits.push(String(s.type));
    if (s.priority) bits.push(String(s.priority));
    if (s.syncReference) bits.push('sync-ref');
    if (s.sourceLabel) bits.push(String(s.sourceLabel));
    const label = bits.join(' · ') || 'enabled';
    if (!roles.includes(label)) roles.push(label);
  }
  return { roles, enabledStreamCount: enabledCount, totalStreamCount: streams.length };
}

function buildStreamToMediaLookup(project) {
  const map = new Map();
  const mediaList = Array.isArray(project?.media) ? project.media : [];
  for (const media of mediaList) {
    if (!media || typeof media !== 'object' || typeof media.id !== 'string' || !media.id) continue;
    const streams = Array.isArray(media.streams) ? media.streams : [];
    for (const stream of streams) {
      if (stream && typeof stream === 'object' && typeof stream.id === 'string' && stream.id) {
        map.set(stream.id, media.id);
      }
    }
  }
  return map;
}

function resolveMediaIdFromStreamId(streamId, streamToMedia = null) {
  if (typeof streamId !== 'string' || !streamId.trim()) return null;
  const trimmed = streamId.trim();
  if (streamToMedia?.has(trimmed)) {
    return streamToMedia.get(trimmed);
  }
  // Fallback for canonical FramePilot stream ID format: `<mediaId>:stream:<streamIndex>`
  const match = trimmed.match(/^(.+):stream:\d+$/);
  return match && match[1] ? match[1] : null;
}

function collectEdlMediaIds(project) {
  const ids = new Set();
  const segments = project?.edl?.segments;
  if (!Array.isArray(segments)) return ids;
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    for (const key of ['audio', 'base', 'presenter', 'screen', 'video']) {
      const track = seg[key];
      if (track && typeof track.mediaId === 'string' && track.mediaId) {
        ids.add(track.mediaId);
      }
    }
    if (Array.isArray(seg.layers)) {
      for (const layer of seg.layers) {
        if (layer && typeof layer.mediaId === 'string' && layer.mediaId) {
          ids.add(layer.mediaId);
        }
      }
    }
  }
  return ids;
}

/**
 * Extracts all media IDs referenced by `project.sync`.
 * Supports the real persisted schema (`sync.referenceStreamId` and `sync.results` Record<streamId, SyncResult>)
 * as well as legacy array/reference/pairs shapes defensively. Never mutates `project`.
 */
export function collectSyncMediaIds(project, streamToMedia = null) {
  const ids = new Set();
  const sync = project?.sync;
  if (!sync || typeof sync !== 'object' || Array.isArray(sync)) return ids;

  const lookup = streamToMedia instanceof Map ? streamToMedia : buildStreamToMediaLookup(project);
  const addStream = streamId => {
    const mediaId = resolveMediaIdFromStreamId(streamId, lookup);
    if (mediaId) ids.add(mediaId);
  };

  // Current persisted schema: `sync.referenceStreamId`
  if (typeof sync.referenceStreamId === 'string' && sync.referenceStreamId) {
    addStream(sync.referenceStreamId);
  }
  // Legacy defensive shape: `sync.reference.mediaId` / `sync.reference.streamId`
  if (sync.reference && typeof sync.reference === 'object') {
    if (typeof sync.reference.mediaId === 'string' && sync.reference.mediaId) {
      ids.add(sync.reference.mediaId);
    }
    if (typeof sync.reference.streamId === 'string' && sync.reference.streamId) {
      addStream(sync.reference.streamId);
    }
  }

  // Current persisted schema: `sync.results` is a plain object keyed by streamId (`Record<streamId, SyncResult>`)
  if (Array.isArray(sync.results)) {
    for (const r of sync.results) {
      if (!r || typeof r !== 'object') continue;
      if (typeof r.mediaId === 'string' && r.mediaId) ids.add(r.mediaId);
      if (typeof r.streamId === 'string' && r.streamId) addStream(r.streamId);
    }
  } else if (sync.results && typeof sync.results === 'object') {
    for (const [keyStreamId, result] of Object.entries(sync.results)) {
      if (!result || typeof result !== 'object') {
        addStream(keyStreamId);
        continue;
      }
      if (typeof result.mediaId === 'string' && result.mediaId) {
        ids.add(result.mediaId);
      }
      if (typeof result.streamId === 'string' && result.streamId) {
        addStream(result.streamId);
      } else {
        addStream(keyStreamId);
      }
    }
  }

  // Additional legacy/defensive containers
  if (Array.isArray(sync.streams)) {
    for (const s of sync.streams) {
      if (!s || typeof s !== 'object') continue;
      if (typeof s.mediaId === 'string' && s.mediaId) ids.add(s.mediaId);
      if (typeof s.streamId === 'string' && s.streamId) addStream(s.streamId);
    }
  }
  if (Array.isArray(sync.pairs)) {
    for (const p of sync.pairs) {
      if (!p || typeof p !== 'object') continue;
      if (typeof p?.reference?.mediaId === 'string' && p.reference.mediaId) ids.add(p.reference.mediaId);
      if (typeof p?.reference?.streamId === 'string' && p.reference.streamId) addStream(p.reference.streamId);
      if (typeof p?.target?.mediaId === 'string' && p.target.mediaId) ids.add(p.target.mediaId);
      if (typeof p?.target?.streamId === 'string' && p.target.streamId) addStream(p.target.streamId);
      if (typeof p?.mediaId === 'string' && p.mediaId) ids.add(p.mediaId);
    }
  }

  return ids;
}

function classifySidecarPathStatus(rawPath, { workspaceRoot, platform, knownFileStats }) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { pathStatus: 'not_applicable', normalizedPath: null };
  }
  const norm = normalizeCanonicalPath(rawPath, { workspaceRoot, platform });
  if (!norm.ok) {
    return { pathStatus: 'unresolved', normalizedPath: norm.displayPath };
  }
  if (!norm.inWorkspace) {
    return { pathStatus: 'outside_workspace', normalizedPath: norm.canonicalPath };
  }
  const cached = knownFileStats?.get(norm.identityKey) ?? null;
  if (!cached) {
    return { pathStatus: 'missing', normalizedPath: norm.canonicalPath };
  }
  if (cached.isSymlink) {
    return { pathStatus: 'unknown', normalizedPath: norm.canonicalPath };
  }
  if (cached.exists === true) {
    return { pathStatus: 'in_workspace', normalizedPath: norm.canonicalPath };
  }
  if (cached.exists === false) {
    return { pathStatus: 'missing', normalizedPath: norm.canonicalPath };
  }
  return { pathStatus: 'unknown', normalizedPath: norm.canonicalPath };
}

function extractSidecarReferencesFromDoc({
  sidecarType,
  sidecarFile,
  projectId,
  doc,
  streamToMedia,
  workspaceRoot,
  platform,
  knownFileStats
}) {
  const refs = [];
  const warnings = [];
  let schemaRecognized = true;

  const pushRef = ({
    mediaId = null,
    streamId = null,
    rawPath = null,
    referenceKind = 'source_media',
    lifecycleState = 'historical',
    evidenceField
  }) => {
    const resolvedMediaId =
      typeof mediaId === 'string' && mediaId.trim()
        ? mediaId.trim()
        : resolveMediaIdFromStreamId(streamId, streamToMedia);
    const { pathStatus, normalizedPath } = classifySidecarPathStatus(rawPath, {
      workspaceRoot,
      platform,
      knownFileStats
    });
    refs.push({
      sidecarType,
      sidecarFile,
      projectId,
      mediaId: resolvedMediaId,
      streamId: typeof streamId === 'string' && streamId.trim() ? streamId.trim() : null,
      path: normalizedPath,
      pathStatus,
      referenceKind,
      lifecycleState,
      evidenceField
    });
  };

  if (sidecarType === 'intelligence') {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      schemaRecognized = false;
    } else {
      const hasKnownTop =
        'audioSource' in doc || 'transcription' in doc || 'silence' in doc || 'visualAnalysis' in doc;
      if (!hasKnownTop) {
        schemaRecognized = false;
      } else {
        const audioState = doc.stale ? 'stale' : 'completed';
        if (doc.audioSource && typeof doc.audioSource === 'object') {
          if (doc.audioSource.mediaId || doc.audioSource.streamId) {
            pushRef({
              mediaId: doc.audioSource.mediaId ?? null,
              streamId: doc.audioSource.streamId ?? null,
              referenceKind: 'source_media',
              lifecycleState: audioState,
              evidenceField: 'audioSource'
            });
          }
        }
        const seenIntelPairs = new Set();
        const addIntervalGroup = (items, evidenceField) => {
          if (!Array.isArray(items)) return;
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const sid = typeof item.streamId === 'string' ? item.streamId : null;
            const mid = typeof item.sourceId === 'string' ? item.sourceId : null;
            if (!sid && !mid) continue;
            const key = `${evidenceField}|${mid ?? ''}|${sid ?? ''}`;
            if (seenIntelPairs.has(key)) continue;
            seenIntelPairs.add(key);
            pushRef({
              mediaId: mid,
              streamId: sid,
              referenceKind: 'source_media',
              lifecycleState: audioState,
              evidenceField
            });
          }
        };
        addIntervalGroup(doc.transcription?.segments, 'transcription.segments[]');
        addIntervalGroup(doc.silence?.pauses, 'silence.pauses[]');
        addIntervalGroup(doc.silence?.speechIntervals, 'silence.speechIntervals[]');

        if (doc.visualAnalysis && typeof doc.visualAnalysis === 'object') {
          const visualState = doc.visualAnalysis.stale ? 'stale' : 'completed';
          if (Array.isArray(doc.visualAnalysis.sources)) {
            doc.visualAnalysis.sources.forEach((src, i) => {
              if (!src || typeof src !== 'object') return;
              if (!src.mediaId && !src.streamId) return;
              pushRef({
                mediaId: src.mediaId ?? null,
                streamId: src.streamId ?? null,
                referenceKind: 'source_media',
                lifecycleState: visualState,
                evidenceField: `visualAnalysis.sources[${i}]`
              });
            });
          }
          if (Array.isArray(doc.visualAnalysis.keyframes)) {
            doc.visualAnalysis.keyframes.forEach((kf, i) => {
              if (!kf || typeof kf !== 'object') return;
              if (!kf.sourceId && !kf.streamId && !kf.path) return;
              pushRef({
                mediaId: kf.sourceId ?? null,
                streamId: kf.streamId ?? null,
                rawPath: kf.path ?? null,
                referenceKind: 'derived_frame',
                lifecycleState: 'derived',
                evidenceField: `visualAnalysis.keyframes[${i}]`
              });
            });
          }
        }
      }
    }
  } else if (sidecarType === 'semantic') {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.events)) {
      schemaRecognized = false;
    } else {
      const state = doc.stale ? 'stale' : 'historical';
      const seenSem = new Set();
      doc.events.forEach((ev, i) => {
        if (!ev || typeof ev !== 'object') return;
        const mid = typeof ev.sourceId === 'string' ? ev.sourceId : null;
        const sid = typeof ev.streamId === 'string' ? ev.streamId : null;
        if (!mid && !sid) return;
        const key = `${mid ?? ''}|${sid ?? ''}`;
        if (seenSem.has(key)) return;
        seenSem.add(key);
        pushRef({
          mediaId: mid,
          streamId: sid,
          referenceKind: 'source_media',
          lifecycleState: state,
          evidenceField: `events[${i}]`
        });
      });
    }
  } else if (sidecarType === 'recommendations') {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.recommendations)) {
      schemaRecognized = false;
    } else {
      doc.recommendations.forEach((rec, i) => {
        if (!rec || typeof rec !== 'object') return;
        const status = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
        const lifecycleState =
          status === 'dismissed' || status === 'applied' || status === 'rejected'
            ? 'historical'
            : 'pending';
        if (rec.sourceId || rec.streamId) {
          pushRef({
            mediaId: rec.sourceId ?? null,
            streamId: rec.streamId ?? null,
            referenceKind: 'source_media',
            lifecycleState,
            evidenceField: `recommendations[${i}]`
          });
        }
        if (Array.isArray(rec.sourceReferences)) {
          rec.sourceReferences.forEach((sr, j) => {
            if (!sr || typeof sr !== 'object') return;
            if (!sr.mediaId && !sr.streamId) return;
            pushRef({
              mediaId: sr.mediaId ?? null,
              streamId: sr.streamId ?? null,
              referenceKind: 'source_media',
              lifecycleState,
              evidenceField: `recommendations[${i}].sourceReferences[${j}]`
            });
          });
        }
      });
    }
  } else if (sidecarType === 'proposals') {
    if (!Array.isArray(doc)) {
      schemaRecognized = false;
    } else {
      doc.forEach((prop, i) => {
        if (!prop || typeof prop !== 'object') return;
        const isHistorical = Boolean(prop.applied) || prop.approval?.status === 'rejected';
        const lifecycleState = isHistorical ? 'historical' : 'pending';
        const segs = prop.proposedEdl?.segments;
        if (!Array.isArray(segs)) return;
        const seenProp = new Set();
        segs.forEach((seg, j) => {
          if (!seg || typeof seg !== 'object') return;
          for (const trackKey of ['audio', 'base', 'presenter', 'screen', 'video']) {
            const tr = seg[trackKey];
            if (!tr || typeof tr !== 'object') continue;
            if (!tr.mediaId && !tr.streamId) continue;
            const k = `${tr.mediaId ?? ''}|${tr.streamId ?? ''}`;
            if (seenProp.has(k)) continue;
            seenProp.add(k);
            pushRef({
              mediaId: tr.mediaId ?? null,
              streamId: tr.streamId ?? null,
              referenceKind: 'source_media',
              lifecycleState,
              evidenceField: `proposals[${i}].proposedEdl.segments[${j}].${trackKey}`
            });
          }
        });
      });
    }
  } else if (sidecarType === 'executions') {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.jobs)) {
      schemaRecognized = false;
    } else {
      doc.jobs.forEach((job, i) => {
        if (!job || typeof job !== 'object') return;
        const active = job.status === 'queued' || job.status === 'running';
        const lifecycleState = active ? 'active' : 'historical';
        if (typeof job.outputPath === 'string' && job.outputPath.trim()) {
          pushRef({
            rawPath: job.outputPath,
            referenceKind: 'deliverable_output',
            lifecycleState,
            evidenceField: `jobs[${i}].outputPath`
          });
        }
        if (typeof job.logPath === 'string' && job.logPath.trim()) {
          pushRef({
            rawPath: job.logPath,
            referenceKind: 'execution_log',
            lifecycleState,
            evidenceField: `jobs[${i}].logPath`
          });
        }
        if (Array.isArray(job.referencedMediaIds)) {
          for (const mid of job.referencedMediaIds) {
            if (typeof mid === 'string' && mid.trim()) {
              pushRef({
                mediaId: mid,
                referenceKind: 'source_media',
                lifecycleState,
                evidenceField: `jobs[${i}].referencedMediaIds[]`
              });
            }
          }
        }
      });
    }
  } else if (sidecarType === 'qa_reports') {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.reports)) {
      schemaRecognized = false;
    } else {
      doc.reports.forEach((rep, i) => {
        if (!rep || typeof rep !== 'object') return;
        if (typeof rep.outputPath === 'string' && rep.outputPath.trim()) {
          pushRef({
            rawPath: rep.outputPath,
            referenceKind: 'deliverable_output',
            lifecycleState: 'historical',
            evidenceField: `reports[${i}].outputPath`
          });
        }
        if (Array.isArray(rep.sampledFrames)) {
          rep.sampledFrames.forEach((frame, j) => {
            if (!frame || typeof frame !== 'object') return;
            if (typeof frame.evidencePath === 'string' && frame.evidencePath.trim()) {
              pushRef({
                rawPath: frame.evidencePath,
                referenceKind: 'qa_evidence',
                lifecycleState: 'historical',
                evidenceField: `reports[${i}].sampledFrames[${j}].evidencePath`
              });
            }
          });
        }
      });
    }
  } else {
    schemaRecognized = false;
  }

  if (!schemaRecognized) {
    warnings.push(
      makeWarning(
        'sidecar_schema_unknown',
        `Unrecognized schema in ${sidecarType} sidecar; coverage is incomplete.`,
        sidecarFile
      )
    );
  }

  return { refs, warnings, schemaRecognized };
}

/**
 * Safely scans known per-project JSON sidecars read-only for schema-grounded media/output references.
 */
export async function scanProjectSidecars({
  projects,
  workspaceRoot,
  platform = process.platform,
  fsOps = null,
  knownFileStats = null,
  maxSidecarBytes = DEFAULT_MAX_SIDECAR_BYTES
}) {
  const ops = resolveSnapshotFsOps(fsOps);
  const pathApi = getPathApi(platform);
  const sidecarReferences = [];
  const scannedSidecars = [];
  const warnings = [];
  let partial = false;

  for (const projEntry of projects) {
    const rawProject = projEntry.raw ?? projEntry;
    const projectId = projEntry.id ?? rawProject.id;
    if (!projectId || typeof projectId !== 'string') continue;
    const streamToMedia = buildStreamToMediaLookup(rawProject);

    for (const def of KNOWN_SIDECAR_FILES) {
      const relFile = `${projectId}/${def.fileName}`;
      const fullPath = pathApi.join(workspaceRoot, projectId, def.fileName);
      if (!isPathWithinRoot(workspaceRoot, fullPath, { platform, allowRoot: false })) {
        partial = true;
        warnings.push(makeWarning('path_outside_workspace', 'Skipped sidecar path outside workspace root.', relFile));
        continue;
      }

      let st;
      try {
        st = await ops.lstat(fullPath);
      } catch (err) {
        const code = formatErrorCode(err);
        if (code === 'ENOENT') continue; // Sidecar simply not generated yet for this project
        partial = true;
        warnings.push(makeWarning('sidecar_stat_error', `Unable to inspect sidecar metadata (${code}).`, relFile));
        continue;
      }

      if (st.isSymbolicLink()) {
        partial = true;
        warnings.push(makeWarning('symlink_skipped', 'Skipped symlinked sidecar file.', relFile));
        continue;
      }
      if (!st.isFile()) continue;

      if (Number(st.size) > maxSidecarBytes) {
        partial = true;
        warnings.push(
          makeWarning(
            'sidecar_too_large',
            `Skipped sidecar exceeding ${maxSidecarBytes} byte read limit.`,
            relFile
          )
        );
        continue;
      }

      let parsed;
      try {
        const raw = await ops.readFile(fullPath, 'utf8');
        parsed = JSON.parse(raw);
      } catch (err) {
        partial = true;
        const code = formatErrorCode(err);
        warnings.push(
          makeWarning(
            err instanceof SyntaxError ? 'sidecar_invalid_json' : 'sidecar_read_error',
            `Failed to parse sidecar (${err instanceof SyntaxError ? 'SyntaxError' : code}).`,
            relFile
          )
        );
        continue;
      }

      const extracted = extractSidecarReferencesFromDoc({
        sidecarType: def.sidecarType,
        sidecarFile: relFile,
        projectId,
        doc: parsed,
        streamToMedia,
        workspaceRoot,
        platform,
        knownFileStats
      });

      scannedSidecars.push({
        projectId,
        sidecarType: def.sidecarType,
        sidecarFile: relFile,
        schemaRecognized: extracted.schemaRecognized,
        referenceCount: extracted.refs.length
      });

      if (!extracted.schemaRecognized) partial = true;
      for (const w of extracted.warnings) warnings.push(w);
      for (const r of extracted.refs) sidecarReferences.push(r);
    }
  }

  const counts = {
    total: sidecarReferences.length,
    active: 0,
    pending: 0,
    completed: 0,
    stale: 0,
    derived: 0,
    historical: 0
  };
  for (const r of sidecarReferences) {
    if (Object.prototype.hasOwnProperty.call(counts, r.lifecycleState)) {
      counts[r.lifecycleState]++;
    }
  }

  return {
    sidecarReferences,
    sidecarCoverage: {
      scannedSidecars,
      counts,
      warnings,
      limitations: [
        'Current executions.json records do not persist source mediaIds inside jobs; only outputPath and logPath are recorded.',
        'Current qa-reports.json records store outputPath and sampledFrames[].evidencePath, not source mediaIds.',
        'audit.log.jsonl is intentionally not parsed as a live media dependency store (append-only audit history).'
      ]
    },
    warnings,
    partial
  };
}

function extractArchiveSnapshotProjectId(fileName, knownProjectIds) {
  // Matches `<projectId>.edl-v15.json` or `<projectId>.json`
  if (!fileName.endsWith('.json')) return null;
  const stem = fileName.slice(0, -5);
  if (knownProjectIds.has(stem)) return stem;
  const edlIdx = stem.indexOf('.edl-');
  if (edlIdx > 0) {
    const candidate = stem.slice(0, edlIdx);
    if (knownProjectIds.has(candidate)) return candidate;
    return candidate;
  }
  return null;
}

function isPrimarySnapshotFile(fileName) {
  return fileName.endsWith('.json') && !fileName.includes('.edl-');
}

function makeWarning(code, message, relPath = null) {
  return relPath ? { code, message, path: relPath } : { code, message };
}

function formatErrorCode(err) {
  if (!err || typeof err !== 'object') return 'UNKNOWN_ERROR';
  return typeof err.code === 'string' && err.code ? err.code : 'UNKNOWN_ERROR';
}

function resolveSnapshotFsOps(fsOps) {
  return {
    readdir: fsOps?.readdir ?? ((dir, opts) => fs.readdir(dir, opts)),
    lstat: fsOps?.lstat ?? (p => fs.lstat(p)),
    realpath: fsOps?.realpath ?? (p => fs.realpath(p)),
    readFile: fsOps?.readFile ?? ((p, enc) => fs.readFile(p, enc))
  };
}

/**
 * Loads project snapshot metadata strictly read-only from `workspace/projects/*.json`.
 * Ignores archive snapshots (`*.edl-*.json`) as primary project records.
 */
async function loadProjectSnapshots({ workspaceRoot, projectsDir, ops, platform, warnings }) {
  const projects = new Map();
  let projectsDirExists = false;
  let partial = false;

  try {
    const st = await ops.lstat(projectsDir);
    if (st.isSymbolicLink()) {
      partial = true;
      warnings.push(makeWarning('symlink_skipped', 'Projects directory is a symlink and was not traversed.', 'projects'));
      return { projects, projectsDirExists: false, partial };
    }
    if (!st.isDirectory()) {
      partial = true;
      warnings.push(makeWarning('projects_dir_not_directory', 'workspace/projects exists but is not a directory.', 'projects'));
      return { projects, projectsDirExists: false, partial };
    }
    projectsDirExists = true;
  } catch (err) {
    const code = formatErrorCode(err);
    if (code !== 'ENOENT') {
      partial = true;
      warnings.push(makeWarning('projects_dir_inaccessible', `Unable to access projects directory (${code}).`, 'projects'));
    }
    return { projects, projectsDirExists: false, partial };
  }

  let entries = [];
  try {
    entries = await ops.readdir(projectsDir, { withFileTypes: true });
  } catch (err) {
    partial = true;
    warnings.push(makeWarning('projects_dir_read_error', `Unable to list projects directory (${formatErrorCode(err)}).`, 'projects'));
    return { projects, projectsDirExists, partial };
  }

  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!isPrimarySnapshotFile(name)) continue;
    const rel = `projects/${name}`;
    const fullPath = getPathApi(platform).join(projectsDir, name);
    try {
      const st = await ops.lstat(fullPath);
      if (st.isSymbolicLink()) {
        partial = true;
        warnings.push(makeWarning('symlink_skipped', 'Skipped symlinked project snapshot.', rel));
        continue;
      }
      if (!st.isFile()) continue;
      const raw = await ops.readFile(fullPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string' || !parsed.id.trim()) {
        partial = true;
        warnings.push(makeWarning('invalid_snapshot', 'Project snapshot JSON is missing a valid id.', rel));
        continue;
      }
      const id = parsed.id.trim();
      if (!projects.has(id)) {
        projects.set(id, {
          id,
          name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : id,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : null,
          snapshotFile: name,
          snapshotFound: true,
          raw: parsed
        });
      }
    } catch (err) {
      partial = true;
      const code = formatErrorCode(err);
      const warnCode = code === 'SyntaxError' || err instanceof SyntaxError ? 'invalid_snapshot_json' : 'snapshot_read_error';
      warnings.push(makeWarning(warnCode, `Failed to read project snapshot (${code === 'UNKNOWN_ERROR' ? err?.name || 'Error' : code}).`, rel));
    }
  }

  return { projects, projectsDirExists, partial };
}

/**
 * Builds the read-only media reference inventory and duplicate-candidate reports from loaded project metadata.
 */
export async function collectMediaReferences({
  projects,
  workspaceRoot,
  platform = process.platform,
  fsOps = null,
  knownFileStats = null
}) {
  const ops = resolveSnapshotFsOps(fsOps);
  const warnings = [];
  let partial = false;
  const rows = [];
  const registeredMediaKeys = new Set();

  for (const projEntry of projects) {
    const rawProject = projEntry.raw ?? projEntry;
    const projectId = projEntry.id ?? rawProject.id;
    const projectName = projEntry.name ?? rawProject.name ?? projectId;
    const mediaList = Array.isArray(rawProject.media) ? rawProject.media : [];
    const edlMediaIds = collectEdlMediaIds(rawProject);
    const streamToMedia = buildStreamToMediaLookup(rawProject);
    const syncMediaIds = collectSyncMediaIds(rawProject, streamToMedia);
    const hasEdl = Boolean(rawProject.edl && Array.isArray(rawProject.edl.segments));
    const hasSync = Boolean(rawProject.sync && typeof rawProject.sync === 'object');

    for (const media of mediaList) {
      if (!media || typeof media !== 'object') continue;
      const mediaId = typeof media.id === 'string' ? media.id : null;
      const mediaName = typeof media.name === 'string' && media.name.trim() ? media.name.trim() : null;
      const storedPath = typeof media.path === 'string' ? media.path : null;
      const declaredSizeBytes =
        typeof media.sizeBytes === 'number' && Number.isFinite(media.sizeBytes) && media.sizeBytes >= 0
          ? media.sizeBytes
          : null;

      const norm = normalizeCanonicalPath(storedPath, { workspaceRoot, platform });
      if (norm.ok && norm.inWorkspace && norm.identityKey) {
        registeredMediaKeys.add(norm.identityKey);
      }

      const roleSummary = summarizeMediaRoles(media);
      let exists = null;
      let isRegularFile = null;
      let isSymlink = false;
      let sizeBytes = null;
      let mtimeIso = null;
      let statErrorCode = null;
      let pathIdentity = norm.pathIdentity;
      let workspaceRelativePath = null;
      let ownerProjectId = null;

      if (norm.ok && norm.inWorkspace) {
        workspaceRelativePath = formatWorkspaceRelative(workspaceRoot, norm.canonicalPath, platform);
        const relParts = workspaceRelativePath.split('/').filter(Boolean);
        if (relParts.length >= 2 && relParts[0] !== 'projects') {
          ownerProjectId = relParts[0];
        }

        const cached = knownFileStats?.get(norm.identityKey) ?? null;
        if (cached) {
          exists = cached.exists;
          isRegularFile = cached.isRegularFile;
          isSymlink = Boolean(cached.isSymlink);
          sizeBytes = cached.sizeBytes ?? null;
          mtimeIso = cached.mtimeIso ?? null;
          statErrorCode = cached.errorCode ?? null;
          if (cached.pathIdentity === 'uncertain') pathIdentity = 'uncertain';
        } else {
          try {
            const st = await ops.lstat(norm.canonicalPath);
            if (st.isSymbolicLink()) {
              isSymlink = true;
              exists = true;
              isRegularFile = false;
              pathIdentity = 'uncertain';
              statErrorCode = 'SYMLINK_SKIPPED';
              partial = true;
              warnings.push(
                makeWarning(
                  'symlink_media_skipped',
                  `Media path is a symlink and was not followed (${workspaceRelativePath}).`,
                  workspaceRelativePath
                )
              );
            } else {
              exists = true;
              isRegularFile = st.isFile();
              sizeBytes = st.isFile() ? Number(st.size) : null;
              mtimeIso = st.mtime instanceof Date && !Number.isNaN(st.mtime.getTime())
                ? st.mtime.toISOString()
                : null;
              if (!st.isFile()) {
                pathIdentity = 'uncertain';
                statErrorCode = 'NOT_REGULAR_FILE';
                partial = true;
                warnings.push(
                  makeWarning(
                    'media_not_regular_file',
                    `Media path does not refer to a regular file (${workspaceRelativePath}).`,
                    workspaceRelativePath
                  )
                );
              }
            }
          } catch (err) {
            const code = formatErrorCode(err);
            statErrorCode = code;
            if (code === 'ENOENT') {
              exists = false;
              isRegularFile = false;
            } else {
              exists = null;
              isRegularFile = null;
              pathIdentity = 'uncertain';
              partial = true;
              warnings.push(
                makeWarning(
                  'media_stat_error',
                  `Unable to inspect media metadata (${code}).`,
                  workspaceRelativePath
                )
              );
            }
          }
        }
      } else if (norm.ok && !norm.inWorkspace) {
        partial = true;
        statErrorCode = 'OUTSIDE_WORKSPACE';
        warnings.push(
          makeWarning(
            'external_media_path_skipped',
            `Referenced media path for project "${projectName}" is outside the workspace root and was not inspected on disk.`
          )
        );
      } else {
        statErrorCode = 'UNRESOLVED_PATH';
      }

      rows.push({
        projectId,
        projectName,
        mediaId,
        mediaName,
        storedPath,
        canonicalPath: norm.canonicalPath,
        identityKey: norm.identityKey,
        workspaceRelativePath,
        ownerProjectId,
        inWorkspace: norm.inWorkspace,
        pathIdentity,
        resolutionReason: norm.reason,
        exists,
        isRegularFile,
        isSymlink,
        sizeBytes,
        declaredSizeBytes,
        mtimeIso,
        importedAt: typeof media.importedAt === 'string' ? media.importedAt : null,
        statErrorCode,
        roles: roleSummary.roles,
        enabledStreamCount: roleSummary.enabledStreamCount,
        totalStreamCount: roleSummary.totalStreamCount,
        edlReferenced: mediaId ? edlMediaIds.has(mediaId) : false,
        edlPresent: hasEdl,
        syncReferenced: mediaId ? syncMediaIds.has(mediaId) : false,
        syncPresent: hasSync,
        // Computed after all rows are gathered
        referenceCount: 1,
        projectCount: 1,
        sameProjectReferenceCount: 1,
        referencingProjectIds: [projectId],
        repeatedSameProject: false,
        sharedAcrossProjects: false,
        weakDuplicateCandidate: false,
        weakDuplicateGroupKey: null,
        weakDuplicateDisclaimer: null,
        classification: 'single_reference',
        flags: []
      });
    }
  }

  // Group by canonical path identityKey
  const byIdentity = new Map();
  for (const row of rows) {
    if (!row.identityKey) continue;
    if (!byIdentity.has(row.identityKey)) byIdentity.set(row.identityKey, []);
    byIdentity.get(row.identityKey).push(row);
  }

  // Group weak duplicate candidates by lowercased filename + reliable byte size across DISTINCT canonical paths
  const byWeakKey = new Map();
  for (const row of rows) {
    const effectiveName = row.mediaName ? row.mediaName.trim().toLowerCase() : null;
    const effectiveSize =
      typeof row.sizeBytes === 'number' && row.sizeBytes >= 0
        ? row.sizeBytes
        : typeof row.declaredSizeBytes === 'number' && row.declaredSizeBytes >= 0
          ? row.declaredSizeBytes
          : null;
    if (!effectiveName || effectiveSize === null || !row.identityKey) continue;
    const weakKey = `${effectiveName}::${effectiveSize}`;
    if (!byWeakKey.has(weakKey)) byWeakKey.set(weakKey, { key: weakKey, name: row.mediaName, sizeBytes: effectiveSize, identityKeys: new Set(), rows: [] });
    const g = byWeakKey.get(weakKey);
    g.identityKeys.add(row.identityKey);
    g.rows.push(row);
  }

  const weakDuplicateCandidates = [];
  const weakKeysWithMultiplePaths = new Set();
  for (const group of byWeakKey.values()) {
    if (group.identityKeys.size > 1) {
      weakKeysWithMultiplePaths.add(group.key);
      const distinctProjects = [...new Set(group.rows.map(r => r.projectId))];
      weakDuplicateCandidates.push({
        groupKey: group.key,
        matchBasis: 'filename_and_size_only',
        provenIdentical: false,
        disclaimer: WEAK_DUPLICATE_DISCLAIMER,
        fileName: group.name,
        sizeBytes: group.sizeBytes,
        distinctPathCount: group.identityKeys.size,
        referenceCount: group.rows.length,
        projectIds: distinctProjects,
        paths: [...new Set(group.rows.map(r => r.workspaceRelativePath || r.canonicalPath))],
        entries: group.rows.map(r => ({
          projectId: r.projectId,
          projectName: r.projectName,
          mediaId: r.mediaId,
          mediaName: r.mediaName,
          canonicalPath: r.canonicalPath,
          workspaceRelativePath: r.workspaceRelativePath,
          sizeBytes: r.sizeBytes ?? r.declaredSizeBytes,
          exists: r.exists
        }))
      });
    }
  }

  // Finalize reference counts, flags, and primary classifications
  const duplicateGroups = [];
  for (const [identityKey, groupRows] of byIdentity.entries()) {
    const projectIds = [...new Set(groupRows.map(r => r.projectId))];
    const countByProject = new Map();
    for (const r of groupRows) {
      countByProject.set(r.projectId, (countByProject.get(r.projectId) ?? 0) + 1);
    }

    for (const r of groupRows) {
      r.referenceCount = groupRows.length;
      r.projectCount = projectIds.length;
      r.sameProjectReferenceCount = countByProject.get(r.projectId) ?? 1;
      r.referencingProjectIds = projectIds;
      r.repeatedSameProject = r.sameProjectReferenceCount > 1;
      r.sharedAcrossProjects = r.projectCount > 1;
    }

    if (groupRows.length > 1) {
      const sample = groupRows[0];
      duplicateGroups.push({
        identityKey,
        canonicalPath: sample.canonicalPath,
        workspaceRelativePath: sample.workspaceRelativePath,
        matchBasis: 'exact_canonical_path',
        physicalCopiesInWorkspace: sample.inWorkspace && sample.exists === true ? 1 : 0,
        referenceCount: groupRows.length,
        projectCount: projectIds.length,
        sharedAcrossProjects: projectIds.length > 1,
        sizeBytes: sample.sizeBytes,
        exists: sample.exists,
        projectIds,
        projectNames: [...new Set(groupRows.map(r => r.projectName))],
        mediaIds: groupRows.map(r => r.mediaId).filter(Boolean)
      });
    }
  }

  for (const row of rows) {
    const effectiveName = row.mediaName ? row.mediaName.trim().toLowerCase() : null;
    const effectiveSize =
      typeof row.sizeBytes === 'number' && row.sizeBytes >= 0
        ? row.sizeBytes
        : typeof row.declaredSizeBytes === 'number' && row.declaredSizeBytes >= 0
          ? row.declaredSizeBytes
          : null;
    const weakKey = effectiveName && effectiveSize !== null ? `${effectiveName}::${effectiveSize}` : null;
    if (weakKey && weakKeysWithMultiplePaths.has(weakKey)) {
      row.weakDuplicateCandidate = true;
      row.weakDuplicateGroupKey = weakKey;
      row.weakDuplicateDisclaimer = WEAK_DUPLICATE_DISCLAIMER;
    }

    const flags = [];
    if (!row.identityKey || !row.inWorkspace) flags.push('path_unresolved');
    else if (row.exists === false) flags.push('missing_file');
    else if (row.exists === null || row.statErrorCode === 'SYMLINK_SKIPPED' || row.statErrorCode === 'NOT_REGULAR_FILE') flags.push('unknown');
    if (row.sharedAcrossProjects) flags.push('shared_across_projects');
    if (row.repeatedSameProject) flags.push('repeated_reference_same_project');
    if (row.weakDuplicateCandidate) flags.push('weak_duplicate_candidate');
    if (flags.length === 0) flags.push('single_reference');
    row.flags = flags;

    // Clear safety-first primary classification precedence
    if (!row.identityKey || !row.inWorkspace) {
      row.classification = 'path_unresolved';
    } else if (row.exists === false) {
      row.classification = 'missing_file';
    } else if (row.exists === null || row.statErrorCode === 'SYMLINK_SKIPPED' || row.statErrorCode === 'NOT_REGULAR_FILE') {
      row.classification = 'unknown';
    } else if (row.sharedAcrossProjects) {
      row.classification = 'shared_across_projects';
    } else if (row.repeatedSameProject) {
      row.classification = 'repeated_reference_same_project';
    } else if (row.weakDuplicateCandidate) {
      row.classification = 'weak_duplicate_candidate';
    } else {
      row.classification = 'single_reference';
    }
  }

  return {
    references: rows,
    duplicateGroups,
    weakDuplicateCandidates,
    registeredMediaKeys,
    warnings,
    partial
  };
}

/**
 * Performs a bounded, strictly read-only storage & media reference scan of the configured workspace root.
 * Never reads or hashes media file contents, never follows symlinks outside the workspace, and never writes to disk.
 */
export async function scanWorkspaceStorage({
  workspaceRoot,
  activeProjectId = null,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxDepth = DEFAULT_MAX_DEPTH,
  platform = process.platform,
  fsOps = null
} = {}) {
  const startedAtMs = Date.now();
  const scannedAt = new Date(startedAtMs).toISOString();
  const ops = resolveSnapshotFsOps(fsOps);
  const pathApi = getPathApi(platform);

  if (!workspaceRoot || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw new Error('scanWorkspaceStorage requires a configured workspaceRoot.');
  }

  const rootResolved = pathApi.resolve(workspaceRoot);
  const warnings = [];
  let partial = false;
  let filesCounted = 0;
  let directoriesVisited = 0;
  let entriesVisited = 0;
  let entriesLimitHit = false;
  let depthLimitHit = false;

  // Verify root exists without throwing for an empty/missing workspace
  let rootExists = false;
  try {
    const rootStat = await ops.lstat(rootResolved);
    if (rootStat.isSymbolicLink()) {
      partial = true;
      warnings.push(makeWarning('workspace_root_symlink', 'Configured workspace root is a symlink and was not traversed.', '.'));
    } else if (!rootStat.isDirectory()) {
      partial = true;
      warnings.push(makeWarning('workspace_root_not_directory', 'Configured workspace root is not a directory.', '.'));
    } else {
      rootExists = true;
    }
  } catch (err) {
    const code = formatErrorCode(err);
    if (code === 'ENOENT') {
      warnings.push(makeWarning('workspace_missing', 'Workspace directory does not exist yet.', '.'));
    } else {
      partial = true;
      warnings.push(makeWarning('workspace_inaccessible', `Unable to access workspace root (${code}).`, '.'));
    }
  }

  const projectsDir = pathApi.join(rootResolved, 'projects');
  const loaded = rootExists
    ? await loadProjectSnapshots({ workspaceRoot: rootResolved, projectsDir, ops, platform, warnings })
    : { projects: new Map(), projectsDirExists: false, partial };
  if (loaded.partial) partial = true;

  // Collect media reference identity keys first (without extra disk reads on files we'll stat during traversal)
  const initialRegisteredKeys = new Set();
  for (const projEntry of loaded.projects.values()) {
    const mediaList = Array.isArray(projEntry.raw?.media) ? projEntry.raw.media : [];
    for (const m of mediaList) {
      const norm = normalizeCanonicalPath(m?.path, { workspaceRoot: rootResolved, platform });
      if (norm.ok && norm.inWorkspace && norm.identityKey) {
        initialRegisteredKeys.add(norm.identityKey);
      }
    }
  }

  // Bounded iterative BFS traversal over workspaceRoot (no symlink following)
  const knownFileStats = new Map();
  const seenPhysicalKeys = new Set();
  const totalCategories = createEmptyCategories();
  let physicalBytes = 0;
  let physicalFiles = 0;
  let workspaceOverheadBytes = 0;
  let workspaceOverheadFiles = 0;

  const projectMap = new Map();
  const ensureProjectBucket = (id, meta = {}) => {
    if (!projectMap.has(id)) {
      projectMap.set(id, {
        projectId: id,
        projectName: meta.name ?? id,
        isActive: Boolean(activeProjectId && id === activeProjectId),
        snapshotFound: Boolean(meta.snapshotFound),
        directoryExists: false,
        updatedAt: meta.updatedAt ?? null,
        ownedPhysicalBytes: 0,
        ownedPhysicalFiles: 0,
        referencedExternalMediaBytes: 0,
        sharedMediaBytes: 0,
        logicalBytes: 0,
        categories: createEmptyCategories(),
        mediaReferenceCount: 0,
        missingMediaCount: 0,
        unresolvedMediaCount: 0,
        sharedMediaCount: 0,
        repeatedReferenceCount: 0,
        weakDuplicateCount: 0,
        warnings: []
      });
    }
    return projectMap.get(id);
  };

  for (const p of loaded.projects.values()) {
    ensureProjectBucket(p.id, p);
  }

  const knownProjectIds = new Set(loaded.projects.keys());

  if (rootExists) {
    const queue = [{ dir: rootResolved, rel: '', depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift();
      directoriesVisited++;
      let dirents;
      try {
        dirents = await ops.readdir(current.dir, { withFileTypes: true });
      } catch (err) {
        partial = true;
        warnings.push(
          makeWarning(
            'directory_read_error',
            `Unable to read directory (${formatErrorCode(err)}).`,
            current.rel || '.'
          )
        );
        continue;
      }

      for (const dirent of dirents) {
        if (entriesVisited >= maxEntries) {
          entriesLimitHit = true;
          partial = true;
          warnings.push(
            makeWarning('entry_limit_reached', `Scan stopped after visiting ${maxEntries} entries.`, current.rel || '.')
          );
          queue.length = 0;
          break;
        }
        entriesVisited++;
        const name = typeof dirent === 'string' ? dirent : dirent.name;
        const fullPath = pathApi.join(current.dir, name);
        const relPath = current.rel ? `${current.rel}/${name}` : name;

        if (!isPathWithinRoot(rootResolved, fullPath, { platform, allowRoot: false })) {
          partial = true;
          warnings.push(makeWarning('path_outside_workspace', 'Skipped path resolving outside workspace root.', relPath));
          continue;
        }

        let st;
        try {
          st = await ops.lstat(fullPath);
        } catch (err) {
          const code = formatErrorCode(err);
          partial = true;
          const warnCode = code === 'ENOENT' ? 'file_disappeared' : 'stat_error';
          warnings.push(
            makeWarning(
              warnCode,
              code === 'ENOENT'
                ? 'File disappeared during scan.'
                : `Unable to read file metadata (${code}).`,
              relPath
            )
          );
          continue;
        }

        if (st.isSymbolicLink()) {
          partial = true;
          let targetNote = 'symlink target not followed';
          try {
            const resolvedTarget = await ops.realpath(fullPath);
            if (!isPathWithinRoot(rootResolved, resolvedTarget, { platform, allowRoot: false })) {
              targetNote = 'symlink points outside workspace root and was skipped';
            }
          } catch {
            // Broken/inaccessible symlink target; keep warning generic
          }
          warnings.push(makeWarning('symlink_skipped', `Skipped symbolic link (${targetNote}).`, relPath));
          const idKey = toIdentityKey(pathApi.normalize(pathApi.resolve(fullPath)), platform);
          knownFileStats.set(idKey, {
            exists: true,
            isRegularFile: false,
            isSymlink: true,
            sizeBytes: null,
            mtimeIso: null,
            errorCode: 'SYMLINK_SKIPPED',
            pathIdentity: 'uncertain'
          });
          continue;
        }

        if (st.isDirectory()) {
          const parts = relPath.split('/').filter(Boolean);
          if (parts.length === 1 && parts[0] !== 'projects') {
            const bucket = ensureProjectBucket(parts[0], loaded.projects.get(parts[0]) ?? { name: parts[0], snapshotFound: false });
            bucket.directoryExists = true;
          }
          if (current.depth + 1 > maxDepth) {
            depthLimitHit = true;
            partial = true;
            warnings.push(
              makeWarning('depth_limit_reached', `Directory exceeded max scan depth (${maxDepth}).`, relPath)
            );
            continue;
          }
          queue.push({ dir: fullPath, rel: relPath, depth: current.depth + 1 });
          continue;
        }

        if (!st.isFile()) {
          continue;
        }

        const canonicalFull = pathApi.normalize(pathApi.resolve(fullPath));
        const idKey = toIdentityKey(canonicalFull, platform);
        const sizeBytes = Number.isFinite(Number(st.size)) && Number(st.size) >= 0 ? Number(st.size) : 0;
        const mtimeIso = st.mtime instanceof Date && !Number.isNaN(st.mtime.getTime())
          ? st.mtime.toISOString()
          : null;

        knownFileStats.set(idKey, {
          exists: true,
          isRegularFile: true,
          isSymlink: false,
          sizeBytes,
          mtimeIso,
          errorCode: null,
          pathIdentity: 'known'
        });

        // Deduplicate global physical totals by canonical normalized path identity
        if (seenPhysicalKeys.has(idKey)) continue;
        seenPhysicalKeys.add(idKey);

        const category = classifyWorkspaceFile(relPath, {
          registeredMediaKeys: initialRegisteredKeys,
          workspaceRoot: rootResolved,
          platform
        });

        physicalFiles++;
        filesCounted++;
        physicalBytes += sizeBytes;
        totalCategories[category].bytes += sizeBytes;
        totalCategories[category].files += 1;

        const parts = relPath.split('/').filter(Boolean);
        let ownerId = null;
        if (parts.length >= 2 && parts[0] !== 'projects') {
          ownerId = parts[0];
        } else if (parts.length === 2 && parts[0] === 'projects') {
          ownerId = extractArchiveSnapshotProjectId(parts[1], knownProjectIds);
        }

        if (ownerId) {
          const bucket = ensureProjectBucket(ownerId, loaded.projects.get(ownerId) ?? { name: ownerId, snapshotFound: false });
          if (parts[0] !== 'projects') bucket.directoryExists = true;
          bucket.ownedPhysicalBytes += sizeBytes;
          bucket.ownedPhysicalFiles += 1;
          bucket.categories[category].bytes += sizeBytes;
          bucket.categories[category].files += 1;
        } else {
          workspaceOverheadBytes += sizeBytes;
          workspaceOverheadFiles += 1;
        }
      }
    }
  }

  // Collect media references using cached stat results from the bounded scan
  const refResult = await collectMediaReferences({
    projects: Array.from(loaded.projects.values()),
    workspaceRoot: rootResolved,
    platform,
    fsOps: ops,
    knownFileStats
  });
  if (refResult.partial) partial = true;
  for (const w of refResult.warnings) warnings.push(w);

  // Scan known project JSON sidecars read-only for schema-grounded references
  const sidecarResult = await scanProjectSidecars({
    projects: Array.from(loaded.projects.values()),
    workspaceRoot: rootResolved,
    platform,
    fsOps: ops,
    knownFileStats
  });
  if (sidecarResult.partial) partial = true;
  for (const w of sidecarResult.warnings) warnings.push(w);

  // Attach additive sidecar source_media reference counts to inventory rows
  for (const ref of refResult.references) {
    let sidecarActiveCount = 0;
    let sidecarPendingCount = 0;
    let sidecarHistoricalCount = 0;
    for (const sref of sidecarResult.sidecarReferences) {
      if (sref.projectId !== ref.projectId) continue;
      if (sref.referenceKind !== 'source_media') continue;
      if (!ref.mediaId || sref.mediaId !== ref.mediaId) continue;
      if (sref.lifecycleState === 'active') sidecarActiveCount++;
      else if (sref.lifecycleState === 'pending') sidecarPendingCount++;
      else sidecarHistoricalCount++;
    }
    ref.sidecarActiveCount = sidecarActiveCount;
    ref.sidecarPendingCount = sidecarPendingCount;
    ref.sidecarHistoricalCount = sidecarHistoricalCount;
  }

  // Compute shared media bytes (unique physical bytes referenced by >= 2 distinct projects)
  const sharedKeys = new Set();
  const seenSharedBytes = new Set();
  let sharedMediaBytes = 0;
  let sharedMediaFiles = 0;

  for (const ref of refResult.references) {
    if (ref.sharedAcrossProjects && ref.identityKey) {
      sharedKeys.add(ref.identityKey);
      if (ref.inWorkspace && ref.exists === true && typeof ref.sizeBytes === 'number' && !seenSharedBytes.has(ref.identityKey)) {
        seenSharedBytes.add(ref.identityKey);
        sharedMediaBytes += ref.sizeBytes;
        sharedMediaFiles++;
      }
    }
  }

  // Attribute per-project reference stats, external referenced bytes, and shared bytes without duplicating within one project
  const externalSeenPerProject = new Map();
  const sharedSeenPerProject = new Map();
  for (const ref of refResult.references) {
    const bucket = ensureProjectBucket(ref.projectId, loaded.projects.get(ref.projectId) ?? { name: ref.projectName, snapshotFound: true });
    bucket.mediaReferenceCount++;
    if (ref.classification === 'missing_file' || ref.flags.includes('missing_file')) bucket.missingMediaCount++;
    if (ref.classification === 'path_unresolved' || ref.flags.includes('path_unresolved')) bucket.unresolvedMediaCount++;
    if (ref.sharedAcrossProjects) bucket.sharedMediaCount++;
    if (ref.repeatedSameProject) bucket.repeatedReferenceCount++;
    if (ref.weakDuplicateCandidate) bucket.weakDuplicateCount++;

    if (ref.identityKey && ref.inWorkspace && ref.exists === true && typeof ref.sizeBytes === 'number') {
      const isExternal = Boolean(ref.ownerProjectId && ref.ownerProjectId !== ref.projectId);
      if (isExternal) {
        if (!externalSeenPerProject.has(ref.projectId)) externalSeenPerProject.set(ref.projectId, new Set());
        const extSet = externalSeenPerProject.get(ref.projectId);
        if (!extSet.has(ref.identityKey)) {
          extSet.add(ref.identityKey);
          bucket.referencedExternalMediaBytes += ref.sizeBytes;
        }
      }
      if (ref.sharedAcrossProjects) {
        if (!sharedSeenPerProject.has(ref.projectId)) sharedSeenPerProject.set(ref.projectId, new Set());
        const shSet = sharedSeenPerProject.get(ref.projectId);
        if (!shSet.has(ref.identityKey)) {
          shSet.add(ref.identityKey);
          bucket.sharedMediaBytes += ref.sizeBytes;
        }
      }
    }
  }

  let logicalProjectBytes = 0;
  const projectSummaries = [];
  for (const bucket of projectMap.values()) {
    bucket.logicalBytes = bucket.ownedPhysicalBytes + bucket.referencedExternalMediaBytes;
    logicalProjectBytes += bucket.logicalBytes;
    projectSummaries.push(bucket);
  }

  projectSummaries.sort((a, b) => {
    if (b.logicalBytes !== a.logicalBytes) return b.logicalBytes - a.logicalBytes;
    return String(a.projectName).localeCompare(String(b.projectName));
  });

  const referenceCounts = {
    total: refResult.references.length,
    single_reference: 0,
    repeated_reference_same_project: 0,
    shared_across_projects: 0,
    missing_file: 0,
    path_unresolved: 0,
    weak_duplicate_candidate: 0,
    unknown: 0
  };
  for (const r of refResult.references) {
    if (Object.prototype.hasOwnProperty.call(referenceCounts, r.classification)) {
      referenceCounts[r.classification]++;
    }
  }

  const durationMs = Math.max(0, Date.now() - startedAtMs);

  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    readOnly: true,
    scan: {
      scannedAt,
      durationMs,
      workspaceLabel: 'workspace/',
      partial,
      complete: !partial,
      rootExists,
      projectsDirExists: loaded.projectsDirExists,
      filesCounted,
      directoriesVisited,
      entriesVisited,
      entriesLimitHit,
      depthLimitHit,
      hashingPerformed: false,
      mediaContentsRead: false,
      warningCount: warnings.length,
      warnings,
      limitations: DEFAULT_LIMITATIONS
    },
    totals: {
      projectsScanned: loaded.projects.size,
      projectDirectoriesFound: projectSummaries.filter(p => p.directoryExists).length,
      physicalBytes,
      physicalFiles,
      logicalProjectBytes,
      sharedMediaBytes,
      sharedMediaFiles,
      workspaceOverheadBytes,
      workspaceOverheadFiles,
      unclassifiedBytes: totalCategories.other.bytes,
      unclassifiedFiles: totalCategories.other.files
    },
    categories: STORAGE_CATEGORIES.map(key => ({
      key,
      label: STORAGE_CATEGORY_LABELS[key],
      bytes: totalCategories[key].bytes,
      files: totalCategories[key].files
    })),
    projects: projectSummaries,
    referenceSummary: {
      counts: referenceCounts,
      exactDuplicateGroupCount: refResult.duplicateGroups.length,
      weakDuplicateGroupCount: refResult.weakDuplicateCandidates.length
    },
    references: refResult.references,
    duplicateGroups: refResult.duplicateGroups,
    weakDuplicateCandidates: refResult.weakDuplicateCandidates,
    sidecarReferences: sidecarResult.sidecarReferences,
    sidecarCoverage: sidecarResult.sidecarCoverage
  };
}
