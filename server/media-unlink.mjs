import {
  buildStreamToMediaLookup,
  collectEdlMediaIds,
  collectSyncMediaIds,
  scanProjectSidecars
} from './storage.mjs';
import { resolveMediaStorageMetadata } from './media-storage.mjs';

export class MediaUnlinkError extends Error {
  constructor(message, statusCode = 400, code = 'UNLINK_ERROR', details = null) {
    super(message);
    this.name = 'MediaUnlinkError';
    this.statusCode = statusCode;
    this.code = code;
    if (details) this.details = details;
  }
}

const AUTHORITATIVE_SIDECAR_TYPES = new Set([
  'executions',
  'proposals',
  'recommendations',
  'intelligence'
]);

const CRITICAL_VERIFY_WARNING_CODES = new Set([
  'sidecar_schema_unknown',
  'sidecar_invalid_json',
  'sidecar_read_error',
  'sidecar_stat_error',
  'sidecar_too_large'
]);

/**
 * Inspects all current-project authoritative references (EDL, sync state, and known sidecars)
 * that would block safely unlinking `mediaId` without rewriting ambiguous persisted state.
 * Strictly read-only — never mutates project snapshots, sidecars, or physical files.
 */
export async function findCurrentProjectBlockingReferences({
  project,
  mediaId,
  workspaceRoot,
  platform = process.platform,
  fsOps = null
}) {
  const blocking = [];
  const warnings = [];

  // 1. Current-project EDL segments
  const edlMediaIds = collectEdlMediaIds(project);
  if (edlMediaIds.has(mediaId)) {
    blocking.push({
      source: 'edl',
      lifecycleState: 'active',
      evidenceField: 'edl.segments',
      detail: 'Referenced by one or more EDL timeline segments in this project.'
    });
  }

  // 2. Current-project synchronization state (referenceStreamId + results Record)
  const streamToMedia = buildStreamToMediaLookup(project);
  const syncMediaIds = collectSyncMediaIds(project, streamToMedia);
  if (syncMediaIds.has(mediaId)) {
    blocking.push({
      source: 'sync',
      lifecycleState: 'active',
      evidenceField: 'sync',
      detail: 'Referenced by this project’s synchronization state (reference stream or sync results).'
    });
  }

  // 3. Current-project sidecars (schema-grounded, read-only)
  const sidecarResult = await scanProjectSidecars({
    projects: [{ id: project.id, raw: project }],
    workspaceRoot,
    platform,
    fsOps
  });

  for (const w of sidecarResult.warnings) {
    if (CRITICAL_VERIFY_WARNING_CODES.has(w.code)) {
      const isAuthoritativeFile =
        typeof w.path === 'string' &&
        (w.path.endsWith('/proposals.json') ||
          w.path.endsWith('/executions.json') ||
          w.path.endsWith('/intelligence.json'));
      if (isAuthoritativeFile) {
        blocking.push({
          source: 'sidecar_unverified',
          lifecycleState: 'unknown',
          evidenceField: w.path,
          detail: `Could not verify sidecar references (${w.code}): ${w.message}`
        });
      } else {
        warnings.push({ code: w.code, message: w.message, path: w.path });
      }
    }
  }

  for (const sref of sidecarResult.sidecarReferences) {
    if (sref.projectId !== project.id) continue;
    if (sref.referenceKind !== 'source_media') continue;
    if (sref.mediaId !== mediaId) continue;

    const isBlocking =
      (sref.sidecarType === 'executions' && sref.lifecycleState === 'active') ||
      (sref.sidecarType === 'proposals' && sref.lifecycleState === 'pending') ||
      (sref.sidecarType === 'recommendations' && sref.lifecycleState === 'pending') ||
      (sref.sidecarType === 'intelligence' && sref.lifecycleState === 'completed');

    if (isBlocking && AUTHORITATIVE_SIDECAR_TYPES.has(sref.sidecarType)) {
      blocking.push({
        source: sref.sidecarType,
        lifecycleState: sref.lifecycleState,
        evidenceField: sref.evidenceField,
        detail: `Referenced by ${sref.sidecarType} sidecar (${sref.lifecycleState}: ${sref.evidenceField}).`
      });
    } else {
      warnings.push({
        code: 'historical_sidecar_reference',
        source: sref.sidecarType,
        lifecycleState: sref.lifecycleState,
        evidenceField: sref.evidenceField,
        message: `Retained ${sref.lifecycleState} reference in ${sref.sidecarType} (${sref.evidenceField}).`
      });
    }
  }

  return { blocking, warnings };
}

