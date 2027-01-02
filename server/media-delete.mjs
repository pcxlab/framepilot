import fs from 'node:fs/promises';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  isPathWithinRoot,
  normalizeCanonicalPath,
  resolveMediaStorageMetadata
} from './media-storage.mjs';
import { scanWorkspaceStorage } from './storage.mjs';
import { findCurrentProjectBlockingReferences } from './media-unlink.mjs';
import { atomicWriteJson } from './process-utils.mjs';

export const DELETE_JOURNAL_DIRNAME = '.delete-journal';
export const DEFAULT_PREVIEW_TTL_MS = 5 * 60 * 1000; // 5 minutes

const AUTHORITATIVE_SIDECAR_TYPES = new Set([
  'executions',
  'proposals',
  'recommendations',
  'intelligence'
]);

export class MediaDeleteError extends Error {
  constructor(message, statusCode = 400, code = 'DELETE_ERROR', details = null) {
    super(message);
    this.name = 'MediaDeleteError';
    this.statusCode = statusCode;
    this.code = code;
    if (details) this.details = details;
  }
}

function getPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isUncNetworkPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  return /^\\\\[^\\]+\\[^\\]+/.test(trimmed) || /^\/\/[^/]+\/[^/]+/.test(trimmed);
}

function toIdentityKey(normalizedPath, platform) {
  if (!normalizedPath) return null;
  return platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
}

/**
 * Ephemeral HMAC-SHA256 preview confirmation token signer/verifier.
 * Tokens bind `{ projectId, mediaId, identityKey, sizeBytes, mtimeMs, expiresAt }` to a server-issued preview.
 */
