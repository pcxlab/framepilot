import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { scanWorkspaceStorage } from './storage.mjs';
import { isPathWithinRoot, normalizeCanonicalPath } from './media-storage.mjs';

export const DUPLICATE_REPORT_SCHEMA_VERSION = '1.0.0';
export const DUPLICATE_HASH_ALGORITHM = 'sha256';
export const DEFAULT_HASH_HIGH_WATER_MARK = 1024 * 1024; // 1 MiB bounded streaming buffer

const WORKSPACE_WIDE_OP_TYPES = new Set([
  'delete_project'
]);

const CLOUD_OR_URI_SCHEMES = new Set([
  'http', 'https', 'ftp', 'ftps', 'sftp', 'file',
  's3', 'gs', 'gcs', 'az', 'wasb', 'abfss',
  'dropbox', 'gdrive', 'onedrive', 'icloud', 'box', 'mega', 'smb', 'nfs', 'dav', 'davs'
]);

export const SKIP_REASON_LABELS = Object.freeze({
  missing: 'Missing file',
  unresolved: 'Unresolved path',
  unc_network: 'UNC / network path',
  cloud_unsupported: 'Cloud / unsupported URI path',
  path_escape: 'Path escapes allowed workspace boundary',
  symlink_or_reparse: 'Symlink / junction / reparse point',
  not_regular_file: 'Not a regular file',
  active_operation: 'Active operation in progress',
  operation_state_unavailable: 'Operation registry unavailable',
  unstable_during_hash: 'File changed during hashing',
  permission_denied: 'Permission denied',
  ambiguous_ownership: 'Ambiguous ownership / metadata',
  read_error: 'File read error',
  stat_error: 'Metadata inspection error'
});

const DEFAULT_DUPLICATE_LIMITATIONS = Object.freeze([
  'Read-only detection and reporting only: no files or project records are deleted, moved, merged, or modified.',
  'No persistent hash cache is used; eligible files are streamed on demand with a bounded 1 MiB buffer and deduplicated within each scan.',
  'Multi-gigabyte media libraries may take significant I/O time during a manual scan.',
  'Verified reclaimable bytes represent mathematical extra copies only; ownership, EDL/sync/sidecar dependencies, and cross-project references still require separate review.',
  'Node.js lstat/realpath cannot inspect Win32 cloud-placeholder attributes (e.g. OneDrive Files On-Demand recall flags) without invoking OS-specific APIs; explicit URI/cloud metadata schemes are skipped.',
  'Hardlinked paths sharing identical non-zero device+inode metadata are treated as one physical file rather than separate duplicate copies.'
]);

function getPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function toSlashes(value) {
  return String(value || '').replace(/\\/g, '/');
}

function toIdentityKey(normalizedPath, platform) {
  if (!normalizedPath) return null;
  return platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
}

function formatErrorCode(err) {
  if (!err || typeof err !== 'object') return 'UNKNOWN_ERROR';
  return typeof err.code === 'string' && err.code ? err.code : 'UNKNOWN_ERROR';
}

function isUncNetworkPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  return /^\\\\[^\\]+\\[^\\]+/.test(trimmed) || /^\/\/[^/]+\/[^/]+/.test(trimmed);
}

function isCloudOrUnsupportedUri(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  // Exclude Windows drive letter paths like `C:\foo` or `C:/foo`
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false;
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]{1,}):/);
  if (!schemeMatch) return false;
  const scheme = schemeMatch[1].toLowerCase();
  if (CLOUD_OR_URI_SCHEMES.has(scheme)) return true;
  // Treat any `scheme://` as an unsupported URI path
  return trimmed.slice(scheme.length).startsWith('://');
}

function hasExplicitCloudMetadata(storageMetadata) {
  if (!storageMetadata || typeof storageMetadata !== 'object') return false;
  const kind = String(storageMetadata.kind || '').toLowerCase();
  if (kind.includes('cloud') || kind.includes('remote') || kind.includes('network')) return true;
  const prov = String(storageMetadata.provenance || '').toLowerCase();
  if (prov.includes('cloud') || prov.includes('remote')) return true;
  return false;
}

function formatSafeDisplayPath({ canonicalPath, workspaceRoot, inWorkspace, platform, fallbackName = null }) {
  const pathApi = getPathApi(platform);
  if (inWorkspace && canonicalPath && workspaceRoot) {
    const rel = pathApi.relative(pathApi.resolve(workspaceRoot), pathApi.resolve(canonicalPath));
    if (rel && !rel.startsWith('..') && !pathApi.isAbsolute(rel)) {
      return `workspace/${toSlashes(rel)}`;
    }
  }
  if (canonicalPath) {
    const base = pathApi.basename(canonicalPath);
    return base ? `[external]/${base}` : '[external]';
  }
  if (fallbackName) {
    return `[unresolved]/${path.basename(String(fallbackName))}`;
  }
  return '[unresolved]';
}

function buildSafeSkipId(prefix, index, rawKey) {
  const suffix = createHash('sha256').update(String(rawKey || `${prefix}-${index}`)).digest('hex').slice(0, 12);
  return `${prefix}-${suffix}`;
}

