import fs from 'node:fs/promises';
import { constants as FS_CONSTANTS } from 'node:fs';
import path from 'node:path';
import { runFfprobe } from './media.mjs';
import {
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata,
  isPathWithinRoot,
  resolveMediaStorageMetadata
} from './media-storage.mjs';
import {
  LocalImportError,
  validateLocalMediaCandidatePath
} from './local-import.mjs';

export const MEDIA_AVAILABILITY_STATUSES = Object.freeze([
  'available',
  'missing',
  'unresolved'
]);

const UNREACHABLE_NETWORK_CODES = new Set([
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EIO',
  'ESHUTDOWN',
  'EPIPE',
  'UNKNOWN'
]);

function getPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isUncNetworkPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  return /^\\\\[^\\]+\\[^\\]+/.test(trimmed) || /^\/\/[^/]+\/[^/]+/.test(trimmed);
}

function hasDisallowedUriScheme(raw) {
  return (
    /^file:\/\//i.test(raw) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ||
    /^(data|blob|javascript|mailto):/i.test(raw)
  );
}

/**
 * Performs a deterministic, read-only availability check on a single media record.
 * Never reads, hashes, probes, copies, moves, or modifies the file.
 * Distinguishes definite absence (`missing`) from unverified/inaccessible/network states (`unresolved`).
 */
export async function checkSingleMediaAvailability(
  media,
  {
    projectId = null,
    workspaceRoot = null,
    platform = process.platform,
    fsOps = null
  } = {}
) {
  const checkedAt = new Date().toISOString();
  const statFn = fsOps?.stat ?? (p => fs.stat(p));
  const accessFn = fsOps?.access ?? ((p, mode) => fs.access(p, mode));
  const pathApi = getPathApi(platform);

  const storageMeta = resolveMediaStorageMetadata(media, {
    projectId,
    workspaceRoot,
    platform
  });

  const base = {
    mediaId: typeof media?.id === 'string' ? media.id : null,
    name: typeof media?.name === 'string' ? media.name : null,
    checkedAt,
    ownership: storageMeta.ownership,
    kind: storageMeta.kind,
    metadataStatus: storageMeta.status,
    ownerProjectId: storageMeta.ownerProjectId,
    isUncPath: false,
    errorCode: null
  };

  const rawPath = typeof media?.path === 'string' ? media.path.trim() : '';
  if (!rawPath) {
    return {
      ...base,
      status: 'unresolved',
      reason: 'Media record has no stored file path.'
    };
  }
  if (rawPath.includes('\0')) {
    return {
      ...base,
      status: 'unresolved',
      reason: 'Stored path contains invalid characters.'
    };
  }
  if (hasDisallowedUriScheme(rawPath)) {
    return {
      ...base,
      status: 'unresolved',
      reason: 'Stored path uses an unsupported URI scheme and cannot be checked safely.'
    };
  }
  if (!pathApi.isAbsolute(rawPath)) {
    return {
      ...base,
      status: 'unresolved',
      reason: 'Stored path is relative and cannot be resolved unambiguously.'
    };
  }

  const unc = isUncNetworkPath(rawPath);
  base.isUncPath = unc;
  const normalizedPath = pathApi.normalize(pathApi.resolve(rawPath));

  let st;
  try {
    st = await statFn(normalizedPath);
  } catch (err) {
    const code = typeof err?.code === 'string' && err.code ? err.code : 'UNKNOWN';
    if (unc) {
      return {
        ...base,
        status: 'unresolved',
        errorCode: code,
        reason: `Network location is currently unavailable (${code}); cannot confirm whether the file was deleted.`
      };
    }
    if (code === 'ENOENT') {
      return {
        ...base,
        status: 'missing',
        errorCode: code,
        reason: 'Recorded file path does not exist on disk.'
      };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        ...base,
        status: 'unresolved',
        errorCode: code,
        reason: 'Permission denied while checking the recorded path.'
      };
    }
    if (code === 'EBUSY') {
      return {
        ...base,
        status: 'unresolved',
        errorCode: code,
        reason: 'File is temporarily locked or busy.'
      };
    }
    if (UNREACHABLE_NETWORK_CODES.has(code)) {
      return {
        ...base,
        status: 'unresolved',
        errorCode: code,
        reason: `Unable to reach the file location (${code}); cannot confirm it is missing.`
      };
    }
    return {
      ...base,
      status: 'unresolved',
      errorCode: code,
      reason: `Unable to inspect file status (${code}).`
    };
  }

  if (st.isDirectory()) {
    return {
      ...base,
      status: 'unresolved',
      errorCode: 'PATH_IS_DIRECTORY',
      reason: 'Recorded path points to a directory, not a regular file.'
    };
  }
  if (!st.isFile()) {
    return {
      ...base,
      status: 'unresolved',
      errorCode: 'NOT_REGULAR_FILE',
      reason: 'Recorded path does not refer to a regular file.'
    };
  }

  try {
    await accessFn(normalizedPath, FS_CONSTANTS.R_OK);
  } catch (err) {
    const code = typeof err?.code === 'string' && err.code ? err.code : 'EACCES';
    return {
      ...base,
      status: 'unresolved',
      errorCode: code,
      reason: 'File exists but is not readable (permission denied).'
    };
  }

  return {
    ...base,
    status: 'available',
    reason: null
  };
}