/**
 * Safely unlinks a single media record from ONE project snapshot without touching:
 * - any physical file (managed or external),
 * - any other project snapshot or sidecar,
 * - EDL, sync, deliverables, or unrelated media records.
 */
export async function unlinkProjectMedia({
  projectId,
  mediaId,
  workspaceRoot,
  loadTargetProject,
  saveTargetProject,
  operationRegistry = null,
  platform = process.platform,
  fsOps = null
}) {
  if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
    throw new MediaUnlinkError('A valid projectId is required.', 400, 'INVALID_PROJECT_ID');
  }
  if (!mediaId || typeof mediaId !== 'string' || !mediaId.trim()) {
    throw new MediaUnlinkError('A valid mediaId is required.', 400, 'INVALID_MEDIA_ID');
  }

  // Reject if another active operation is already running on this project before starting unlink
  if (operationRegistry) {
    const existingOps = operationRegistry.getBlockingForProject(projectId);
    if (existingOps.length > 0) {
      const types = [...new Set(existingOps.map(o => o.type))];
      throw new MediaUnlinkError(
        `Cannot remove media while active operation(s) are running for this project: ${types.join(', ')}.`,
        409,
        'MEDIA_OPERATION_ACTIVE',
        { blockingTypes: types }
      );
    }
  }

  const unlinkOp = operationRegistry
    ? operationRegistry.start({
        type: 'unlink',
        projectId,
        mediaIds: [mediaId],
        label: 'unlink'
      })
    : null;

  try {
    const currentProject = await loadTargetProject(projectId);
    if (!currentProject) {
      throw new MediaUnlinkError('Project not found.', 404, 'PROJECT_NOT_FOUND');
    }

    const mediaList = Array.isArray(currentProject.media) ? currentProject.media : [];
    const targetMedia = mediaList.find(m => m && m.id === mediaId);
    if (!targetMedia) {
      throw new MediaUnlinkError('Media record not found in this project.', 404, 'MEDIA_NOT_FOUND');
    }

    // Re-check all current-project authoritative references immediately prior to mutation
    const { blocking, warnings } = await findCurrentProjectBlockingReferences({
      project: currentProject,
      mediaId,
      workspaceRoot,
      platform,
      fsOps
    });

    if (blocking.length > 0) {
      const sources = [...new Set(blocking.map(b => b.source))];
      throw new MediaUnlinkError(
        `Cannot remove media from project because it is still referenced by: ${sources.join(', ')}.`,
        409,
        'MEDIA_REFERENCED',
        { projectId, mediaId, blockingReferences: blocking }
      );
    }

    const storageMeta = resolveMediaStorageMetadata(targetMedia, {
      projectId,
      workspaceRoot,
      platform
    });

    // Re-load right before atomic record update and confirm media still exists
    const latestProject = await loadTargetProject(projectId);
    if (!latestProject) {
      throw new MediaUnlinkError('Project no longer exists.', 404, 'PROJECT_NOT_FOUND');
    }
    const latestList = Array.isArray(latestProject.media) ? latestProject.media : [];
    if (!latestList.some(m => m && m.id === mediaId)) {
      throw new MediaUnlinkError('Media record no longer exists in this project.', 404, 'MEDIA_NOT_FOUND');
    }

    const nextMediaList = latestList.filter(m => m && m.id !== mediaId);
    await saveTargetProject(projectId, latestProject, nextMediaList);

    return {
      projectId,
      mediaId,
      removed: true,
      physicalFileRetained: true,
      ownership: storageMeta.ownership,
      kind: storageMeta.kind,
      warnings,
      media: nextMediaList
    };
  } catch (err) {
    if (err instanceof MediaUnlinkError) throw err;
    throw new MediaUnlinkError(
      err?.message || 'Failed to remove media record from project.',
      err?.statusCode ?? 500,
      err?.code ?? 'UNLINK_FAILED'
    );
  } finally {
    if (unlinkOp && operationRegistry) {
      operationRegistry.finish(unlinkOp.id);
    }
  }
}