function getFileIdentityFromStat(st) {
  if (!st || typeof st !== 'object') return null;
  const ino = typeof st.ino === 'bigint' ? st.ino : Number(st.ino);
  const dev = typeof st.dev === 'bigint' ? st.dev : Number(st.dev);
  if (!ino || ino === 0 || Number.isNaN(Number(ino))) return null;
  return `${String(dev ?? 0)}:${String(ino)}`;
}

function isSameStatSnapshot(before, after) {
  if (!before || !after) return false;
  if (Number(before.size) !== Number(after.size)) return false;
  if (Number(before.mtimeMs) !== Number(after.mtimeMs)) return false;
  if (Number(before.ctimeMs) !== Number(after.ctimeMs)) return false;
  const beforeId = getFileIdentityFromStat(before);
  const afterId = getFileIdentityFromStat(after);
  if (beforeId && afterId && beforeId !== afterId) return false;
  return true;
}

function getBlockingOperationReason(operationRegistry, { projectIds, mediaIds, ownerProjectId }) {
  if (!operationRegistry || typeof operationRegistry.listActive !== 'function') {
    return { blocked: true, reason: 'operation_state_unavailable', detail: 'Active operation registry is unavailable; skipping file conservatively.' };
  }

  let activeOps;
  try {
    activeOps = operationRegistry.listActive();
  } catch {
    return { blocked: true, reason: 'operation_state_unavailable', detail: 'Unable to query active operations; skipping file conservatively.' };
  }

  if (!Array.isArray(activeOps)) {
    return { blocked: true, reason: 'operation_state_unavailable', detail: 'Active operation list returned an unexpected shape; skipping file conservatively.' };
  }

  const relevantProjects = new Set(projectIds.filter(Boolean));
  if (ownerProjectId) relevantProjects.add(ownerProjectId);
  const relevantMedia = new Set(mediaIds.filter(Boolean));

  for (const op of activeOps) {
    if (!op || typeof op !== 'object') continue;
    const opType = typeof op.type === 'string' ? op.type : 'unknown';
    const opMediaIds = Array.isArray(op.mediaIds) ? op.mediaIds.filter(Boolean) : [];
    const opProjectId = typeof op.projectId === 'string' ? op.projectId : null;

    if (WORKSPACE_WIDE_OP_TYPES.has(opType)) {
      return {
        blocked: true,
        reason: 'active_operation',
        detail: `Workspace-wide operation "${opType}" is currently active.`
      };
    }

    // Explicit media-level lock anywhere across projects
    if (opMediaIds.length > 0 && opMediaIds.some(mid => relevantMedia.has(mid))) {
      return {
        blocked: true,
        reason: 'active_operation',
        detail: `Active operation "${opType}" is currently using this media.`
      };
    }

    // Upload/import or project-scoped op without narrowed mediaIds conservatively blocks files belonging to/referenced by that project
    if (opProjectId && relevantProjects.has(opProjectId) && opMediaIds.length === 0) {
      return {
        blocked: true,
        reason: 'active_operation',
        detail: `Active project operation "${opType}" is currently running on a referencing or owning project.`
      };
    }
  }

  return { blocked: false, reason: null, detail: null };
}

/**
 * Walks workspace path segments via `lstat` to confirm no symlink/junction/reparse point exists along the path.
 */
async function verifyNoWorkspaceLinkEscape(workspaceRoot, targetPath, { platform, lstatFn, realpathFn }) {
  const pathApi = getPathApi(platform);
  const wsResolved = pathApi.resolve(workspaceRoot);
  const targetResolved = pathApi.resolve(targetPath);

  if (!isPathWithinRoot(wsResolved, targetResolved, { platform, allowRoot: false })) {
    return { ok: false, reason: 'path_escape', detail: 'Resolved path escapes workspace root.' };
  }

  const wsStat = await lstatFn(wsResolved);
  if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
    return { ok: false, reason: 'symlink_or_reparse', detail: 'Workspace root is a symlink/reparse point or not a directory.' };
  }

  const rel = pathApi.relative(wsResolved, targetResolved);
  const segments = rel.split(/[\\/]/).filter(Boolean);
  let cursor = wsResolved;
  for (let i = 0; i < segments.length; i++) {
    cursor = pathApi.join(cursor, segments[i]);
    const st = await lstatFn(cursor);
    if (st.isSymbolicLink()) {
      return { ok: false, reason: 'symlink_or_reparse', detail: 'Path traverses or targets a symlink/junction/reparse point.' };
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return { ok: false, reason: 'not_regular_file', detail: 'An intermediate path segment is not a directory.' };
    }
  }

  const [wsReal, targetReal] = await Promise.all([realpathFn(wsResolved), realpathFn(targetResolved)]);
  if (!isPathWithinRoot(wsReal, targetReal, { platform, allowRoot: false })) {
    return { ok: false, reason: 'path_escape', detail: 'Real path resolves outside the workspace root.' };
  }

  const cmpResolved = platform === 'win32' ? targetResolved.toLowerCase() : targetResolved;
  const cmpReal = platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  if (cmpResolved !== cmpReal) {
    return { ok: false, reason: 'symlink_or_reparse', detail: 'Real path differs from resolved path (link or reparse point).' };
  }

  return { ok: true, targetStat: await lstatFn(targetResolved) };
}