/**
 * Checks availability for every media record in a project snapshot with per-item error isolation.
 * Avoids recursive workspace scans: inspects only known media paths.
 */
export async function checkProjectMediaAvailability(
  project,
  {
    workspaceRoot = null,
    platform = process.platform,
    fsOps = null
  } = {}
) {
  const checkedAt = new Date().toISOString();
  const projectId = typeof project?.id === 'string' ? project.id : null;
  const mediaList = Array.isArray(project?.media) ? project.media : [];
  const items = [];
  const counts = { total: 0, available: 0, missing: 0, unresolved: 0 };

  for (const media of mediaList) {
    counts.total++;
    try {
      const item = await checkSingleMediaAvailability(media, {
        projectId,
        workspaceRoot,
        platform,
        fsOps
      });
      items.push(item);
      if (item.status === 'available') counts.available++;
      else if (item.status === 'missing') counts.missing++;
      else counts.unresolved++;
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'CHECK_FAILED';
      items.push({
        mediaId: typeof media?.id === 'string' ? media.id : null,
        name: typeof media?.name === 'string' ? media.name : null,
        status: 'unresolved',
        reason: `Unable to check availability (${code}).`,
        errorCode: code,
        checkedAt,
        ownership: 'unknown',
        kind: 'legacy_unknown',
        metadataStatus: 'legacy_unknown',
        ownerProjectId: null,
        isUncPath: false
      });
      counts.unresolved++;
    }
  }

  return {
    projectId,
    checkedAt,
    counts,
    items
  };
}

/**
 * Safely relinks a single media record to an existing local file without copying, moving,
 * overwriting, or deleting either the old path or the newly selected file.
 *
 * Preserves: `media.id`, `media.streams` (all classifications/roles/labels/sync refs),
 * EDL content, and synchronization decisions.
 *
 * Ownership transition policy:
 * - External reference -> external reference (no copy).
 * - Managed media -> inside own project dir -> remains managed.
 * - Managed media -> outside own project dir -> requires explicit `confirmExternalTransition: true`,
 *   otherwise throws 409 `OWNERSHIP_TRANSITION_REQUIRED`.
 */
