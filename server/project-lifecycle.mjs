import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  isPathWithinRoot,
  normalizeCanonicalPath,
  resolveMediaStorageMetadata
} from './media-storage.mjs';
import { scanWorkspaceStorage } from './storage.mjs';
import { DELETE_JOURNAL_DIRNAME } from './media-delete.mjs';
import { atomicWriteJson } from './process-utils.mjs';

export const PROJECT_DELETE_JOURNAL_DIRNAME = '.project-delete-journal';
export const DEFAULT_PROJECT_DELETE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const QUARANTINE_RENAME_MAX_ATTEMPTS = 3;
export const QUARANTINE_RENAME_BACKOFF_MS = Object.freeze([100, 250]);
const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY']);

const AUTHORITATIVE_SIDECAR_TYPES = new Set([
  'executions',
  'proposals',
  'recommendations',
  'intelligence'
]);

const KNOWN_SIDECAR_BASENAMES = new Set([
  'intelligence.json',
  'semantic.json',
  'recommendations.json',
  'proposals.json',
  'executions.json',
  'qa-reports.json',
  'audit.log.jsonl'
]);

export class ProjectLifecycleError extends Error {
  constructor(message, statusCode = 400, code = 'PROJECT_LIFECYCLE_ERROR', details = null) {
    super(message);
    this.name = 'ProjectLifecycleError';
    this.statusCode = statusCode;
    this.code = code;
    if (details) this.details = details;
  }
}

function getPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function toIdentityKey(normalizedPath, platform) {
  if (!normalizedPath) return null;
  return platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
}

function isUncNetworkPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  return /^\\\\[^\\]+\\[^\\]+/.test(trimmed) || /^\/\/[^/]+\/[^/]+/.test(trimmed);
}

/**
 * Ephemeral HMAC-SHA256 preview confirmation token signer bound to `{ projectId, projectName, manifestFingerprint, expiresAt }`.
 */