export function createDeleteTokenSigner(secret = randomBytes(32), ttlMs = DEFAULT_PREVIEW_TTL_MS) {
  function sign(payload) {
    const expiresAt = Date.now() + ttlMs;
    const body = {
      projectId: payload.projectId,
      mediaId: payload.mediaId,
      identityKey: payload.identityKey,
      sizeBytes: payload.sizeBytes,
      mtimeMs: payload.mtimeMs,
      expiresAt
    };
    const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
    const sig = createHmac('sha256', secret).update(encoded).digest('base64url');
    return { token: `${encoded}.${sig}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  function verify(token) {
    if (typeof token !== 'string' || !token.includes('.')) {
      return { ok: false, code: 'INVALID_CONFIRMATION_TOKEN', error: 'A valid delete preview confirmation token is required.' };
    }
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, code: 'INVALID_CONFIRMATION_TOKEN', error: 'Malformed confirmation token.' };
    }
    const [encoded, providedSig] = parts;
    const expectedSig = createHmac('sha256', secret).update(encoded).digest('base64url');
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, code: 'INVALID_CONFIRMATION_TOKEN', error: 'Confirmation token signature is invalid.' };
    }
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, code: 'INVALID_CONFIRMATION_TOKEN', error: 'Confirmation token payload is invalid.' };
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.expiresAt !== 'number') {
      return { ok: false, code: 'INVALID_CONFIRMATION_TOKEN', error: 'Confirmation token payload is incomplete.' };
    }
    if (Date.now() > parsed.expiresAt) {
      return { ok: false, code: 'CONFIRMATION_TOKEN_EXPIRED', error: 'Delete preview confirmation expired. Preview again before deleting.' };
    }
    return { ok: true, payload: parsed };
  }

  return { sign, verify };
}

/**
 * Walks path segments strictly from `workspaceRoot` down to `targetPath` via `lstat`
 * to confirm NO directory or leaf along the path is a symlink / junction / reparse point.
 */
async function verifyNoLinkIndirection(workspaceRoot, targetPath, { platform, lstatFn, realpathFn }) {
  const pathApi = getPathApi(platform);
  const wsResolved = pathApi.resolve(workspaceRoot);
  const targetResolved = pathApi.resolve(targetPath);

  const wsStat = await lstatFn(wsResolved);
  if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
    return { ok: false, code: 'LINK_ESCAPE_DETECTED', reason: 'Workspace root is a link or not a directory.' };
  }

  const rel = pathApi.relative(wsResolved, targetResolved);
  if (!rel || rel.startsWith('..') || pathApi.isAbsolute(rel)) {
    return { ok: false, code: 'PATH_OUTSIDE_MANAGED_ROOT', reason: 'Target path is outside workspace root.' };
  }

  const segments = rel.split(/[\\/]/).filter(Boolean);
  let cursor = wsResolved;
  for (let i = 0; i < segments.length; i++) {
    cursor = pathApi.join(cursor, segments[i]);
    const st = await lstatFn(cursor);
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: 'LINK_ESCAPE_DETECTED',
        reason: 'Target path traverses or refers to a symbolic link / junction / reparse point.'
      };
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return {
        ok: false,
        code: 'PATH_NOT_REGULAR_FILE',
        reason: 'An intermediate path segment is not a directory.'
      };
    }
  }

  const leafStat = await lstatFn(targetResolved);
  if (!leafStat.isFile()) {
    return {
      ok: false,
      code: 'NOT_REGULAR_FILE',
      reason: 'Target path is not a regular file.'
    };
  }

  // Confirm realpath resolves strictly inside workspaceRoot and matches canonical target identity
  const realWs = await realpathFn(wsResolved);
  const realTarget = await realpathFn(targetResolved);
  if (!isPathWithinRoot(realWs, realTarget, { platform, allowRoot: false })) {
    return {
      ok: false,
      code: 'LINK_ESCAPE_DETECTED',
      reason: 'Resolved real path escapes the managed workspace root.'
    };
  }

  const expectedKey = toIdentityKey(pathApi.normalize(pathApi.relative(realWs, realTarget)), platform);
  const declaredKey = toIdentityKey(pathApi.normalize(rel), platform);
  if (expectedKey !== declaredKey) {
    return {
      ok: false,
      code: 'LINK_ESCAPE_DETECTED',
      reason: 'Resolved real path does not match canonical managed path (possible junction/reparse point).'
    };
  }

  // Hardlink safety check: refuse if nlink > 1 or cannot be safely determined
  if (typeof leafStat.nlink !== 'number' || !Number.isInteger(leafStat.nlink) || leafStat.nlink < 1) {
    return {
      ok: false,
      code: 'HARDLINK_CHECK_UNAVAILABLE',
      reason: 'Could not verify filesystem link count safely; refusing physical deletion.'
    };
  }
  if (leafStat.nlink > 1) {
    return {
      ok: false,
      code: 'HARDLINK_DETECTED',
      reason: `File has ${leafStat.nlink} hardlinks and may be shared outside this record; refusing physical deletion.`
    };
  }

  return {
    ok: true,
    stat: leafStat,
    canonicalPath: targetResolved
  };
}

/**
 * Pure/testable eligibility evaluation for permanent physical deletion of ONE managed media file.
 * Strictly read-only — never modifies, hashes, probes, copies, moves, or deletes any file.
 */
export async function evaluatePhysicalDeleteEligibility({
  projectId,
  mediaId,
  workspaceRoot,
  loadTargetProject,
  operationRegistry = null,
  ignoreOperationId = null,
  platform = process.platform,
  fsOps = null
}) {
  const pathApi = getPathApi(platform);
  const lstatFn = fsOps?.lstat ?? (p => fs.lstat(p));
  const realpathFn = fsOps?.realpath ?? (p => fs.realpath(p));
  const blockers = [];

  const reject = (code, message) => {
    blockers.push({ code, message });
    return {
      eligible: false,
      projectId,
      mediaId,
      fileName: null,
      ownership: 'unknown',
      kind: 'legacy_unknown',
      metadataStatus: 'legacy_unknown',
      sizeBytes: null,
      mtimeMs: null,
      canonicalPath: null,
      identityKey: null,
      blockers
    };
  };

  if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
    return reject('INVALID_PROJECT_ID', 'A valid projectId is required.');
  }
  if (!mediaId || typeof mediaId !== 'string' || !mediaId.trim()) {
    return reject('INVALID_MEDIA_ID', 'A valid mediaId is required.');
  }

  const project = await loadTargetProject(projectId);
  if (!project) {
    return reject('PROJECT_NOT_FOUND', 'Project not found.');
  }
  const mediaList = Array.isArray(project.media) ? project.media : [];
  const media = mediaList.find(m => m && m.id === mediaId);
  if (!media) {
    return reject('MEDIA_NOT_FOUND', 'Media record not found in this project.');
  }

  const fileName = typeof media.name === 'string' && media.name.trim() ? media.name.trim() : null;

  // 1. Check active operations globally (any project could hold an open handle on this file)
  if (operationRegistry) {
    const allActive = operationRegistry.listActive().filter(op => op.id !== ignoreOperationId);
    if (allActive.length > 0) {
      const types = [...new Set(allActive.map(o => o.type))];
      blockers.push({
        code: 'OPERATION_ACTIVE',
        message: `Cannot delete while active operation(s) are running: ${types.join(', ')}.`
      });
    }
  }

  // 2. Validate storage ownership via M2 adapter
  const storageMeta = resolveMediaStorageMetadata(media, {
    projectId,
    workspaceRoot,
    platform
  });

  if (storageMeta.status === 'invalid_fallback') {
    blockers.push({
      code: 'INVALID_STORAGE_METADATA',
      message: 'Media storage metadata is invalid or malformed; refusing physical deletion.'
    });
  }
  if (storageMeta.ownership === 'external' || storageMeta.kind === 'external_local_reference') {
    blockers.push({
      code: 'EXTERNAL_OWNERSHIP',
      message: 'File is externally owned or referenced from outside this project; FramePilot will not delete it.'
    });
  } else if (storageMeta.ownership !== 'managed' || storageMeta.kind !== 'project_managed_local') {
    blockers.push({
      code: 'UNKNOWN_OWNERSHIP',
      message: 'File ownership cannot be proven to be FramePilot-managed; refusing physical deletion.'
    });
  }

  // 3. Validate canonical path strictly inside workspace/<projectId>/ (reject UNC/traversal/outside root)
  const rawPath = typeof media.path === 'string' ? media.path.trim() : '';
  if (!rawPath || rawPath.includes('\0')) {
    return {
      ...reject('INVALID_PATH', 'Media record has no valid stored path.'),
      fileName,
      ownership: storageMeta.ownership,
      kind: storageMeta.kind,
      metadataStatus: storageMeta.status
    };
  }
  if (isUncNetworkPath(rawPath)) {
    blockers.push({
      code: 'UNC_PATH_REFUSED',
      message: 'Network / UNC paths are not eligible for physical deletion.'
    });
  }

  const norm = normalizeCanonicalPath(rawPath, { workspaceRoot, platform });
  const ownProjectDir = pathApi.join(pathApi.resolve(workspaceRoot), projectId);
  const insideOwnDir =
    norm.ok &&
    norm.canonicalPath &&
    isPathWithinRoot(ownProjectDir, norm.canonicalPath, { platform, allowRoot: false });

  if (!insideOwnDir) {
    blockers.push({
      code: 'PATH_OUTSIDE_MANAGED_ROOT',
      message: 'File path is outside this project’s managed storage directory.'
    });
  }

  // 4. Inspect filesystem metadata & verify zero link indirection / hardlinks (when path is valid & inside own dir)
  let stat = null;
  let canonicalPath = norm.ok ? norm.canonicalPath : null;
  const identityKey = norm.ok ? norm.identityKey : null;

  if (insideOwnDir && !isUncNetworkPath(rawPath)) {
    try {
      const linkCheck = await verifyNoLinkIndirection(workspaceRoot, norm.canonicalPath, {
        platform,
        lstatFn,
        realpathFn
      });
      if (!linkCheck.ok) {
        blockers.push({ code: linkCheck.code, message: linkCheck.reason });
      } else {
        stat = linkCheck.stat;
        canonicalPath = linkCheck.canonicalPath;
      }
    } catch (err) {
      const code = err?.code || 'STAT_FAILED';
      blockers.push({
        code: code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'FILE_STAT_FAILED',
        message:
          code === 'ENOENT'
            ? 'Physical file does not exist on disk.'
            : `Unable to inspect physical file safely (${code}).`
      });
    }
  }

  // 5. Global reference scan MUST be complete (partial/corrupt/unreadable scan refuses deletion!)
  const scanReport = await scanWorkspaceStorage({
    workspaceRoot,
    activeProjectId: projectId,
    platform,
    fsOps: fsOps ?? undefined
  });

  if (!scanReport.scan.complete || scanReport.scan.partial) {
    blockers.push({
      code: 'SCAN_INCOMPLETE',
      message: `Global reference scan is incomplete (${scanReport.scan.warningCount} warning(s)); refusing physical deletion.`
    });
  }

  // 6. Check cross-project inventory references matching canonical path OR same mediaId
  for (const ref of scanReport.references) {
    if (ref.projectId === projectId && ref.mediaId === mediaId) continue;
    const samePath = Boolean(identityKey && ref.identityKey && ref.identityKey === identityKey);
    const sameMediaId = ref.projectId !== projectId && ref.mediaId === mediaId;
    if (samePath) {
      if (ref.projectId !== projectId) {
        blockers.push({
          code: 'SHARED_ACROSS_PROJECTS',
          message: `File is also referenced by project "${ref.projectName}".`
        });
      } else {
        blockers.push({
          code: 'REPEATED_REFERENCE_SAME_PROJECT',
          message: 'File is referenced by another media entry inside this project.'
        });
      }
    } else if (sameMediaId) {
      blockers.push({
        code: 'SHARED_MEDIA_ID_OTHER_PROJECT',
        message: `Media ID is referenced by project "${ref.projectName}".`
      });
    }
  }

  // 7. Check authoritative sidecar references in OTHER projects
  for (const sref of scanReport.sidecarReferences) {
    if (sref.projectId === projectId) continue;
    if (!AUTHORITATIVE_SIDECAR_TYPES.has(sref.sidecarType)) continue;
    const matchPath =
      sref.path && identityKey && toIdentityKey(pathApi.normalize(pathApi.resolve(sref.path)), platform) === identityKey;
    const matchId = sref.mediaId && sref.mediaId === mediaId && sref.referenceKind === 'source_media';
    if (matchPath || matchId) {
      blockers.push({
        code: 'REFERENCED_BY_OTHER_PROJECT_SIDECAR',
        message: `Referenced by ${sref.sidecarType} sidecar in another project (${sref.projectId}).`
      });
    }
  }

  // 8. Check current-project EDL, sync, and authoritative sidecar references
  const currentRefs = await findCurrentProjectBlockingReferences({
    project,
    mediaId,
    workspaceRoot,
    platform,
    fsOps: fsOps ?? undefined
  });
  for (const b of currentRefs.blocking) {
    blockers.push({
      code: `CURRENT_PROJECT_${String(b.source).toUpperCase()}`,
      message: b.detail
    });
  }

  const dedupedBlockers = [];
  const seenBlocker = new Set();
  for (const b of blockers) {
    const key = `${b.code}|${b.message}`;
    if (seenBlocker.has(key)) continue;
    seenBlocker.add(key);
    dedupedBlockers.push(b);
  }

  return {
    eligible: dedupedBlockers.length === 0,
    projectId,
    mediaId,
    fileName,
    ownership: storageMeta.ownership,
    kind: storageMeta.kind,
    metadataStatus: storageMeta.status,
    sizeBytes: stat ? Number(stat.size) : null,
    mtimeMs: stat ? Number(stat.mtimeMs) : null,
    canonicalPath,
    identityKey,
    blockers: dedupedBlockers
  };
}

/**
 * Generates a read-only deletion eligibility preview and, if eligible, a short-lived signed confirmation token.
 */
export async function createPhysicalDeletePreview({
  projectId,
  mediaId,
  workspaceRoot,
  loadTargetProject,
  operationRegistry = null,
  tokenSigner,
  platform = process.platform,
  fsOps = null
}) {
  const decision = await evaluatePhysicalDeleteEligibility({
    projectId,
    mediaId,
    workspaceRoot,
    loadTargetProject,
    operationRegistry,
    platform,
    fsOps
  });

  if (!decision.eligible) {
    return {
      eligible: false,
      projectId: decision.projectId,
      mediaId: decision.mediaId,
      fileName: decision.fileName,
      ownership: decision.ownership,
      kind: decision.kind,
      metadataStatus: decision.metadataStatus,
      sizeBytes: decision.sizeBytes,
      blockers: decision.blockers,
      confirmationToken: null,
      expiresAt: null
    };
  }

  const { token, expiresAt } = tokenSigner.sign({
    projectId: decision.projectId,
    mediaId: decision.mediaId,
    identityKey: decision.identityKey,
    sizeBytes: decision.sizeBytes,
    mtimeMs: decision.mtimeMs
  });

  return {
    eligible: true,
    projectId: decision.projectId,
    mediaId: decision.mediaId,
    fileName: decision.fileName,
    ownership: decision.ownership,
    kind: decision.kind,
    metadataStatus: decision.metadataStatus,
    sizeBytes: decision.sizeBytes,
    blockers: [],
    confirmationToken: token,
    expiresAt
  };
}

async function cleanupEmptyJournalDir(journalDir, fsOps) {
  const readdirFn = fsOps?.readdir ?? ((d, o) => fs.readdir(d, o));
  const rmdirFn = fsOps?.rmdir ?? (d => fs.rmdir(d));
  try {
    const entries = await readdirFn(journalDir);
    if (entries.length === 0) {
      await rmdirFn(journalDir).catch(() => {});
    }
  } catch {
    // ignore
  }
}

/**
 * Permanently deletes an eligible FramePilot-managed media file using a recoverable
 * two-phase quarantine + tombstone protocol:
 * 1. Write durable tombstone (`state: 'quarantining'`).
 * 2. Rename target -> `.delete-journal/<opId>.quarantine` (if rename fails, file & record stay intact).
 * 3. Persist updated project snapshot with media record removed (if save fails, roll back quarantine -> original).
 * 4. Mark tombstone `snapshot_committed`, delete quarantined file, remove tombstone.
 */
export async function deletePhysicalMedia({
  projectId,
  mediaId,
  confirmationToken,
  tokenSigner,
  workspaceRoot,
  loadTargetProject,
  saveTargetProject,
  operationRegistry = null,
  platform = process.platform,
  fsOps = null
}) {
  const mkdirFn = fsOps?.mkdir ?? ((d, o) => fs.mkdir(d, o));
  const renameFn = fsOps?.rename ?? ((a, b) => fs.rename(a, b));
  const rmFn = fsOps?.rm ?? ((p, o) => fs.rm(p, o));
  const writeJsonFn = fsOps?.writeJson ?? ((p, data) => atomicWriteJson(p, data));

  // 1. Verify confirmation token bound to exact preview (reject generic confirmed:true!)
  const verified = tokenSigner.verify(confirmationToken);
  if (!verified.ok) {
    throw new MediaDeleteError(verified.error, 400, verified.code);
  }
  const tp = verified.payload;
  if (tp.projectId !== projectId || tp.mediaId !== mediaId) {
    throw new MediaDeleteError(
      'Confirmation token does not match the requested project or media record.',
      400,
      'CONFIRMATION_TOKEN_MISMATCH'
    );
  }

  // 2. Acquire exclusive operation lock (checked against ALL active ops inside evaluate below)
  if (operationRegistry) {
    const active = operationRegistry.listActive();
    if (active.length > 0) {
      const types = [...new Set(active.map(o => o.type))];
      throw new MediaDeleteError(
        `Cannot delete media while active operation(s) are running: ${types.join(', ')}.`,
        409,
        'OPERATION_ACTIVE',
        { blockingTypes: types }
      );
    }
  }

  const deleteOp = operationRegistry
    ? operationRegistry.start({
        type: 'delete_media',
        projectId,
        mediaIds: [mediaId],
        label: 'delete-media'
      })
    : null;

  const opId = randomUUID();
  const journalDir = path.join(workspaceRoot, DELETE_JOURNAL_DIRNAME);
  const tombstonePath = path.join(journalDir, `${opId}.json`);
  const quarantinePath = path.join(journalDir, `${opId}.quarantine`);

  try {
    // 3. Revalidate full eligibility immediately before quarantine
    const decision = await evaluatePhysicalDeleteEligibility({
      projectId,
      mediaId,
      workspaceRoot,
      loadTargetProject,
      operationRegistry,
      ignoreOperationId: deleteOp?.id ?? null,
      platform,
      fsOps
    });

    if (!decision.eligible) {
      const primaryCode = decision.blockers[0]?.code ?? 'DELETE_NOT_ELIGIBLE';
      const status =
        primaryCode === 'PROJECT_NOT_FOUND' || primaryCode === 'MEDIA_NOT_FOUND'
          ? 404
          : 409;
      throw new MediaDeleteError(
        decision.blockers[0]?.message ?? 'Media file is not eligible for physical deletion.',
        status,
        primaryCode,
        { blockers: decision.blockers }
      );
    }

    // Confirm file identity/size/mtime did not change between preview and confirmation
    if (
      decision.identityKey !== tp.identityKey ||
      decision.sizeBytes !== tp.sizeBytes ||
      decision.mtimeMs !== tp.mtimeMs
    ) {
      throw new MediaDeleteError(
        'Media file changed since the delete preview was generated. Preview again before deleting.',
        409,
        'PREVIEW_STALE'
      );
    }

    const originalPath = decision.canonicalPath;
    await mkdirFn(journalDir, { recursive: true });

    const tombstone = {
      schemaVersion: '1.0.0',
      opId,
      projectId,
      mediaId,
      fileName: decision.fileName,
      originalPath,
      quarantinePath,
      sizeBytes: decision.sizeBytes,
      state: 'quarantining',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Phase A: durable tombstone + atomic same-volume quarantine rename
    await writeJsonFn(tombstonePath, tombstone);
    try {
      await renameFn(originalPath, quarantinePath);
    } catch (renameErr) {
      // Physical file could not be quarantined (e.g., locked EBUSY/EPERM) -> remove tombstone, zero state changed!
      await rmFn(tombstonePath, { force: true }).catch(() => {});
      await cleanupEmptyJournalDir(journalDir, fsOps);
      throw new MediaDeleteError(
        `Could not delete file because it is unavailable or locked (${renameErr?.code ?? 'RENAME_FAILED'}). Both the file and project record remain intact.`,
        409,
        'FILESYSTEM_DELETE_FAILED'
      );
    }

    tombstone.state = 'quarantined';
    tombstone.updatedAt = new Date().toISOString();
    await writeJsonFn(tombstonePath, tombstone);

    // Phase B: persist updated project snapshot (remove ONLY this mediaId)
    const latestProject = await loadTargetProject(projectId);
    if (!latestProject) {
      // Restore quarantined file immediately!
      await renameFn(quarantinePath, originalPath).catch(() => {});
      await rmFn(tombstonePath, { force: true }).catch(() => {});
      await cleanupEmptyJournalDir(journalDir, fsOps);
      throw new MediaDeleteError('Project no longer exists; restored file.', 404, 'PROJECT_NOT_FOUND');
    }
    const nextMediaList = (latestProject.media ?? []).filter(m => m && m.id !== mediaId);

    try {
      await saveTargetProject(projectId, latestProject, nextMediaList);
    } catch (persistErr) {
      // Snapshot persistence failed -> rollback quarantined file back to originalPath!
      try {
        await renameFn(quarantinePath, originalPath);
        await rmFn(tombstonePath, { force: true }).catch(() => {});
        await cleanupEmptyJournalDir(journalDir, fsOps);
      } catch (rollbackErr) {
        tombstone.state = 'rollback_failed';
        tombstone.error = rollbackErr?.message ?? String(rollbackErr);
        tombstone.updatedAt = new Date().toISOString();
        await writeJsonFn(tombstonePath, tombstone).catch(() => {});
      }
      throw new MediaDeleteError(
        `Failed to update project snapshot after quarantining file; attempted rollback to keep project consistent (${persistErr?.message ?? 'SAVE_FAILED'}).`,
        500,
        'SNAPSHOT_PERSIST_FAILED'
      );
    }

    // Phase C: snapshot committed -> permanently delete quarantined file & clear tombstone
    tombstone.state = 'snapshot_committed';
    tombstone.updatedAt = new Date().toISOString();
    await writeJsonFn(tombstonePath, tombstone).catch(() => {});

    try {
      await rmFn(quarantinePath, { force: false });
      await rmFn(tombstonePath, { force: true }).catch(() => {});
      await cleanupEmptyJournalDir(journalDir, fsOps);
    } catch (rmErr) {
      // Snapshot already committed; leave tombstone in `snapshot_committed` so startup recovery cleans leftover quarantine
      return {
        projectId,
        mediaId,
        fileName: decision.fileName,
        deletedPhysicalFile: false,
        quarantinedForCleanup: true,
        removedMediaRecord: true,
        cleanupWarning: `Project record updated and file quarantined, pending final cleanup (${rmErr?.code ?? 'RM_FAILED'}).`,
        media: nextMediaList
      };
    }

    return {
      projectId,
      mediaId,
      fileName: decision.fileName,
      deletedPhysicalFile: true,
      quarantinedForCleanup: false,
      removedMediaRecord: true,
      sizeBytesFreed: decision.sizeBytes,
      media: nextMediaList
    };
  } catch (err) {
    if (err instanceof MediaDeleteError) throw err;
    throw new MediaDeleteError(
      err?.message || 'Failed to delete physical media file.',
      err?.statusCode ?? 500,
      err?.code ?? 'DELETE_FAILED'
    );
  } finally {
    if (deleteOp && operationRegistry) {
      operationRegistry.finish(deleteOp.id);
    }
  }
}

/**
 * Reconciles interrupted `.delete-journal/*.json` tombstones on startup.
 * Safe no-op if `.delete-journal/` does not exist (never creates it on untouched workspaces).
 */
export async function reconcilePendingMediaDeletions(workspaceRoot, { fsOps = null } = {}) {
  const readdirFn = fsOps?.readdir ?? ((d, o) => fs.readdir(d, o));
  const readFileFn = fsOps?.readFile ?? ((p, enc) => fs.readFile(p, enc));
  const renameFn = fsOps?.rename ?? ((a, b) => fs.rename(a, b));
  const rmFn = fsOps?.rm ?? ((p, o) => fs.rm(p, o));
  const lstatFn = fsOps?.lstat ?? (p => fs.lstat(p));

  const journalDir = path.join(workspaceRoot, DELETE_JOURNAL_DIRNAME);
  let entries;
  try {
    entries = await readdirFn(journalDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return { scanned: 0, restored: 0, finalized: 0, errors: [] };
    return { scanned: 0, restored: 0, finalized: 0, errors: [err?.message ?? String(err)] };
  }

  let scanned = 0;
  let restored = 0;
  let finalized = 0;
  const errors = [];

  const exists = async p => {
    try {
      await lstatFn(p);
      return true;
    } catch {
      return false;
    }
  };

  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name.endsWith('.json')) continue;
    scanned++;
    const tombstonePath = path.join(journalDir, name);
    try {
      const rec = JSON.parse(await readFileFn(tombstonePath, 'utf8'));
      const qExists = rec.quarantinePath ? await exists(rec.quarantinePath) : false;
      const oExists = rec.originalPath ? await exists(rec.originalPath) : false;

      if (rec.state === 'snapshot_committed') {
        if (qExists) {
          await rmFn(rec.quarantinePath, { force: true });
        }
        await rmFn(tombstonePath, { force: true });
        finalized++;
      } else if (rec.state === 'quarantined' || rec.state === 'quarantining' || rec.state === 'rollback_failed') {
        if (qExists && !oExists) {
          await renameFn(rec.quarantinePath, rec.originalPath);
          restored++;
        }
        await rmFn(tombstonePath, { force: true });
      }
    } catch (err) {
      errors.push(`${name}: ${err?.message ?? String(err)}`);
    }
  }

  await cleanupEmptyJournalDir(journalDir, fsOps);
  return { scanned, restored, finalized, errors };
}