export async function relinkProjectMedia({
  mediaId,
  targetPath,
  targetProjectId,
  workspaceRoot,
  loadTargetProject,
  saveTargetProject,
  probeFn = null,
  fsOps = null,
  operationRegistry = null,
  confirmExternalTransition = false,
  platform = process.platform,
  signal = null
}) {
  if (!mediaId || typeof mediaId !== 'string') {
    throw new LocalImportError('A valid mediaId is required to relink.', 400, 'INVALID_MEDIA_ID');
  }
  if (!targetProjectId || typeof targetProjectId !== 'string') {
    throw new LocalImportError('Target project identifier is required.', 400, 'INVALID_PROJECT_ID');
  }

  const relinkOp = operationRegistry
    ? operationRegistry.start({
        type: 'relink',
        projectId: targetProjectId,
        mediaIds: [mediaId],
        label: 'relink'
      })
    : null;

  try {
    if (signal?.aborted) {
      throw new LocalImportError('Relink cancelled.', 499, 'ABORTED');
    }

    const currentProject = await loadTargetProject(targetProjectId);
    if (!currentProject) {
      throw new LocalImportError('Target project not found.', 404, 'PROJECT_NOT_FOUND');
    }

    const mediaList = Array.isArray(currentProject.media) ? currentProject.media : [];
    const existingMedia = mediaList.find(m => m && m.id === mediaId);
    if (!existingMedia) {
      throw new LocalImportError('Media record not found in target project.', 404, 'MEDIA_NOT_FOUND');
    }

    // 1. Validate replacement local path thoroughly before probing or mutating anything
    const validated = await validateLocalMediaCandidatePath(targetPath, { platform, fsOps });

    // 2. Check ownership semantics carefully — never silently misrepresent an external file as managed
    const currentStorage = resolveMediaStorageMetadata(existingMedia, {
      projectId: targetProjectId,
      workspaceRoot,
      platform
    });
    const ownProjectDir = getPathApi(platform).join(workspaceRoot, targetProjectId);
    const targetInsideOwnDir = workspaceRoot
      ? isPathWithinRoot(ownProjectDir, validated.normalizedPath, { platform, allowRoot: false })
      : false;

    let nextStorage;
    let ownershipChanged = false;

    if (currentStorage.ownership === 'managed' && !targetInsideOwnDir) {
      if (!confirmExternalTransition) {
        throw new LocalImportError(
          'This media was stored as a project-managed copy. Relinking to a file outside project storage will mark it as an external reference without copying. Confirm to proceed.',
          409,
          'OWNERSHIP_TRANSITION_REQUIRED'
        );
      }
      ownershipChanged = true;
      nextStorage = buildExternalReferenceStorageMetadata({
        originalPath: validated.normalizedPath,
        platform
      });
    } else if (currentStorage.ownership === 'managed' && targetInsideOwnDir) {
      nextStorage = buildManagedLocalStorageMetadata({
        mediaPath: validated.normalizedPath,
        projectId: targetProjectId,
        workspaceRoot,
        originPath: currentStorage.originPath ?? null,
        provenance:
          currentStorage.provenance === 'upload_copy' ? 'upload_copy' : 'local_copy',
        platform
      });
    } else if (targetInsideOwnDir && currentStorage.ownership === 'unknown') {
      ownershipChanged = true;
      nextStorage = buildManagedLocalStorageMetadata({
        mediaPath: validated.normalizedPath,
        projectId: targetProjectId,
        workspaceRoot,
        originPath: null,
        provenance: 'local_copy',
        platform
      });
    } else {
      // External reference (or legacy_unknown pointing outside own project dir) -> keep external reference semantics
      if (currentStorage.ownership === 'unknown') ownershipChanged = true;
      nextStorage = buildExternalReferenceStorageMetadata({
        originalPath: validated.normalizedPath,
        platform
      });
    }

    if (signal?.aborted) {
      throw new LocalImportError('Relink cancelled.', 499, 'ABORTED');
    }

    // 3. Validate only the newly selected target file via FFprobe (never probes unrelated files)
    const doProbe = probeFn ?? ((p, opts) => runFfprobe(p, opts));
    await doProbe(validated.normalizedPath, { signal });

    if (signal?.aborted) {
      throw new LocalImportError('Relink cancelled.', 499, 'ABORTED');
    }

    // 4. Construct updated media record preserving ID, streams, classification, labels, and unrelated fields
    const updatedMedia = {
      ...existingMedia,
      path: validated.normalizedPath,
      sizeBytes: validated.sizeBytes,
      storage: nextStorage
    };

    // 5. Persist atomically against captured targetProjectId
    const latestProject = await loadTargetProject(targetProjectId);
    if (!latestProject) {
      throw new LocalImportError('Target project no longer exists.', 404, 'PROJECT_NOT_FOUND');
    }
    const existsInLatest = Array.isArray(latestProject.media) && latestProject.media.some(m => m && m.id === mediaId);
    if (!existsInLatest) {
      throw new LocalImportError('Media record no longer exists in target project.', 404, 'MEDIA_NOT_FOUND');
    }

    await saveTargetProject(targetProjectId, latestProject, updatedMedia);

    const availability = await checkSingleMediaAvailability(updatedMedia, {
      projectId: targetProjectId,
      workspaceRoot,
      platform,
      fsOps
    });

    return {
      media: updatedMedia,
      availability,
      ownershipChanged
    };
  } catch (err) {
    if (err instanceof LocalImportError) throw err;
    throw new LocalImportError(
      err?.message || 'Failed to relink media file.',
      err?.statusCode ?? 500,
      err?.code ?? 'RELINK_FAILED'
    );
  } finally {
    if (relinkOp && operationRegistry) {
      operationRegistry.finish(relinkOp.id);
    }
  }
}