export function createProjectDeleteTokenSigner(
  secret = randomBytes(32),
  ttlMs = DEFAULT_PROJECT_DELETE_TTL_MS
) {
  function sign(payload) {
    const expiresAt = Date.now() + ttlMs;
    const body = {
      projectId: payload.projectId,
      projectName: payload.projectName,
      manifestFingerprint: payload.manifestFingerprint,
      expiresAt
    };
    const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
    const sig = createHmac('sha256', secret).update(encoded).digest('base64url');
    return { token: `${encoded}.${sig}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  function verify(token) {
    if (typeof token !== 'string' || !token.includes('.')) {
      return { ok: false, code: 'INVALID_CONFIRMATION_TOKEN', error: 'A valid project delete preview token is required.' };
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
      return { ok: false, code: 'CONFIRMATION_TOKEN_EXPIRED', error: 'Project delete preview expired. Preview again before deleting.' };
    }
    return { ok: true, payload: parsed };
  }

  return { sign, verify };
}

function classifyProjectArtifact(relFromProjectDir) {
  const lower = relFromProjectDir.toLowerCase();
  const base = path.posix.basename(lower);
  if (lower.startsWith('deliverables/')) return 'deliverables';
  if (lower.startsWith('qa/') || KNOWN_SIDECAR_BASENAMES.has(base)) return 'sidecar';
  if (/\.(mp4|mov|mkv|webm|m4v|avi|wav|mp3|m4a|flac|aac|ogg|opus)$/.test(base) && !lower.includes('/')) {
    return 'media';
  }
  return 'artifact';
}

async function hasPendingJournalEntries(journalDir, fsOps) {
  const readdirFn = fsOps?.readdir ?? ((d, o) => fs.readdir(d, o));
  try {
    const entries = await readdirFn(journalDir);
    return entries.some(e => {
      const name = typeof e === 'string' ? e : e.name;
      return name.endsWith('.json') || name.endsWith('.quarantine');
    });
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    return true; // Fail closed if journal dir exists but is unreadable!
  }
}

/**
 * Reversible archive operation. Never modifies media, EDL, sync, sidecars, or deliverables.
 */
export async function archiveProject({
  projectId,
  activeProjectId,
  reason = null,
  loadProject,
  saveProject,
  operationRegistry = null
}) {
  if (!projectId || typeof projectId !== 'string') {
    throw new ProjectLifecycleError('A valid projectId is required.', 400, 'INVALID_PROJECT_ID');
  }
  if (projectId === activeProjectId) {
    throw new ProjectLifecycleError(
      'Cannot archive the currently active project. Switch to another project first.',
      409,
      'ACTIVE_PROJECT_CANNOT_ARCHIVE'
    );
  }
  if (operationRegistry) {
    const blocking = operationRegistry.getBlockingForProject(projectId);
    if (blocking.length > 0) {
      const types = [...new Set(blocking.map(o => o.type))];
      throw new ProjectLifecycleError(
        `Cannot archive project while operation(s) are active: ${types.join(', ')}.`,
        409,
        'OPERATION_ACTIVE',
        { blockingTypes: types }
      );
    }
  }

  const op = operationRegistry
    ? operationRegistry.start({ type: 'archive_project', projectId, label: 'archive' })
    : null;

  try {
    const existing = await loadProject(projectId);
    if (!existing) {
      throw new ProjectLifecycleError('Project not found.', 404, 'PROJECT_NOT_FOUND');
    }
    if (existing.archivedAt) {
      return { project: existing, archived: true, alreadyArchived: true };
    }
    const now = new Date().toISOString();
    const updated = {
      ...existing,
      archivedAt: now,
      ...(typeof reason === 'string' && reason.trim() ? { archivedReason: reason.trim().slice(0, 240) } : {}),
      updatedAt: now
    };
    await saveProject(updated);
    return { project: updated, archived: true, alreadyArchived: false };
  } catch (err) {
    if (err instanceof ProjectLifecycleError) throw err;
    throw new ProjectLifecycleError(err?.message || 'Failed to archive project.', 500, 'ARCHIVE_FAILED');
  } finally {
    if (op && operationRegistry) operationRegistry.finish(op.id);
  }
}

/**
 * Reversible restore operation. Returns archived project to active project list.
 */
export async function restoreProject({
  projectId,
  loadProject,
  saveProject,
  operationRegistry = null
}) {
  if (!projectId || typeof projectId !== 'string') {
    throw new ProjectLifecycleError('A valid projectId is required.', 400, 'INVALID_PROJECT_ID');
  }
  if (operationRegistry) {
    const blocking = operationRegistry.getBlockingForProject(projectId);
    if (blocking.length > 0) {
      const types = [...new Set(blocking.map(o => o.type))];
      throw new ProjectLifecycleError(
        `Cannot restore project while operation(s) are active: ${types.join(', ')}.`,
        409,
        'OPERATION_ACTIVE',
        { blockingTypes: types }
      );
    }
  }

  const op = operationRegistry
    ? operationRegistry.start({ type: 'restore_project', projectId, label: 'restore' })
    : null;

  try {
    const existing = await loadProject(projectId);
    if (!existing) {
      throw new ProjectLifecycleError('Project not found.', 404, 'PROJECT_NOT_FOUND');
    }
    if (!existing.archivedAt) {
      return { project: existing, archived: false, alreadyActive: true };
    }
    const updated = {
      ...existing,
      archivedAt: null,
      updatedAt: new Date().toISOString()
    };
    if ('archivedReason' in updated) {
      delete updated.archivedReason;
    }
    await saveProject(updated);
    return { project: updated, archived: false, alreadyActive: false };
  } catch (err) {
    if (err instanceof ProjectLifecycleError) throw err;
    throw new ProjectLifecycleError(err?.message || 'Failed to restore project.', 500, 'RESTORE_FAILED');
  } finally {
    if (op && operationRegistry) operationRegistry.finish(op.id);
  }
}

/**
 * Builds the complete project deletion manifest and performs conservative fail-closed eligibility checks.
 * Strictly read-only — never modifies, moves, hashes, probes, or deletes any files.
 */
export async function evaluateProjectDeletionEligibility({
  projectId,
  activeProjectId,
  workspaceRoot,
  loadProject,
  operationRegistry = null,
  ignoreOperationId = null,
  platform = process.platform,
  fsOps = null
}) {
  const pathApi = getPathApi(platform);
  const readdirFn = fsOps?.readdir ?? ((d, o) => fs.readdir(d, o));
  const lstatFn = fsOps?.lstat ?? (p => fs.lstat(p));
  const realpathFn = fsOps?.realpath ?? (p => fs.realpath(p));
  const blockers = [];
  const candidates = [];
  const retainedFiles = [];
  const candidateIdentityKeys = new Set();

  const addBlocker = (code, message) => {
    if (!blockers.some(b => b.code === code && b.message === message)) {
      blockers.push({ code, message });
    }
  };

  if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
    addBlocker('INVALID_PROJECT_ID', 'A valid projectId is required.');
    return {
      eligible: false, projectId, projectName: null, isArchived: false,
      candidateCount: 0, candidateDirectoryCount: 0, totalCandidateBytes: 0,
      candidates, retainedFiles, blockers, manifestFingerprint: null
    };
  }

  // 1. Refuse deleting active/selected project
  if (activeProjectId && projectId === activeProjectId) {
    addBlocker('ACTIVE_PROJECT_PROTECTED', 'Cannot delete the currently active project. Switch to another project first.');
  }

  // 2. Conservative workspace-wide active operation check
  if (operationRegistry) {
    const active = operationRegistry.listActive().filter(op => op.id !== ignoreOperationId);
    if (active.length > 0) {
      const types = [...new Set(active.map(o => o.type))];
      addBlocker('OPERATION_ACTIVE', `Cannot delete project while active operation(s) are running: ${types.join(', ')}.`);
    }
  }

  // 3. Pending recovery journals fail closed
  const wsResolved = pathApi.resolve(workspaceRoot);
  if (await hasPendingJournalEntries(pathApi.join(wsResolved, DELETE_JOURNAL_DIRNAME), fsOps)) {
    addBlocker('PENDING_MEDIA_DELETE_JOURNAL', 'Pending M6 media-deletion recovery journal detected; reconcile before deleting a project.');
  }
  if (await hasPendingJournalEntries(pathApi.join(wsResolved, PROJECT_DELETE_JOURNAL_DIRNAME), fsOps)) {
    addBlocker('PENDING_PROJECT_DELETE_JOURNAL', 'Pending project-deletion recovery journal detected; reconcile before deleting another project.');
  }

  // 4. Load & validate target project snapshot
  const project = await loadProject(projectId);
  if (!project || typeof project !== 'object') {
    addBlocker('PROJECT_NOT_FOUND', 'Project snapshot not found or unreadable.');
    return {
      eligible: false, projectId, projectName: null, isArchived: false,
      candidateCount: 0, candidateDirectoryCount: 0, totalCandidateBytes: 0,
      candidates, retainedFiles, blockers, manifestFingerprint: null
    };
  }
  const projectName = typeof project.name === 'string' && project.name.trim() ? project.name.trim() : projectId;
  const isArchived = Boolean(project.archivedAt);

  // 5. Inspect workspace root safety
  let realWs = null;
  try {
    const wsStat = await lstatFn(wsResolved);
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
      addBlocker('LINK_ESCAPE_DETECTED', 'Workspace root is a link or not a directory.');
    } else {
      realWs = await realpathFn(wsResolved);
    }
  } catch (err) {
    addBlocker('SCAN_INCOMPLETE', `Unable to inspect workspace root (${err?.code ?? 'STAT_FAILED'}).`);
  }

  // 6. Enumerate snapshot + project-specific EDL archives inside workspace/projects/
  const projectsDir = pathApi.join(wsResolved, 'projects');
  const primarySnapPath = pathApi.join(projectsDir, `${projectId}.json`);
  const edlArchivePrefix = `${projectId}.edl-`;
  const snapshotEntries = [];

  try {
    const pDirStat = await lstatFn(projectsDir);
    if (pDirStat.isSymbolicLink() || !pDirStat.isDirectory()) {
      addBlocker('LINK_ESCAPE_DETECTED', 'workspace/projects is a link or not a directory.');
    } else {
      const entries = await readdirFn(projectsDir);
      for (const e of entries) {
        const name = typeof e === 'string' ? e : e.name;
        const isPrimary = name === `${projectId}.json`;
        const isArchive = name.startsWith(edlArchivePrefix) && name.endsWith('.json');
        if (!isPrimary && !isArchive) continue;

        const full = pathApi.join(projectsDir, name);
        try {
          const st = await lstatFn(full);
          if (st.isSymbolicLink() || !st.isFile()) {
            addBlocker('LINK_ESCAPE_DETECTED', `Snapshot entry "${name}" is a link or non-regular file.`);
            continue;
          }
          if (typeof st.nlink !== 'number' || !Number.isInteger(st.nlink) || st.nlink < 1) {
            addBlocker('HARDLINK_CHECK_UNAVAILABLE', `Cannot verify link count for snapshot "${name}".`);
            continue;
          }
          if (st.nlink > 1) {
            addBlocker('HARDLINK_DETECTED', `Snapshot "${name}" has ${st.nlink} hardlinks.`);
            continue;
          }
          snapshotEntries.push({
            path: full,
            relPath: `projects/${name}`,
            category: isPrimary ? 'snapshot' : 'edl_archive',
            sizeBytes: Number(st.size),
            mtimeMs: Number(st.mtimeMs)
          });
          candidateIdentityKeys.add(toIdentityKey(pathApi.normalize(full), platform));
        } catch (err) {
          addBlocker('FILE_STAT_FAILED', `Unable to inspect snapshot "${name}" (${err?.code ?? 'STAT_FAILED'}).`);
        }
      }
      if (!snapshotEntries.some(s => s.category === 'snapshot')) {
        addBlocker('SNAPSHOT_INVALID', 'Primary project snapshot file is missing.');
      }
    }
  } catch (err) {
    addBlocker('SCAN_INCOMPLETE', `Unable to inspect projects directory (${err?.code ?? 'READ_FAILED'}).`);
  }

  for (const s of snapshotEntries) candidates.push(s);

  // 7. Enumerate project directory `workspace/<projectId>/` safely (no symlink/junction traversal, hardlink check)
  const projectDir = pathApi.join(wsResolved, projectId);
  let projectDirExists = false;
  let candidateDirectoryCount = 0;

  try {
    const dirStat = await lstatFn(projectDir);
    if (dirStat.isSymbolicLink()) {
      addBlocker('LINK_ESCAPE_DETECTED', 'Project directory is a symbolic link / junction / reparse point.');
    } else if (!dirStat.isDirectory()) {
      addBlocker('FILE_STAT_FAILED', 'Project directory path exists but is not a directory.');
    } else {
      projectDirExists = true;
      candidateDirectoryCount++;
      if (realWs) {
        const realProjDir = await realpathFn(projectDir);
        if (!isPathWithinRoot(realWs, realProjDir, { platform, allowRoot: false })) {
          addBlocker('LINK_ESCAPE_DETECTED', 'Project directory resolves outside workspace root.');
        }
      }

      const queue = [{ dir: projectDir, rel: '' }];
      while (queue.length > 0) {
        const cur = queue.shift();
        const dirents = await readdirFn(cur.dir, { withFileTypes: true });
        for (const d of dirents) {
          const name = typeof d === 'string' ? d : d.name;
          const full = pathApi.join(cur.dir, name);
          const subRel = cur.rel ? `${cur.rel}/${name}` : name;
          const wsRel = `${projectId}/${subRel}`;

          if (!isPathWithinRoot(projectDir, full, { platform, allowRoot: false })) {
            addBlocker('PATH_OUTSIDE_PROJECT_ROOT', `Entry "${wsRel}" escapes the project directory.`);
            continue;
          }

          let st;
          try {
            st = await lstatFn(full);
          } catch (err) {
            addBlocker('FILE_STAT_FAILED', `Unable to inspect "${wsRel}" (${err?.code ?? 'STAT_FAILED'}).`);
            continue;
          }

          if (st.isSymbolicLink()) {
            addBlocker('LINK_ESCAPE_DETECTED', `Entry "${wsRel}" is a symbolic link / junction / reparse point.`);
            continue;
          }
          if (st.isDirectory()) {
            candidateDirectoryCount++;
            if (realWs) {
              const realSub = await realpathFn(full);
              if (!isPathWithinRoot(realWs, realSub, { platform, allowRoot: false })) {
                addBlocker('LINK_ESCAPE_DETECTED', `Directory "${wsRel}" escapes workspace root.`);
                continue;
              }
            }
            queue.push({ dir: full, rel: subRel });
            continue;
          }
          if (!st.isFile()) {
            addBlocker('FILE_STAT_FAILED', `Entry "${wsRel}" is not a regular file or directory.`);
            continue;
          }
          if (typeof st.nlink !== 'number' || !Number.isInteger(st.nlink) || st.nlink < 1) {
            addBlocker('HARDLINK_CHECK_UNAVAILABLE', `Cannot verify link count for "${wsRel}".`);
            continue;
          }
          if (st.nlink > 1) {
            addBlocker('HARDLINK_DETECTED', `File "${wsRel}" has ${st.nlink} hardlinks.`);
            continue;
          }

          const normFull = pathApi.normalize(pathApi.resolve(full));
          candidates.push({
            path: normFull,
            relPath: wsRel,
            category: classifyProjectArtifact(subRel),
            sizeBytes: Number(st.size),
            mtimeMs: Number(st.mtimeMs)
          });
          candidateIdentityKeys.add(toIdentityKey(normFull, platform));
        }
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      addBlocker('SCAN_INCOMPLETE', `Unable to inspect project directory (${err?.code ?? 'STAT_FAILED'}).`);
    }
  }

  // 8. Check target project's media inventory for ambiguous ownership & record retained external/shared files
  const targetMediaIds = new Set();
  const mediaList = Array.isArray(project.media) ? project.media : [];
  for (const media of mediaList) {
    if (!media || typeof media !== 'object') continue;
    if (typeof media.id === 'string' && media.id) targetMediaIds.add(media.id);
    const meta = resolveMediaStorageMetadata(media, { projectId, workspaceRoot: wsResolved, platform });
    if (meta.status === 'invalid_fallback') {
      addBlocker('AMBIGUOUS_OWNERSHIP', `Media "${media.name ?? media.id}" has invalid storage metadata.`);
      continue;
    }
    if (typeof media.path === 'string' && isUncNetworkPath(media.path)) {
      addBlocker('UNC_PATH_REFUSED', `Media "${media.name ?? media.id}" uses an unsupported UNC/network path.`);
      continue;
    }
    if (meta.ownership === 'unknown' || meta.kind === 'legacy_unknown') {
      addBlocker('AMBIGUOUS_OWNERSHIP', `Media "${media.name ?? media.id}" has ambiguous or unknown ownership.`);
      continue;
    }
    if (meta.ownership === 'external' || meta.kind === 'external_local_reference') {
      retainedFiles.push({
        mediaId: media.id ?? null,
        name: media.name ?? 'External media',
        ownership: meta.ownership,
        ownerProjectId: meta.ownerProjectId,
        reason: meta.ownerProjectId
          ? `Owned by project "${meta.ownerProjectId}"; will be retained.`
          : 'Externally owned original file; will be retained.'
      });
    }
  }

  // 9. Complete global workspace scan — fail closed on ANY real scan/snapshot/sidecar error!
  //    `external_media_path_skipped` is expected for intentionally retained external references outside `workspace/`.
  const scanReport = await scanWorkspaceStorage({
    workspaceRoot: wsResolved,
    activeProjectId,
    platform,
    fsOps: fsOps ?? undefined
  });

  const criticalScanWarnings = (scanReport.scan.warnings ?? []).filter(
    w => w.code !== 'external_media_path_skipped'
  );
  if (criticalScanWarnings.length > 0) {
    addBlocker(
      'SCAN_INCOMPLETE',
      `Workspace reference scan is incomplete (${criticalScanWarnings.length} warning(s)); refusing project deletion.`
    );
  }

  // 10. Check if ANY other project references any candidate file, target project directory, or target mediaId
  for (const ref of scanReport.references) {
    if (ref.projectId === projectId) continue;
    const normRefPath = ref.canonicalPath ? toIdentityKey(pathApi.normalize(pathApi.resolve(ref.canonicalPath)), platform) : null;
    const refsCandidate = Boolean(normRefPath && candidateIdentityKeys.has(normRefPath));
    const refsOwnedDir = Boolean(normRefPath && projectDirExists && isPathWithinRoot(projectDir, ref.canonicalPath, { platform, allowRoot: false }));
    const refsSameMediaId = Boolean(ref.mediaId && targetMediaIds.has(ref.mediaId));
    if (refsCandidate || refsOwnedDir || refsSameMediaId) {
      addBlocker(
        'SHARED_ACROSS_PROJECTS',
        `Project "${ref.projectName}" references media belonging to this project (${ref.mediaName ?? ref.mediaId}).`
      );
    }
  }

  // 11. Check authoritative sidecars in OTHER projects
  for (const sref of scanReport.sidecarReferences) {
    if (sref.projectId === projectId) continue;
    if (!AUTHORITATIVE_SIDECAR_TYPES.has(sref.sidecarType)) continue;
    const normPath = sref.path ? toIdentityKey(pathApi.normalize(pathApi.resolve(sref.path)), platform) : null;
    const matchPath = Boolean(normPath && (candidateIdentityKeys.has(normPath) || (projectDirExists && isPathWithinRoot(projectDir, sref.path, { platform, allowRoot: false }))));
    const matchId = Boolean(sref.mediaId && targetMediaIds.has(sref.mediaId) && sref.referenceKind === 'source_media');
    if (matchPath || matchId) {
      addBlocker(
        'REFERENCED_BY_OTHER_PROJECT_SIDECAR',
        `Referenced by ${sref.sidecarType} sidecar in project "${sref.projectId}".`
      );
    }
  }

  candidates.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const totalCandidateBytes = candidates.reduce((acc, c) => acc + c.sizeBytes, 0);

  const manifestFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        projectId,
        projectName,
        projectDirExists,
        candidates: candidates.map(c => ({
          relPath: c.relPath,
          category: c.category,
          sizeBytes: c.sizeBytes,
          mtimeMs: c.mtimeMs
        }))
      })
    )
    .digest('hex');

  return {
    eligible: blockers.length === 0,
    projectId,
    projectName,
    isArchived,
    projectDirExists,
    primarySnapshotPath: primarySnapPath,
    candidateCount: candidates.length,
    candidateDirectoryCount,
    totalCandidateBytes,
    candidates,
    retainedFiles,
    blockers,
    manifestFingerprint
  };
}

/**
 * Generates a read-only project deletion preview with a signed confirmation token if eligible.
 */
export async function createProjectDeletePreview({
  projectId,
  activeProjectId,
  workspaceRoot,
  loadProject,
  operationRegistry = null,
  tokenSigner,
  platform = process.platform,
  fsOps = null
}) {
  const decision = await evaluateProjectDeletionEligibility({
    projectId,
    activeProjectId,
    workspaceRoot,
    loadProject,
    operationRegistry,
    platform,
    fsOps
  });

  if (!decision.eligible) {
    return {
      eligible: false,
      projectId: decision.projectId,
      projectName: decision.projectName,
      isArchived: decision.isArchived,
      candidateCount: decision.candidateCount,
      candidateDirectoryCount: decision.candidateDirectoryCount,
      totalCandidateBytes: decision.totalCandidateBytes,
      candidates: decision.candidates.map(c => ({ relPath: c.relPath, category: c.category, sizeBytes: c.sizeBytes })),
      retainedFiles: decision.retainedFiles,
      blockers: decision.blockers,
      manifestFingerprint: decision.manifestFingerprint,
      confirmationToken: null,
      expiresAt: null
    };
  }

  const { token, expiresAt } = tokenSigner.sign({
    projectId: decision.projectId,
    projectName: decision.projectName,
    manifestFingerprint: decision.manifestFingerprint
  });

  return {
    eligible: true,
    projectId: decision.projectId,
    projectName: decision.projectName,
    isArchived: decision.isArchived,
    candidateCount: decision.candidateCount,
    candidateDirectoryCount: decision.candidateDirectoryCount,
    totalCandidateBytes: decision.totalCandidateBytes,
    candidates: decision.candidates.map(c => ({ relPath: c.relPath, category: c.category, sizeBytes: c.sizeBytes })),
    retainedFiles: decision.retainedFiles,
    blockers: [],
    manifestFingerprint: decision.manifestFingerprint,
    confirmationToken: token,
    expiresAt
  };
}

async function cleanupEmptyDir(dir, fsOps) {
  const readdirFn = fsOps?.readdir ?? ((d, o) => fs.readdir(d, o));
  const rmdirFn = fsOps?.rmdir ?? (d => fs.rmdir(d));
  try {
    const entries = await readdirFn(dir);
    if (entries.length === 0) await rmdirFn(dir).catch(() => {});
  } catch {
    // ignore
  }
}

function toSafeDiagnosticPath(rawPath, workspaceRoot) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const normalizedRoot = path.resolve(workspaceRoot);
  const normalizedTarget = path.resolve(rawPath);
  const rel = path.relative(normalizedRoot, normalizedTarget);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return `workspace/${rel.split(path.sep).join('/')}`;
  }
  if (rel === '') return 'workspace';
  return `[outside-workspace]/${path.basename(normalizedTarget)}`;
}

function safeEmitDiagnostic(logger, entry) {
  if (typeof logger !== 'function') return;
  try {
    logger(entry);
  } catch {
    // Diagnostics must never mask filesystem errors or interrupt rollback.
  }
}

function defaultDeleteDiagnosticLogger(entry) {
  console.error(JSON.stringify(entry));
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function renameForQuarantineWithRetry({
  item,
  phase,
  opId,
  projectId,
  workspaceRoot,
  renameFn,
  sleepFn,
  logger,
  maxAttempts = QUARANTINE_RENAME_MAX_ATTEMPTS,
  backoffMs = QUARANTINE_RENAME_BACKOFF_MS
}) {
  const sourcePath = toSafeDiagnosticPath(item.originalPath, workspaceRoot);
  const destPath = toSafeDiagnosticPath(item.quarantinePath, workspaceRoot);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await renameFn(item.originalPath, item.quarantinePath);
      if (attempt > 1) {
        safeEmitDiagnostic(logger, {
          level: 'info',
          event: 'project_delete.quarantine_rename_recovered',
          phase,
          opId,
          projectId,
          itemKind: item.kind,
          sourcePath,
          destPath,
          attempt,
          maxAttempts,
          timestamp: new Date().toISOString()
        });
      }
      return;
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : null;
      const retryable = code !== null && RETRYABLE_RENAME_ERROR_CODES.has(code);
      const willRetry = retryable && attempt < maxAttempts;
      const delayMs = willRetry ? (backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 0) : 0;

      safeEmitDiagnostic(logger, {
        level: willRetry ? 'warn' : 'error',
        event: 'project_delete.quarantine_rename_failed',
        phase,
        opId,
        projectId,
        itemKind: item.kind,
        sourcePath,
        destPath,
        attempt,
        maxAttempts,
        retryable,
        willRetry,
        delayMs,
        error: {
          code,
          errno: typeof err?.errno === 'number' || typeof err?.errno === 'string' ? err.errno : null,
          syscall: typeof err?.syscall === 'string' ? err.syscall : null,
          path: toSafeDiagnosticPath(err?.path, workspaceRoot),
          dest: toSafeDiagnosticPath(err?.dest, workspaceRoot)
        },
        timestamp: new Date().toISOString()
      });

      if (!willRetry) {
        throw err;
      }
      if (delayMs > 0) {
        try {
          await sleepFn(delayMs);
        } catch {
          throw err;
        }
      }
    }
  }
}

async function rollbackQuarantinedMoves(movedItems, renameFn) {
  const errors = [];
  for (let i = movedItems.length - 1; i >= 0; i--) {
    const item = movedItems[i];
    try {
      await renameFn(item.quarantinePath, item.originalPath);
    } catch (err) {
      errors.push(`${item.kind}: ${err?.code ?? err?.message ?? 'ROLLBACK_FAILED'}`);
    }
  }
  return errors;
}

/**
 * Safely deletes a project using a crash-recoverable multi-stage quarantine + tombstone protocol:
 * 1. Validate signed token & re-evaluate full eligibility + manifest fingerprint.
 * 2. Acquire exclusive workspace-wide `delete_project` lock.
 * 3. Write durable journal (`state: 'quarantining'`) outside target project dir.
 * 4. Rename project dir + EDL archives into `.project-delete-journal/<opId>/`.
 * 5. Update journal (`state: 'quarantined'`).
 * 6. Commit boundary: rename primary snapshot `<id>.json` into quarantine; on failure roll back all!
 * 7. Persist journal (`state: 'committed'`).
 * 8. Finalize permanent deletion of quarantine staging dir & journal file.
 */
export async function deleteProject({
  projectId,
  confirmationToken,
  tokenSigner,
  activeProjectId,
  workspaceRoot,
  loadProject,
  operationRegistry = null,
  platform = process.platform,
  fsOps = null,
  sleepFn = defaultSleep,
  logger = defaultDeleteDiagnosticLogger
}) {
  const mkdirFn = fsOps?.mkdir ?? ((d, o) => fs.mkdir(d, o));
  const renameFn = fsOps?.rename ?? ((a, b) => fs.rename(a, b));
  const rmFn = fsOps?.rm ?? ((p, o) => fs.rm(p, o));
  const writeJsonFn = fsOps?.writeJson ?? ((p, data) => atomicWriteJson(p, data));

  // 1. Verify signed preview confirmation token
  const verified = tokenSigner.verify(confirmationToken);
  if (!verified.ok) {
    throw new ProjectLifecycleError(verified.error, 400, verified.code);
  }
  const tp = verified.payload;
  if (tp.projectId !== projectId) {
    throw new ProjectLifecycleError(
      'Confirmation token does not match the requested project.',
      400,
      'CONFIRMATION_TOKEN_MISMATCH'
    );
  }

  // 2. Global operation check & acquire exclusive delete_project lock
  if (operationRegistry) {
    const active = operationRegistry.listActive();
    if (active.length > 0) {
      const types = [...new Set(active.map(o => o.type))];
      throw new ProjectLifecycleError(
        `Cannot delete project while active operation(s) are running: ${types.join(', ')}.`,
        409,
        'OPERATION_ACTIVE',
        { blockingTypes: types }
      );
    }
  }

  const deleteOp = operationRegistry
    ? operationRegistry.start({ type: 'delete_project', projectId, label: 'delete-project' })
    : null;

  const opId = randomUUID();
  const journalRoot = path.join(workspaceRoot, PROJECT_DELETE_JOURNAL_DIRNAME);
  const stageDir = path.join(journalRoot, opId);
  const snapStageDir = path.join(stageDir, 'snapshots');
  const journalPath = path.join(journalRoot, `${opId}.json`);
  const movedItems = [];

  try {
    // 3. Recompute complete deletion manifest & eligibility immediately before quarantine
    const decision = await evaluateProjectDeletionEligibility({
      projectId,
      activeProjectId,
      workspaceRoot,
      loadProject,
      operationRegistry,
      ignoreOperationId: deleteOp?.id ?? null,
      platform,
      fsOps
    });

    if (!decision.eligible) {
      const primaryCode = decision.blockers[0]?.code ?? 'DELETE_NOT_ELIGIBLE';
      const status = primaryCode === 'PROJECT_NOT_FOUND' ? 404 : 409;
      throw new ProjectLifecycleError(
        decision.blockers[0]?.message ?? 'Project is not eligible for deletion.',
        status,
        primaryCode,
        { blockers: decision.blockers }
      );
    }

    if (decision.manifestFingerprint !== tp.manifestFingerprint) {
      throw new ProjectLifecycleError(
        'Project contents or references changed since preview. Generate a fresh preview before deleting.',
        409,
        'PREVIEW_STALE'
      );
    }

    // Build exact move plan (project dir + EDL archives + primary snapshot LAST as commit boundary)
    const preCommitItems = [];
    if (decision.projectDirExists) {
      preCommitItems.push({
        kind: 'project_dir',
        originalPath: path.join(workspaceRoot, projectId),
        quarantinePath: path.join(stageDir, 'project-dir')
      });
    }
    const edlArchiveCandidates = decision.candidates.filter(c => c.category === 'edl_archive');
    for (const arch of edlArchiveCandidates) {
      preCommitItems.push({
        kind: 'edl_archive',
        originalPath: arch.path,
        quarantinePath: path.join(snapStageDir, path.basename(arch.path))
      });
    }
    const primarySnapItem = {
      kind: 'snapshot',
      originalPath: decision.primarySnapshotPath,
      quarantinePath: path.join(snapStageDir, `${projectId}.json`)
    };

    const allPlannedItems = [...preCommitItems, primarySnapItem];
    await mkdirFn(snapStageDir, { recursive: true });

    const journal = {
      schemaVersion: '1.0.0',
      opId,
      projectId,
      projectName: decision.projectName,
      stageDir,
      state: 'quarantining',
      items: allPlannedItems,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await writeJsonFn(journalPath, journal);

    // Phase A: move project dir + EDL archives to quarantine
    for (const item of preCommitItems) {
      try {
        await renameForQuarantineWithRetry({
          item,
          phase: 'phase_a_quarantine',
          opId,
          projectId,
          workspaceRoot,
          renameFn,
          sleepFn,
          logger
        });
        movedItems.push(item);
      } catch (err) {
        const rbErrs = await rollbackQuarantinedMoves(movedItems, renameFn);
        if (rbErrs.length > 0) {
          journal.state = 'rollback_failed';
          journal.errors = rbErrs;
          journal.updatedAt = new Date().toISOString();
          await writeJsonFn(journalPath, journal).catch(() => {});
        } else {
          await rmFn(stageDir, { recursive: true, force: true }).catch(() => {});
          await rmFn(journalPath, { force: true }).catch(() => {});
          await cleanupEmptyDir(journalRoot, fsOps);
        }
        throw new ProjectLifecycleError(
          `Could not quarantine project data (${err?.code ?? 'RENAME_FAILED'}). Original project remains intact.`,
          409,
          'FILESYSTEM_DELETE_FAILED'
        );
      }
    }

    journal.state = 'quarantined';
    journal.updatedAt = new Date().toISOString();
    await writeJsonFn(journalPath, journal);

    // Phase B: Commit boundary — remove primary snapshot `<projectId>.json`
    try {
      await renameForQuarantineWithRetry({
        item: primarySnapItem,
        phase: 'phase_b_commit',
        opId,
        projectId,
        workspaceRoot,
        renameFn,
        sleepFn,
        logger
      });
      movedItems.push(primarySnapItem);
    } catch (err) {
      const rbErrs = await rollbackQuarantinedMoves(movedItems, renameFn);
      if (rbErrs.length > 0) {
        journal.state = 'rollback_failed';
        journal.errors = rbErrs;
        journal.updatedAt = new Date().toISOString();
        await writeJsonFn(journalPath, journal).catch(() => {});
      } else {
        await rmFn(stageDir, { recursive: true, force: true }).catch(() => {});
        await rmFn(journalPath, { force: true }).catch(() => {});
        await cleanupEmptyDir(journalRoot, fsOps);
      }
      throw new ProjectLifecycleError(
        `Failed to commit project snapshot removal (${err?.code ?? 'SNAPSHOT_REMOVE_FAILED'}); rolled back quarantined data.`,
        500,
        'SNAPSHOT_COMMIT_FAILED'
      );
    }

    // Phase C: Durably mark transaction committed (recovery will finalize deletion from here)
    journal.state = 'committed';
    journal.updatedAt = new Date().toISOString();
    await writeJsonFn(journalPath, journal);

    // Phase D: Permanently remove quarantined staging dir & journal
    try {
      await rmFn(stageDir, { recursive: true, force: true });
      await rmFn(journalPath, { force: true });
      await cleanupEmptyDir(journalRoot, fsOps);
    } catch (rmErr) {
      return {
        projectId,
        projectName: decision.projectName,
        deleted: true,
        quarantinedForCleanup: true,
        deletedFileCount: decision.candidateCount,
        totalBytesDeleted: decision.totalCandidateBytes,
        retainedFiles: decision.retainedFiles,
        cleanupWarning: `Project removed; leftover quarantine pending cleanup on next restart (${rmErr?.code ?? 'RM_FAILED'}).`
      };
    }

    return {
      projectId,
      projectName: decision.projectName,
      deleted: true,
      quarantinedForCleanup: false,
      deletedFileCount: decision.candidateCount,
      totalBytesDeleted: decision.totalCandidateBytes,
      retainedFiles: decision.retainedFiles
    };
  } catch (err) {
    if (err instanceof ProjectLifecycleError) throw err;
    throw new ProjectLifecycleError(err?.message || 'Project deletion failed.', err?.statusCode ?? 500, err?.code ?? 'PROJECT_DELETE_FAILED');
  } finally {
    if (deleteOp && operationRegistry) operationRegistry.finish(deleteOp.id);
  }
}

/**
 * Reconciles interrupted `.project-delete-journal/*.json` transactions idempotently on startup.
 * Safe no-op if `.project-delete-journal/` does not exist.
 */
export async function reconcilePendingProjectDeletions(workspaceRoot, { fsOps = null } = {}) {
  const readdirFn = fsOps?.readdir ?? ((d, o) => fs.readdir(d, o));
  const readFileFn = fsOps?.readFile ?? ((p, enc) => fs.readFile(p, enc));
  const renameFn = fsOps?.rename ?? ((a, b) => fs.rename(a, b));
  const rmFn = fsOps?.rm ?? ((p, o) => fs.rm(p, o));
  const lstatFn = fsOps?.lstat ?? (p => fs.lstat(p));

  const journalRoot = path.join(workspaceRoot, PROJECT_DELETE_JOURNAL_DIRNAME);
  let entries;
  try {
    entries = await readdirFn(journalRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return { scanned: 0, restored: 0, finalized: 0, errors: [] };
    return { scanned: 0, restored: 0, finalized: 0, errors: [err?.message ?? String(err)] };
  }

  const exists = async p => {
    try {
      await lstatFn(p);
      return true;
    } catch {
      return false;
    }
  };

  let scanned = 0;
  let restored = 0;
  let finalized = 0;
  const errors = [];

  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name.endsWith('.json')) continue;
    scanned++;
    const journalPath = path.join(journalRoot, name);
    try {
      const rec = JSON.parse(await readFileFn(journalPath, 'utf8'));
      const items = Array.isArray(rec.items) ? rec.items : [];

      if (rec.state === 'committed') {
        if (rec.stageDir && (await exists(rec.stageDir))) {
          await rmFn(rec.stageDir, { recursive: true, force: true });
        }
        await rmFn(journalPath, { force: true });
        finalized++;
      } else if (rec.state === 'quarantining' || rec.state === 'quarantined' || rec.state === 'rollback_failed') {
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i];
          if (!item?.quarantinePath || !item?.originalPath) continue;
          const qExists = await exists(item.quarantinePath);
          const oExists = await exists(item.originalPath);
          if (qExists && !oExists) {
            await renameFn(item.quarantinePath, item.originalPath);
          }
        }
        if (rec.stageDir && (await exists(rec.stageDir))) {
          await rmFn(rec.stageDir, { recursive: true, force: true });
        }
        await rmFn(journalPath, { force: true });
        restored++;
      } else {
        errors.push(`${name}: Unknown journal state "${rec.state}".`);
      }
    } catch (err) {
      errors.push(`${name}: ${err?.message ?? String(err)}`);
    }
  }

  await cleanupEmptyDir(journalRoot, fsOps);
  return { scanned, restored, finalized, errors };
}
