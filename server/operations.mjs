import { randomUUID } from 'node:crypto';

/**
 * Valid project-scoped operation types tracked by the in-memory operation registry.
 * Entries are ephemeral runtime locks only — never persisted into project snapshots.
 */
export const OPERATION_TYPES = [
  'upload',
  'probe',
  'sync',
  'intelligence',
  'render',
  'qa',
  'relink',
  'unlink',
  'delete_media',
  'archive_project',
  'restore_project',
  'delete_project'
];

/**
 * Creates a lightweight, project-scoped in-memory active operation registry.
 * Designed for try/finally lifecycle cleanup so entries never go stale on error, abort, or cancellation.
 */
export function createOperationRegistry() {
  /** @type {Map<string, { id: string, type: string, projectId: string, mediaIds: string[], startedAt: string, label: string | null }>} */
  const active = new Map();

  function start({ type, projectId, mediaIds = [], label = null }) {
    if (!type || typeof type !== 'string') {
      throw new Error('Operation type is required.');
    }
    if (!projectId || typeof projectId !== 'string') {
      throw new Error('Operation projectId is required.');
    }
    const id = randomUUID();
    const record = {
      id,
      type,
      projectId,
      mediaIds: Array.isArray(mediaIds)
        ? [...new Set(mediaIds.filter(m => typeof m === 'string' && m.length > 0))]
        : [],
      startedAt: new Date().toISOString(),
      label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 120) : null
    };
    active.set(id, record);
    return { ...record, mediaIds: [...record.mediaIds] };
  }

  function updateMediaIds(id, mediaIds) {
    const rec = active.get(id);
    if (!rec) return false;
    rec.mediaIds = Array.isArray(mediaIds)
      ? [...new Set(mediaIds.filter(m => typeof m === 'string' && m.length > 0))]
      : [];
    return true;
  }

  function finish(id) {
    if (!id) return false;
    return active.delete(id);
  }

  function listActive({ projectId = null } = {}) {
    const out = [];
    for (const rec of active.values()) {
      if (projectId !== null && rec.projectId !== projectId) continue;
      out.push({
        id: rec.id,
        type: rec.type,
        projectId: rec.projectId,
        mediaIds: [...rec.mediaIds],
        startedAt: rec.startedAt,
        label: rec.label
      });
    }
    return out;
  }

  function getBlockingForProject(projectId) {
    if (!projectId) return [];
    return listActive({ projectId });
  }

  /**
   * Formats a safe, path-free HTTP 409 payload for blocking operations on a project.
   */
  function buildSwitchBlockedPayload(projectId, ops = null) {
    const blocking = Array.isArray(ops) ? ops : getBlockingForProject(projectId);
    const uniqueTypes = [...new Set(blocking.map(op => op.type))];
    return {
      error: `Cannot switch projects while active operation(s) are running for the current project: ${uniqueTypes.join(', ')}. Wait for them to finish or cancel them first.`,
      code: 'PROJECT_OPERATION_ACTIVE',
      projectId,
      blockingTypes: uniqueTypes,
      activeOperations: blocking.map(op => ({
        id: op.id,
        type: op.type,
        startedAt: op.startedAt,
        ...(op.label ? { label: op.label } : {})
      }))
    };
  }

  async function run(meta, fn) {
    const rec = start(meta);
    try {
      return await fn(rec);
    } finally {
      finish(rec.id);
    }
  }

  return {
    start,
    updateMediaIds,
    finish,
    listActive,
    getBlockingForProject,
    buildSwitchBlockedPayload,
    run
  };
}
