import path from 'node:path';

export const MEDIA_STORAGE_SCHEMA_VERSION = '1.0.0';

/**
 * Constrained storage location / kind values.
 * - `project_managed_local`: Physical file stored inside a FramePilot project directory.
 * - `external_local_reference`: Local file outside the referencing project's managed storage
 *   (including user-owned folders or files physically residing under another project directory).
 * - `legacy_unknown`: Missing, relative, malformed, or ambiguous path where storage kind cannot
 *   be conclusively established without guessing.
 */
export const MEDIA_STORAGE_KINDS = Object.freeze([
  'project_managed_local',
  'external_local_reference',
  'legacy_unknown'
]);

/**
 * Constrained physical ownership / management semantics.
 * - `managed`: Physical file managed by FramePilot inside its owning project directory.
 * - `external`: Not owned by the referencing project; must not be deleted as a project-owned file.
 * - `unknown`: Ownership cannot be conclusively established.
 */
export const MEDIA_OWNERSHIP = Object.freeze([
  'managed',
  'external',
  'unknown'
]);

/**
 * Optional provenance describing how the media reference was registered.
 */
export const MEDIA_PROVENANCE = Object.freeze([
  'upload_copy',
  'local_copy',
  'external_reference',
  'legacy_inferred',
  'unknown'
]);

export const MEDIA_PATH_MODES = Object.freeze([
  'absolute',
  'relative',
  'unknown'
]);

export const MEDIA_STORAGE_STATUS = Object.freeze([
  'explicit',
  'legacy_inferred',
  'legacy_unknown',
  'invalid_fallback'
]);

const KIND_SET = new Set(MEDIA_STORAGE_KINDS);
const OWNERSHIP_SET = new Set(MEDIA_OWNERSHIP);
const PROVENANCE_SET = new Set(MEDIA_PROVENANCE);
const PATH_MODE_SET = new Set(MEDIA_PATH_MODES);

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

/**
 * Checks whether `candidatePath` resolves strictly inside (or equal to when `allowRoot`) `rootPath`.
 * Uses case-insensitive comparison on Windows (`win32`).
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

function inspectWorkspaceOwnership(canonicalPath, workspaceRoot, platform) {
  if (!canonicalPath || !workspaceRoot) {
    return { inWorkspace: false, ownerProjectId: null, workspaceRelativePath: null, inProjectsMetaDir: false };
  }
  if (!isPathWithinRoot(workspaceRoot, canonicalPath, { platform, allowRoot: false })) {
    return { inWorkspace: false, ownerProjectId: null, workspaceRelativePath: null, inProjectsMetaDir: false };
  }
  const pathApi = getPathApi(platform);
  const rel = toSlashes(pathApi.relative(pathApi.resolve(workspaceRoot), canonicalPath));
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0) {
    return { inWorkspace: true, ownerProjectId: null, workspaceRelativePath: rel, inProjectsMetaDir: false };
  }
  if (parts[0] === 'projects') {
    return { inWorkspace: true, ownerProjectId: null, workspaceRelativePath: rel, inProjectsMetaDir: true };
  }
  if (parts.length >= 2) {
    return { inWorkspace: true, ownerProjectId: parts[0], workspaceRelativePath: rel, inProjectsMetaDir: false };
  }
  return { inWorkspace: true, ownerProjectId: null, workspaceRelativePath: rel, inProjectsMetaDir: false };
}

function validateOptionalPathString(value, fieldName, errors) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    errors.push(`${fieldName} must be a string or null.`);
    return null;
  }
  if (value.includes('\0')) {
    errors.push(`${fieldName} must not contain NUL characters.`);
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Validates optional explicit `media.storage` metadata without throwing.
 * Rejects unknown enum values, non-objects, NUL characters, and contradictory kind/ownership pairs.
 */