/**
 * Verifies an external local regular file without following symlinks/junctions.
 */
async function verifyExternalRegularFile(targetPath, { platform, lstatFn, realpathFn }) {
  const pathApi = getPathApi(platform);
  const resolved = pathApi.resolve(targetPath);
  const st = await lstatFn(resolved);
  if (st.isSymbolicLink()) {
    return { ok: false, reason: 'symlink_or_reparse', detail: 'External media path is a symlink or reparse point.' };
  }
  if (!st.isFile()) {
    return { ok: false, reason: 'not_regular_file', detail: 'External media path is not a regular file.' };
  }
  const real = await realpathFn(resolved);
  const cmpResolved = platform === 'win32' ? resolved.toLowerCase() : resolved;
  const cmpReal = platform === 'win32' ? real.toLowerCase() : real;
  if (cmpResolved !== cmpReal) {
    return { ok: false, reason: 'symlink_or_reparse', detail: 'External media real path differs from resolved path (link or reparse point).' };
  }
  return { ok: true, targetStat: st };
}

/**
 * Streams a file through SHA-256 using a bounded buffer so multi-GB files never load into memory.
 */
export async function streamFileSha256(filePath, {
  createReadStreamFn = (p, opts) => createReadStream(p, opts),
  highWaterMark = DEFAULT_HASH_HIGH_WATER_MARK,
  onChunk = null
} = {}) {
  const hash = createHash(DUPLICATE_HASH_ALGORITHM);
  let bytesRead = 0;
  let stream;
  try {
    stream = createReadStreamFn(filePath, { highWaterMark });
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesRead += buf.length;
      hash.update(buf);
      if (typeof onChunk === 'function') {
        await onChunk(buf, bytesRead);
      }
    }
  } finally {
    if (stream && typeof stream.destroy === 'function' && !stream.destroyed) {
      stream.destroy();
    }
  }
  return {
    algorithm: DUPLICATE_HASH_ALGORITHM,
    hash: hash.digest('hex'),
    bytesRead
  };
}

function summarizeReference(ref, { workspaceRoot, platform }) {
  const sm = ref.storageMetadata ?? null;
  return {
    projectId: ref.projectId,
    projectName: ref.projectName,
    mediaId: ref.mediaId,
    mediaName: ref.mediaName,
    ownership: sm?.ownership ?? 'unknown',
    kind: sm?.kind ?? 'legacy_unknown',
    provenance: sm?.provenance ?? 'unknown',
    metadataStatus: sm?.status ?? 'legacy_unknown',
    ownerProjectId: sm?.ownerProjectId ?? ref.ownerProjectId ?? null,
    edlReferenced: Boolean(ref.edlReferenced),
    syncReferenced: Boolean(ref.syncReferenced),
    sidecarActiveCount: ref.sidecarActiveCount ?? 0,
    sidecarPendingCount: ref.sidecarPendingCount ?? 0,
    sidecarHistoricalCount: ref.sidecarHistoricalCount ?? 0,
    displayPath: formatSafeDisplayPath({
      canonicalPath: ref.canonicalPath,
      workspaceRoot,
      inWorkspace: ref.inWorkspace,
      platform,
      fallbackName: ref.mediaName || ref.storedPath
    })
  };
}

function classifyStatError(err) {
  const code = formatErrorCode(err);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return { reason: 'missing', detail: 'File does not exist at the recorded path.' };
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return { reason: 'permission_denied', detail: `Insufficient permission to inspect file (${code}).` };
  }
  if (code === 'ELOOP') {
    return { reason: 'symlink_or_reparse', detail: 'Too many symbolic links encountered.' };
  }
  return { reason: 'stat_error', detail: `Unable to inspect file metadata (${code}).` };
}

function classifyReadError(err) {
  const code = formatErrorCode(err);
  if (code === 'ENOENT') {
    return { reason: 'missing', detail: 'File disappeared before or during hashing.' };
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') {
    return { reason: 'permission_denied', detail: `Unable to read file (${code}).` };
  }
  return { reason: 'read_error', detail: `Streaming hash failed (${code}).` };
}

function isOwnershipAmbiguous(refs) {
  return refs.some(ref => {
    const sm = ref.storageMetadata;
    if (!sm) return true;
    return sm.ownership === 'unknown' || sm.kind === 'legacy_unknown' || sm.status === 'invalid_fallback';
  });
}

function isManagedPathEscapingOwner(ref, workspaceRoot, platform) {
  const sm = ref.storageMetadata;
  if (!sm || sm.ownership !== 'managed' || sm.kind !== 'project_managed_local') return false;
  if (!ref.canonicalPath) return true;
  if (!isPathWithinRoot(workspaceRoot, ref.canonicalPath, { platform, allowRoot: false })) return true;
  if (sm.ownerProjectId) {
    const pathApi = getPathApi(platform);
    const ownerDir = pathApi.join(pathApi.resolve(workspaceRoot), sm.ownerProjectId);
    if (!isPathWithinRoot(ownerDir, ref.canonicalPath, { platform, allowRoot: false })) return true;
  }
  return false;
}