export function validateMediaStorageMetadata(raw, { platform = process.platform } = {}) {
  const errors = [];
  const warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      errors: ['media.storage must be a plain object.'],
      warnings,
      normalized: null
    };
  }

  const schemaVersion = raw.schemaVersion === undefined ? MEDIA_STORAGE_SCHEMA_VERSION : raw.schemaVersion;
  if (typeof schemaVersion !== 'string' || !schemaVersion.trim()) {
    errors.push('media.storage.schemaVersion must be a non-empty string.');
  } else if (schemaVersion !== MEDIA_STORAGE_SCHEMA_VERSION) {
    warnings.push(`Unrecognized media.storage.schemaVersion "${schemaVersion}".`);
  }

  const kind = raw.kind;
  if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
    errors.push(`media.storage.kind must be one of: ${MEDIA_STORAGE_KINDS.join(', ')}.`);
  }

  const ownership = raw.ownership;
  if (typeof ownership !== 'string' || !OWNERSHIP_SET.has(ownership)) {
    errors.push(`media.storage.ownership must be one of: ${MEDIA_OWNERSHIP.join(', ')}.`);
  }

  // Enforce semantic consistency between kind and ownership
  if (kind === 'external_local_reference' && ownership === 'managed') {
    errors.push('external_local_reference cannot declare ownership "managed".');
  }
  if (kind === 'project_managed_local' && ownership === 'external') {
    errors.push('project_managed_local cannot declare ownership "external".');
  }

  let provenance = 'unknown';
  if (raw.provenance !== undefined && raw.provenance !== null) {
    if (typeof raw.provenance !== 'string' || !PROVENANCE_SET.has(raw.provenance)) {
      errors.push(`media.storage.provenance must be one of: ${MEDIA_PROVENANCE.join(', ')}.`);
    } else {
      provenance = raw.provenance;
    }
  }

  let pathMode = 'unknown';
  if (raw.pathMode !== undefined && raw.pathMode !== null) {
    if (typeof raw.pathMode !== 'string' || !PATH_MODE_SET.has(raw.pathMode)) {
      errors.push(`media.storage.pathMode must be one of: ${MEDIA_PATH_MODES.join(', ')}.`);
    } else {
      pathMode = raw.pathMode;
    }
  }

  const originPath = validateOptionalPathString(raw.originPath, 'media.storage.originPath', errors);
  const managedPath = validateOptionalPathString(raw.managedPath, 'media.storage.managedPath', errors);
  const managedRelativePath = validateOptionalPathString(
    raw.managedRelativePath,
    'media.storage.managedRelativePath',
    errors
  );

  if (managedRelativePath) {
    const pathApi = getPathApi(platform);
    if (pathApi.isAbsolute(managedRelativePath) || managedRelativePath.split(/[\\/]/).includes('..')) {
      errors.push('media.storage.managedRelativePath must be a safe relative path without "..".');
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings, normalized: null };
  }

  return {
    valid: true,
    errors,
    warnings,
    normalized: {
      schemaVersion: schemaVersion.trim(),
      kind,
      ownership,
      provenance,
      pathMode,
      originPath,
      managedPath,
      managedRelativePath
    }
  };
}

/**
 * Deterministically interprets a legacy media record (no `media.storage` field)
 * from actual path semantics without mutating the record or assuming `projectId` owns the file.
 */
export function inferLegacyMediaStorage(media, { projectId = null, workspaceRoot = null, platform = process.platform } = {}) {
  const rawPath = typeof media?.path === 'string' ? media.path.trim() : null;
  const pathApi = getPathApi(platform);

  if (!rawPath || rawPath.includes('\0')) {
    return {
      schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
      status: 'legacy_unknown',
      kind: 'legacy_unknown',
      ownership: 'unknown',
      provenance: 'unknown',
      pathMode: 'unknown',
      referencingProjectId: projectId ?? null,
      ownerProjectId: null,
      originPath: null,
      managedPath: null,
      managedRelativePath: null,
      errors: [],
      warnings: rawPath?.includes('\0') ? ['Media path contains invalid NUL character.'] : []
    };
  }

  if (!pathApi.isAbsolute(rawPath)) {
    return {
      schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
      status: 'legacy_unknown',
      kind: 'legacy_unknown',
      ownership: 'unknown',
      provenance: 'unknown',
      pathMode: 'relative',
      referencingProjectId: projectId ?? null,
      ownerProjectId: null,
      originPath: null,
      managedPath: null,
      managedRelativePath: null,
      errors: [],
      warnings: ['Relative legacy media path cannot establish physical ownership safely.']
    };
  }

  const norm = normalizeCanonicalPath(rawPath, { workspaceRoot, platform });
  if (!norm.ok || !norm.canonicalPath) {
    return {
      schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
      status: 'legacy_unknown',
      kind: 'legacy_unknown',
      ownership: 'unknown',
      provenance: 'unknown',
      pathMode: 'unknown',
      referencingProjectId: projectId ?? null,
      ownerProjectId: null,
      originPath: null,
      managedPath: null,
      managedRelativePath: null,
      errors: [],
      warnings: [norm.reason ?? 'Unable to normalize legacy media path.']
    };
  }

  if (!workspaceRoot) {
    return {
      schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
      status: 'legacy_unknown',
      kind: 'legacy_unknown',
      ownership: 'unknown',
      provenance: 'unknown',
      pathMode: 'absolute',
      referencingProjectId: projectId ?? null,
      ownerProjectId: null,
      originPath: null,
      managedPath: null,
      managedRelativePath: null,
      errors: [],
      warnings: ['Workspace root not provided; physical ownership cannot be established safely.']
    };
  }

  const wsInfo = inspectWorkspaceOwnership(norm.canonicalPath, workspaceRoot, platform);

  // Path sits outside configured workspace root -> conclusively externally referenced local file
  if (!wsInfo.inWorkspace) {
    return {
      schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
      status: 'legacy_inferred',
      kind: 'external_local_reference',
      ownership: 'external',
      provenance: 'legacy_inferred',
      pathMode: 'absolute',
      referencingProjectId: projectId ?? null,
      ownerProjectId: null,
      originPath: norm.canonicalPath,
      managedPath: null,
      managedRelativePath: null,
      errors: [],
      warnings: []
    };
  }

  // Ambiguous location directly under workspace root or inside workspace/projects/
  if (wsInfo.inProjectsMetaDir || !wsInfo.ownerProjectId) {
    return {
      schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
      status: 'legacy_unknown',
      kind: 'legacy_unknown',
      ownership: 'unknown',
      provenance: 'unknown',
      pathMode: 'absolute',
      referencingProjectId: projectId ?? null,
      ownerProjectId: null,
      originPath: null,
      managedPath: null,
      managedRelativePath: null,
      errors: [],
      warnings: ['Media path resides in an ambiguous workspace location; ownership not guessed.']
    };
  }

  // Path resides inside a DIFFERENT project's directory (e.g. Prod Validation -> Prod Ready Trial)
  const cmpOwner = platform === 'win32' ? wsInfo.ownerProjectId.toLowerCase() : wsInfo.ownerProjectId;
  const cmpRef = projectId && platform === 'win32' ? projectId.toLowerCase() : projectId;
  if (cmpRef && cmpOwner !== cmpRef) {
    return {
      schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
      status: 'legacy_inferred',
      kind: 'external_local_reference',
      ownership: 'external',
      provenance: 'legacy_inferred',
      pathMode: 'absolute',
      referencingProjectId: projectId ?? null,
      ownerProjectId: wsInfo.ownerProjectId,
      originPath: norm.canonicalPath,
      managedPath: null,
      managedRelativePath: null,
      errors: [],
      warnings: []
    };
  }

  // Path resides inside this project's own directory (`workspace/<projectId>/...`)
  return {
    schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
    status: 'legacy_inferred',
    kind: 'project_managed_local',
    ownership: 'managed',
    provenance: 'legacy_inferred',
    pathMode: 'absolute',
    referencingProjectId: projectId ?? null,
    ownerProjectId: wsInfo.ownerProjectId,
    originPath: null,
    managedPath: norm.canonicalPath,
    managedRelativePath: wsInfo.workspaceRelativePath,
    errors: [],
    warnings: []
  };
}