/**
 * Performs a strictly read-only, streaming SHA-256 duplicate-media detection scan across all projects
 * in the configured FramePilot workspace. Never mutates files, snapshots, or media records.
 */
export async function detectDuplicateMedia({
  workspaceRoot,
  activeProjectId = null,
  operationRegistry = null,
  platform = process.platform,
  highWaterMark = DEFAULT_HASH_HIGH_WATER_MARK,
  fsOps = null,
  onHashChunk = null
} = {}) {
  const startedAtMs = Date.now();
  const scannedAt = new Date(startedAtMs).toISOString();

  if (!workspaceRoot || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw new Error('detectDuplicateMedia requires a configured workspaceRoot.');
  }

  const lstatFn = fsOps?.lstat ?? (p => fs.lstat(p));
  const realpathFn = fsOps?.realpath ?? (p => fs.realpath(p));
  const createReadStreamFn = fsOps?.createReadStream ?? ((p, opts) => createReadStream(p, opts));
  const pathApi = getPathApi(platform);

  // Stage 1: Reuse existing read-only storage & reference scanner
  const storageReport = await scanWorkspaceStorage({
    workspaceRoot,
    activeProjectId,
    platform,
    fsOps: fsOps?.storageFsOps ?? null
  });

  const warnings = storageReport.scan.warnings.map(w => ({ ...w }));
  let partial = Boolean(storageReport.scan.partial);

  const skipped = [];
  const skipSeenKeys = new Set();
  const addSkipped = ({ rawKey, prefix = 'skip', fileName = null, displayPath = null, reason, detail, refs = [] }) => {
    const safeReason = SKIP_REASON_LABELS[reason] ? reason : 'stat_error';
    const dedupKey = `${safeReason}|${rawKey}`;
    if (skipSeenKeys.has(dedupKey)) return;
    skipSeenKeys.add(dedupKey);
    const projectIds = [...new Set(refs.map(r => r.projectId).filter(Boolean))];
    const mediaIds = [...new Set(refs.map(r => r.mediaId).filter(Boolean))];
    const ownershipValues = [...new Set(refs.map(r => r.storageMetadata?.ownership ?? 'unknown'))];
    const kindValues = [...new Set(refs.map(r => r.storageMetadata?.kind ?? 'legacy_unknown'))];
    skipped.push({
      id: buildSafeSkipId(prefix, skipped.length, dedupKey),
      fileName: fileName ?? refs[0]?.mediaName ?? null,
      displayPath: displayPath ?? '[unresolved]',
      reason: safeReason,
      reasonLabel: SKIP_REASON_LABELS[safeReason],
      detail,
      projectIds,
      projectNames: [...new Set(refs.map(r => r.projectName).filter(Boolean))],
      mediaIds,
      ownership: ownershipValues.length === 1 ? ownershipValues[0] : 'mixed',
      kind: kindValues.length === 1 ? kindValues[0] : 'mixed'
    });
    partial = true;
  };

  // Stage 2: Group all references by canonical path identity (same path = one physical file candidate)
  const pathGroups = new Map();
  let unresolvedIndex = 0;

  for (const ref of storageReport.references) {
    const rawPath = typeof ref.storedPath === 'string' ? ref.storedPath.trim() : '';
    const displayFallback = formatSafeDisplayPath({
      canonicalPath: ref.canonicalPath,
      workspaceRoot,
      inWorkspace: ref.inWorkspace,
      platform,
      fallbackName: ref.mediaName || rawPath
    });

    if (!rawPath) {
      addSkipped({
        rawKey: `empty:${ref.projectId}:${ref.mediaId ?? unresolvedIndex++}`,
        fileName: ref.mediaName,
        displayPath: '[unresolved]',
        reason: 'unresolved',
        detail: 'Media record has no stored path.',
        refs: [ref]
      });
      continue;
    }

    if (isUncNetworkPath(rawPath)) {
      addSkipped({
        rawKey: `unc:${ref.projectId}:${ref.mediaId ?? rawPath}`,
        fileName: ref.mediaName,
        displayPath: '[network-path]',
        reason: 'unc_network',
        detail: 'UNC/network paths are not hashed.',
        refs: [ref]
      });
      continue;
    }

    if (isCloudOrUnsupportedUri(rawPath) || hasExplicitCloudMetadata(ref.storageMetadata)) {
      addSkipped({
        rawKey: `cloud:${ref.projectId}:${ref.mediaId ?? rawPath}`,
        fileName: ref.mediaName,
        displayPath: '[cloud-or-uri]',
        reason: 'cloud_unsupported',
        detail: 'Cloud or unsupported URI paths are not hashed.',
        refs: [ref]
      });
      continue;
    }

    const norm = normalizeCanonicalPath(rawPath, { workspaceRoot, platform });
    if (!norm.ok || !norm.canonicalPath || !norm.identityKey) {
      addSkipped({
        rawKey: `unresolved:${ref.projectId}:${ref.mediaId ?? rawPath}`,
        fileName: ref.mediaName,
        displayPath: displayFallback,
        reason: 'unresolved',
        detail: norm.reason || 'Media path cannot be resolved safely.',
        refs: [ref]
      });
      continue;
    }

    if (isManagedPathEscapingOwner(ref, workspaceRoot, platform)) {
      addSkipped({
        rawKey: `escape:${ref.projectId}:${ref.mediaId ?? norm.identityKey}`,
        fileName: ref.mediaName,
        displayPath: displayFallback,
        reason: 'path_escape',
        detail: 'Managed media record resolves outside its expected workspace boundary.',
        refs: [ref]
      });
      continue;
    }

    if (!pathGroups.has(norm.identityKey)) {
      pathGroups.set(norm.identityKey, {
        identityKey: norm.identityKey,
        canonicalPath: norm.canonicalPath,
        inWorkspace: norm.inWorkspace,
        displayPath: formatSafeDisplayPath({
          canonicalPath: norm.canonicalPath,
          workspaceRoot,
          inWorkspace: norm.inWorkspace,
          platform,
          fallbackName: ref.mediaName
        }),
        refs: []
      });
    }
    pathGroups.get(norm.identityKey).refs.push(ref);
  }

  // Stage 3: Verify each unique physical file, deduplicate by dev:ino if hardlinked, and stream SHA-256 once per file
  const hashedByPhysicalKey = new Map();
  const pathToPhysicalKey = new Map();
  const hashByIdentityKey = new Map();
  const statusByIdentityKey = new Map();
  const uniquePhysicalFilesConsidered = new Set();
  const physicalFileStats = {
    hashesComputed: 0,
    bytesHashed: 0
  };

  for (const group of pathGroups.values()) {
    const refs = group.refs;
    const projectIds = [...new Set(refs.map(r => r.projectId).filter(Boolean))];
    const mediaIds = [...new Set(refs.map(r => r.mediaId).filter(Boolean))];
    const ownerProjectId = refs.find(r => r.storageMetadata?.ownerProjectId)?.storageMetadata?.ownerProjectId
      ?? refs.find(r => r.ownerProjectId)?.ownerProjectId
      ?? null;

    // Track shared-reference eligibility even if hashing is later skipped
    const sharedAcrossProjects = projectIds.length > 1;
    if (isOwnershipAmbiguous(refs)) {
      uniquePhysicalFilesConsidered.add(group.identityKey);
      statusByIdentityKey.set(group.identityKey, 'skipped:ambiguous_ownership');
      addSkipped({
        rawKey: group.identityKey,
        fileName: refs[0]?.mediaName,
        displayPath: group.displayPath,
        reason: 'ambiguous_ownership',
        detail: 'Ownership metadata is unknown, legacy-ambiguous, or invalid; file was not hashed.',
        refs
      });
      continue;
    }

    // Active operation check (conservative fail-closed)
    const opCheck = getBlockingOperationReason(operationRegistry, {
      projectIds,
      mediaIds,
      ownerProjectId
    });
    if (opCheck.blocked) {
      uniquePhysicalFilesConsidered.add(group.identityKey);
      statusByIdentityKey.set(group.identityKey, `skipped:${opCheck.reason}`);
      addSkipped({
        rawKey: group.identityKey,
        fileName: refs[0]?.mediaName,
        displayPath: group.displayPath,
        reason: opCheck.reason,
        detail: opCheck.detail,
        refs
      });
      continue;
    }

    // Safe local regular file & link/reparse check
    let beforeStat;
    try {
      const check = group.inWorkspace
        ? await verifyNoWorkspaceLinkEscape(workspaceRoot, group.canonicalPath, { platform, lstatFn, realpathFn })
        : await verifyExternalRegularFile(group.canonicalPath, { platform, lstatFn, realpathFn });
      if (!check.ok) {
        uniquePhysicalFilesConsidered.add(group.identityKey);
        statusByIdentityKey.set(group.identityKey, `skipped:${check.reason}`);
        addSkipped({
          rawKey: group.identityKey,
          fileName: refs[0]?.mediaName,
          displayPath: group.displayPath,
          reason: check.reason,
          detail: check.detail,
          refs
        });
        continue;
      }
      beforeStat = check.targetStat;
    } catch (err) {
      const info = classifyStatError(err);
      uniquePhysicalFilesConsidered.add(group.identityKey);
      statusByIdentityKey.set(group.identityKey, `skipped:${info.reason}`);
      addSkipped({
        rawKey: group.identityKey,
        fileName: refs[0]?.mediaName,
        displayPath: group.displayPath,
        reason: info.reason,
        detail: info.detail,
        refs
      });
      continue;
    }

    // Deduplicate physical identity by non-zero dev:ino when available (handles NTFS/POSIX hardlinks safely)
    const inodeKey = getFileIdentityFromStat(beforeStat);
    const physicalKey = inodeKey ? `ino:${inodeKey}` : `path:${group.identityKey}`;
    uniquePhysicalFilesConsidered.add(physicalKey);
    pathToPhysicalKey.set(group.identityKey, physicalKey);

    if (hashedByPhysicalKey.has(physicalKey)) {
      const existing = hashedByPhysicalKey.get(physicalKey);
      for (const r of refs) {
        existing.references.push(summarizeReference(r, { workspaceRoot, platform }));
      }
      if (!existing.aliasIdentityKeys.includes(group.identityKey)) {
        existing.aliasIdentityKeys.push(group.identityKey);
      }
      if (!existing.aliasDisplayPaths.includes(group.displayPath)) {
        existing.aliasDisplayPaths.push(group.displayPath);
      }
      if (group.inWorkspace) existing.inWorkspace = true;
      hashByIdentityKey.set(group.identityKey, existing.hash);
      statusByIdentityKey.set(group.identityKey, 'hashed');
      continue;
    }

    // Stream SHA-256 hash using bounded memory
    let digest;
    try {
      digest = await streamFileSha256(group.canonicalPath, {
        createReadStreamFn,
        highWaterMark,
        onChunk: onHashChunk
      });
    } catch (err) {
      const info = classifyReadError(err);
      statusByIdentityKey.set(group.identityKey, `skipped:${info.reason}`);
      addSkipped({
        rawKey: group.identityKey,
        fileName: refs[0]?.mediaName,
        displayPath: group.displayPath,
        reason: info.reason,
        detail: info.detail,
        refs
      });
      continue;
    }

    // Re-check operation registry mid/post hash
    const postOpCheck = getBlockingOperationReason(operationRegistry, {
      projectIds,
      mediaIds,
      ownerProjectId
    });
    if (postOpCheck.blocked) {
      statusByIdentityKey.set(group.identityKey, `skipped:${postOpCheck.reason}`);
      addSkipped({
        rawKey: group.identityKey,
        fileName: refs[0]?.mediaName,
        displayPath: group.displayPath,
        reason: postOpCheck.reason,
        detail: 'Operation became active while hashing; hash result was discarded.',
        refs
      });
      continue;
    }

    // Post-hash stability verification (re-stat + re-verify link safety)
    let afterStat;
    try {
      const postCheck = group.inWorkspace
        ? await verifyNoWorkspaceLinkEscape(workspaceRoot, group.canonicalPath, { platform, lstatFn, realpathFn })
        : await verifyExternalRegularFile(group.canonicalPath, { platform, lstatFn, realpathFn });
      if (!postCheck.ok) {
        statusByIdentityKey.set(group.identityKey, 'skipped:unstable_during_hash');
        addSkipped({
          rawKey: group.identityKey,
          fileName: refs[0]?.mediaName,
          displayPath: group.displayPath,
          reason: 'unstable_during_hash',
          detail: 'File path changed or became a link during hashing; hash result was discarded.',
          refs
        });
        continue;
      }
      afterStat = postCheck.targetStat;
    } catch {
      statusByIdentityKey.set(group.identityKey, 'skipped:unstable_during_hash');
      addSkipped({
        rawKey: group.identityKey,
        fileName: refs[0]?.mediaName,
        displayPath: group.displayPath,
        reason: 'unstable_during_hash',
        detail: 'File disappeared or became inaccessible after hashing; hash result was discarded.',
        refs
      });
      continue;
    }

    if (!isSameStatSnapshot(beforeStat, afterStat) || digest.bytesRead !== Number(beforeStat.size)) {
      statusByIdentityKey.set(group.identityKey, 'skipped:unstable_during_hash');
      addSkipped({
        rawKey: group.identityKey,
        fileName: refs[0]?.mediaName,
        displayPath: group.displayPath,
        reason: 'unstable_during_hash',
        detail: 'File size, modification time, or identity changed during hashing; hash result was discarded.',
        refs
      });
      continue;
    }

    physicalFileStats.hashesComputed += 1;
    physicalFileStats.bytesHashed += digest.bytesRead;

    const record = {
      physicalKey,
      identityKey: group.identityKey,
      displayPath: group.displayPath,
      aliasDisplayPaths: [group.displayPath],
      aliasIdentityKeys: [group.identityKey],
      inWorkspace: group.inWorkspace,
      fileName: refs[0]?.mediaName ?? pathApi.basename(group.canonicalPath),
      sizeBytes: Number(beforeStat.size),
      mtimeIso: beforeStat.mtime instanceof Date && !Number.isNaN(beforeStat.mtime.getTime())
        ? beforeStat.mtime.toISOString()
        : null,
      algorithm: DUPLICATE_HASH_ALGORITHM,
      hash: digest.hash,
      sharedAcrossProjects,
      references: refs.map(r => summarizeReference(r, { workspaceRoot, platform }))
    };

    hashedByPhysicalKey.set(physicalKey, record);
    hashByIdentityKey.set(group.identityKey, digest.hash);
    statusByIdentityKey.set(group.identityKey, 'hashed');
  }

  // Stage 4: Build verified exact duplicate groups (matching size AND full SHA-256 across distinct physical files)
  const byExactKey = new Map();
  for (const fileRec of hashedByPhysicalKey.values()) {
    const exactKey = `${fileRec.sizeBytes}:${fileRec.hash}`;
    if (!byExactKey.has(exactKey)) byExactKey.set(exactKey, []);
    byExactKey.get(exactKey).push(fileRec);
  }

  const exactDuplicateGroups = [];
  let filesInExactDuplicateGroups = 0;
  let totalRedundantCopies = 0;
  let totalEstimatedReclaimableBytes = 0;
  let totalWorkspaceReclaimableBytes = 0;
  let totalExternalReclaimableBytes = 0;
  let totalCrossBoundaryCopies = 0;

  for (const [exactKey, files] of byExactKey.entries()) {
    if (files.length < 2) continue;

    const fileSize = files[0].sizeBytes;
    const physicalFileCount = files.length;
    const redundantCopies = physicalFileCount - 1;
    const estimatedReclaimableBytes = redundantCopies * fileSize;

    const workspaceFiles = files.filter(f => f.inWorkspace);
    const externalFiles = files.filter(f => !f.inWorkspace);
    const workspaceRedundantCopies = Math.max(0, workspaceFiles.length - 1);
    const externalRedundantCopies = Math.max(0, externalFiles.length - 1);
    const crossBoundaryCopies = Math.max(0, redundantCopies - workspaceRedundantCopies - externalRedundantCopies);

    const workspaceReclaimableBytes = workspaceRedundantCopies * fileSize;
    const externalReclaimableBytes = externalRedundantCopies * fileSize;

    filesInExactDuplicateGroups += physicalFileCount;
    totalRedundantCopies += redundantCopies;
    totalEstimatedReclaimableBytes += estimatedReclaimableBytes;
    totalWorkspaceReclaimableBytes += workspaceReclaimableBytes;
    totalExternalReclaimableBytes += externalReclaimableBytes;
    totalCrossBoundaryCopies += crossBoundaryCopies;

    const allRefs = files.flatMap(f => f.references);
    const distinctProjects = [...new Set(allRefs.map(r => r.projectId))];

    exactDuplicateGroups.push({
      groupKey: `${DUPLICATE_HASH_ALGORITHM}:${exactKey}`,
      algorithm: DUPLICATE_HASH_ALGORITHM,
      hash: files[0].hash,
      sizeBytes: fileSize,
      physicalFileCount,
      workspacePhysicalFileCount: workspaceFiles.length,
      externalPhysicalFileCount: externalFiles.length,
      redundantCopies,
      workspaceRedundantCopies,
      externalRedundantCopies,
      crossBoundaryCopies,
      estimatedReclaimableBytes,
      workspaceReclaimableBytes,
      externalReclaimableBytes,
      reclaimNote:
        crossBoundaryCopies > 0
          ? 'Includes both workspace-managed and external copies; cross-boundary consolidation requires explicit ownership and reference review.'
          : externalFiles.length > 0 && workspaceFiles.length === 0
            ? 'All copies are external references outside the workspace root.'
            : 'Mathematical extra copies only; active EDL, sync, sidecar, and cross-project references still require review before any cleanup.',
      projectIds: distinctProjects,
      files: files.map(f => ({
        displayPath: f.displayPath,
        fileName: f.fileName,
        inWorkspace: f.inWorkspace,
        sizeBytes: f.sizeBytes,
        mtimeIso: f.mtimeIso,
        aliasCount: f.aliasDisplayPaths.length,
        references: f.references
      }))
    });
  }

  exactDuplicateGroups.sort((a, b) => {
    if (b.estimatedReclaimableBytes !== a.estimatedReclaimableBytes) {
      return b.estimatedReclaimableBytes - a.estimatedReclaimableBytes;
    }
    return b.physicalFileCount - a.physicalFileCount;
  });

  // Stage 5: Build weak candidate groups (filename + size only; never promote exact matches as unverified)
  const weakCandidateGroups = [];
  for (const wg of storageReport.weakDuplicateCandidates) {
    const distinctIdentityKeys = [];
    const seenIds = new Set();
    for (const entry of wg.entries) {
      const idKey = toIdentityKey(entry.canonicalPath, platform);
      if (idKey && !seenIds.has(idKey)) {
        seenIds.add(idKey);
        distinctIdentityKeys.push(idKey);
      }
    }

    const hashes = new Set();
    let hashedCount = 0;
    let skippedCount = 0;
    const distinctPhysicalInGroup = new Set();

    for (const idKey of distinctIdentityKeys) {
      const pKey = pathToPhysicalKey.get(idKey) ?? `path:${idKey}`;
      distinctPhysicalInGroup.add(pKey);
      if (hashByIdentityKey.has(idKey)) {
        hashedCount++;
        hashes.add(hashByIdentityKey.get(idKey));
      } else {
        skippedCount++;
      }
    }

    // If all distinct physical files resolved to the exact same verified hash, they are already in exactDuplicateGroups
    if (skippedCount === 0 && hashes.size === 1 && distinctPhysicalInGroup.size > 1) {
      continue;
    }
    // If all entries actually point to the same single inode (hardlink), they are shared references, not weak duplicates
    if (distinctPhysicalInGroup.size < 2 && skippedCount === 0) {
      continue;
    }

    let contentStatus = 'not_attempted';
    if (hashes.size > 1) {
      contentStatus = 'hashes_differ';
    } else if (hashedCount > 0 && skippedCount > 0) {
      contentStatus = 'partial';
    } else if (hashedCount === 0 && skippedCount > 0) {
      contentStatus = 'unavailable_or_skipped';
    }

    weakCandidateGroups.push({
      groupKey: wg.groupKey,
      label: 'Possible match — not content verified',
      matchBasis: 'filename_and_size_only',
      provenIdentical: false,
      contentStatus,
      estimatedReclaimableBytes: 0,
      fileName: wg.fileName,
      sizeBytes: wg.sizeBytes,
      distinctPathCount: distinctIdentityKeys.length,
      hashedCount,
      skippedCount,
      entries: wg.entries.map(e => {
        const idKey = toIdentityKey(e.canonicalPath, platform);
        const matchGroup = idKey ? pathGroups.get(idKey) : null;
        return {
          projectId: e.projectId,
          projectName: e.projectName,
          mediaId: e.mediaId,
          mediaName: e.mediaName,
          displayPath: matchGroup?.displayPath ?? formatSafeDisplayPath({
            canonicalPath: e.canonicalPath,
            workspaceRoot,
            inWorkspace: Boolean(e.workspaceRelativePath),
            platform,
            fallbackName: e.mediaName
          }),
          verificationStatus: idKey ? (statusByIdentityKey.get(idKey) ?? 'not_attempted') : 'unresolved'
        };
      })
    });
  }

  // Stage 6: Build shared physical file groups (ONE physical file referenced by >= 2 distinct projects)
  const sharedReferenceGroups = [];
  const handledSharedKeys = new Set();

  for (const fileRec of hashedByPhysicalKey.values()) {
    const distinctProjects = [...new Set(fileRec.references.map(r => r.projectId))];
    if (distinctProjects.length < 2) continue;
    for (const ak of fileRec.aliasIdentityKeys) handledSharedKeys.add(ak);
    sharedReferenceGroups.push({
      groupKey: `shared:${fileRec.physicalKey}`,
      displayPath: fileRec.displayPath,
      fileName: fileRec.fileName,
      inWorkspace: fileRec.inWorkspace,
      sizeBytes: fileRec.sizeBytes,
      contentVerified: true,
      algorithm: DUPLICATE_HASH_ALGORITHM,
      hash: fileRec.hash,
      isDuplicateCopy: false,
      estimatedReclaimableBytes: 0,
      note: 'Shared reference to one physical file — not duplicate physical storage.',
      projectCount: distinctProjects.length,
      projectIds: distinctProjects,
      referenceCount: fileRec.references.length,
      references: fileRec.references
    });
  }

  // Also include multi-project shared files whose hashing was skipped (e.g., active op / missing)
  for (const group of pathGroups.values()) {
    if (handledSharedKeys.has(group.identityKey)) continue;
    const distinctProjects = [...new Set(group.refs.map(r => r.projectId))];
    if (distinctProjects.length < 2) continue;
    sharedReferenceGroups.push({
      groupKey: `shared:path:${group.identityKey}`,
      displayPath: group.displayPath,
      fileName: group.refs[0]?.mediaName ?? null,
      inWorkspace: group.inWorkspace,
      sizeBytes: group.refs.find(r => typeof r.sizeBytes === 'number')?.sizeBytes ?? null,
      contentVerified: false,
      algorithm: null,
      hash: null,
      isDuplicateCopy: false,
      estimatedReclaimableBytes: 0,
      note: 'Shared reference to one physical path — not duplicate physical storage.',
      projectCount: distinctProjects.length,
      projectIds: distinctProjects,
      referenceCount: group.refs.length,
      references: group.refs.map(r => summarizeReference(r, { workspaceRoot, platform }))
    });
  }

  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const status = partial ? 'partial' : 'complete';

  return {
    schemaVersion: DUPLICATE_REPORT_SCHEMA_VERSION,
    readOnly: true,
    hashAlgorithm: DUPLICATE_HASH_ALGORITHM,
    scan: {
      scannedAt,
      durationMs,
      status,
      complete: !partial,
      partial,
      hashingPerformed: physicalFileStats.hashesComputed > 0,
      hashesComputed: physicalFileStats.hashesComputed,
      bytesHashed: physicalFileStats.bytesHashed,
      streamBufferBytes: highWaterMark,
      cacheUsed: false,
      warningCount: warnings.length,
      warnings,
      limitations: [...DEFAULT_DUPLICATE_LIMITATIONS]
    },
    summary: {
      uniquePhysicalFilesConsidered: uniquePhysicalFilesConsidered.size,
      exactDuplicateGroups: exactDuplicateGroups.length,
      filesInExactDuplicateGroups,
      redundantPhysicalCopies: totalRedundantCopies,
      estimatedReclaimableBytes: totalEstimatedReclaimableBytes,
      workspaceReclaimableBytes: totalWorkspaceReclaimableBytes,
      externalReclaimableBytes: totalExternalReclaimableBytes,
      crossBoundaryCopies: totalCrossBoundaryCopies,
      weakCandidateGroups: weakCandidateGroups.length,
      sharedReferenceGroups: sharedReferenceGroups.length,
      skippedFiles: skipped.length
    },
    exactDuplicateGroups,
    weakCandidateGroups,
    sharedReferenceGroups,
    skipped
  };
}