/**
 * Centralized read-only adapter for interpreting `media.storage` metadata on any media record.
 * - Valid explicit metadata is returned with `status: 'explicit'` (physical `ownerProjectId` still derived from path).
 * - Absent metadata falls back to deterministic legacy interpretation (`legacy_inferred` or `legacy_unknown`).
 * - Malformed or unknown metadata never throws; falls back safely with `status: 'invalid_fallback'`.
 */
export function resolveMediaStorageMetadata(media, { projectId = null, workspaceRoot = null, platform = process.platform } = {}) {
  const hasExplicit = media && typeof media === 'object' && media.storage !== undefined && media.storage !== null;

  if (!hasExplicit) {
    return inferLegacyMediaStorage(media, { projectId, workspaceRoot, platform });
  }

  const validation = validateMediaStorageMetadata(media.storage, { platform });
  if (!validation.valid || !validation.normalized) {
    const fallback = inferLegacyMediaStorage(media, { projectId, workspaceRoot, platform });
    return {
      ...fallback,
      status: 'invalid_fallback',
      errors: validation.errors,
      warnings: [...validation.warnings, ...fallback.warnings]
    };
  }

  // Determine actual physical ownerProjectId from resolved path (never blindly from referencing projectId)
  const effectivePath = validation.normalized.managedPath ?? (typeof media?.path === 'string' ? media.path : null);
  const norm = effectivePath ? normalizeCanonicalPath(effectivePath, { workspaceRoot, platform }) : null;
  const wsInfo = norm?.ok && norm.canonicalPath
    ? inspectWorkspaceOwnership(norm.canonicalPath, workspaceRoot, platform)
    : { ownerProjectId: null };

  return {
    ...validation.normalized,
    status: 'explicit',
    referencingProjectId: projectId ?? null,
    ownerProjectId: wsInfo.ownerProjectId,
    errors: [],
    warnings: validation.warnings
  };
}

/**
 * Helper for future copy/upload import milestones (not wired into upload route in M2).
 */
export function buildManagedLocalStorageMetadata({
  mediaPath,
  projectId,
  workspaceRoot,
  originPath = null,
  provenance = 'upload_copy',
  platform = process.platform
}) {
  const norm = normalizeCanonicalPath(mediaPath, { workspaceRoot, platform });
  const wsInfo = norm.ok && norm.canonicalPath
    ? inspectWorkspaceOwnership(norm.canonicalPath, workspaceRoot, platform)
    : { workspaceRelativePath: null, ownerProjectId: null };
  return {
    schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
    kind: 'project_managed_local',
    ownership: 'managed',
    provenance: PROVENANCE_SET.has(provenance) ? provenance : 'unknown',
    pathMode: norm.ok ? 'absolute' : 'unknown',
    originPath: typeof originPath === 'string' && originPath.trim() ? originPath.trim() : null,
    managedPath: norm.ok ? norm.canonicalPath : null,
    managedRelativePath: wsInfo.workspaceRelativePath ?? null
  };
}

/**
 * Helper for future reference-original import milestone (not wired into any route in M2).
 */
export function buildExternalReferenceStorageMetadata({
  originalPath,
  platform = process.platform
}) {
  const pathApi = getPathApi(platform);
  const trimmed = typeof originalPath === 'string' ? originalPath.trim() : '';
  const isAbs = Boolean(trimmed) && !trimmed.includes('\0') && pathApi.isAbsolute(trimmed);
  return {
    schemaVersion: MEDIA_STORAGE_SCHEMA_VERSION,
    kind: 'external_local_reference',
    ownership: 'external',
    provenance: 'external_reference',
    pathMode: isAbs ? 'absolute' : trimmed ? 'relative' : 'unknown',
    originPath: isAbs ? pathApi.normalize(pathApi.resolve(trimmed)) : null,
    managedPath: null,
    managedRelativePath: null
  };
}
