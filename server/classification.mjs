export const PRODUCTION_CATEGORIES = ['audio', 'screen', 'presenter'];
export const SOURCE_PRIORITIES = ['primary', 'secondary'];

export const CATEGORY_LABELS = {
  audio: 'Audio',
  screen: 'Screen',
  presenter: 'Presenter'
};

export function allowedCategoriesForStreamType(type) {
  if (type === 'audio') return ['audio'];
  if (type === 'video') return ['screen', 'presenter'];
  return [];
}

/**
 * Maps legacy generic stream roles into the production classification model.
 * Synchronization remains independent of category and priority.
 */
export function migrateLegacyRole(role, streamType) {
  switch (role) {
    case 'primary-audio':
      return streamType === 'audio'
        ? { category: 'audio', priority: 'primary', syncReference: false }
        : { category: null, priority: null, syncReference: false };
    case 'presenter-mic':
    case 'backup-audio':
    case 'other-audio':
      return streamType === 'audio'
        ? { category: 'audio', priority: 'secondary', syncReference: false }
        : { category: null, priority: null, syncReference: false };
    case 'sync-reference':
      // Keep sync independent of production category/priority.
      return { category: null, priority: null, syncReference: true };
    case 'screen-recording':
      return streamType === 'video'
        ? { category: 'screen', priority: 'primary', syncReference: false }
        : { category: null, priority: null, syncReference: false };
    case 'presenter-camera':
      return streamType === 'video'
        ? { category: 'presenter', priority: 'primary', syncReference: false }
        : { category: null, priority: null, syncReference: false };
    case 'b-roll':
      return streamType === 'video'
        ? { category: 'presenter', priority: 'secondary', syncReference: false }
        : { category: null, priority: null, syncReference: false };
    case 'other-video':
    case 'unassigned-video':
    case 'unassigned-audio':
    case 'unassigned':
    case 'subtitle':
    case 'data':
    case 'other':
    default:
      return { category: null, priority: null, syncReference: false };
  }
}

export function createDefaultStreamClassification() {
  return {
    category: null,
    priority: null,
    syncReference: false,
    sourceLabel: null
  };
}

/**
 * Migrates a project in-memory (idempotently) to the production classification model.
 * Enforces invariants:
 * - At most one Primary per category (additional Primaries demote to Secondary).
 * - At most one Sync Reference stream across the project.
 * - Priority is null whenever category is null.
 * - Legacy role values are preserved in `legacyRole` for traceability.
 *
 * Returns `{ project, migrated }` where `migrated` is true if any field changed.
 */
export function migrateProjectClassification(project) {
  let migrated = false;
  const seenPrimary = new Set();
  let seenSyncRef = false;

  for (const media of project.media ?? []) {
    for (const stream of media.streams ?? []) {
      const hasNewShape =
        Object.prototype.hasOwnProperty.call(stream, 'category') &&
        Object.prototype.hasOwnProperty.call(stream, 'priority') &&
        Object.prototype.hasOwnProperty.call(stream, 'syncReference');

      if (!hasNewShape) {
        const mapped = migrateLegacyRole(stream.role, stream.type);
        if (stream.role && !stream.legacyRole) {
          stream.legacyRole = stream.role;
        }
        stream.category = mapped.category;
        stream.priority = mapped.priority;
        stream.syncReference = mapped.syncReference;
        if (!Object.prototype.hasOwnProperty.call(stream, 'sourceLabel')) {
          stream.sourceLabel = null;
        }
        migrated = true;
      } else {
        if (!Object.prototype.hasOwnProperty.call(stream, 'sourceLabel')) {
          stream.sourceLabel = null;
          migrated = true;
        }
      }

      // Sanitize category against stream type
      const allowed = allowedCategoriesForStreamType(stream.type);
      if (stream.category !== null && !allowed.includes(stream.category)) {
        stream.category = null;
        stream.priority = null;
        migrated = true;
      }

      // Sanitize priority invariant
      if (stream.category === null) {
        if (stream.priority !== null) {
          stream.priority = null;
          migrated = true;
        }
      } else if (stream.priority !== 'primary' && stream.priority !== 'secondary') {
        stream.priority = seenPrimary.has(stream.category) ? 'secondary' : 'primary';
        migrated = true;
      }

      // Enforce single Primary per category
      if (stream.category !== null && stream.priority === 'primary') {
        if (seenPrimary.has(stream.category)) {
          stream.priority = 'secondary';
          migrated = true;
        } else {
          seenPrimary.add(stream.category);
        }
      }

      // Enforce single optional Sync Reference independently of category/priority
      stream.syncReference = Boolean(stream.syncReference);
      if (stream.syncReference) {
        if ((stream.type !== 'audio' && stream.type !== 'video') || seenSyncRef) {
          stream.syncReference = false;
          migrated = true;
        } else {
          seenSyncRef = true;
        }
      }
    }
  }

  return { project, migrated };
}

/**
 * Applies a partial update (`enabled`, `category`, `priority`, `syncReference`, `sourceLabel`)
 * to a target stream while enforcing single-Primary-per-category and single-Sync-Reference rules.
 * Returns the updated target stream and any other streams modified by automatic demotion/clearing.
 */
export function applyStreamClassificationPatch(project, targetStream, patch) {
  const changed = new Set();

  if (typeof patch.enabled === 'boolean') {
    targetStream.enabled = patch.enabled;
    changed.add(targetStream);
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'sourceLabel')) {
    if (patch.sourceLabel === null || patch.sourceLabel === '') {
      targetStream.sourceLabel = null;
    } else if (typeof patch.sourceLabel === 'string') {
      const cleaned = patch.sourceLabel.trim().slice(0, 60);
      targetStream.sourceLabel = cleaned || null;
    } else {
      throw new Error('Source label must be a string or null.');
    }
    changed.add(targetStream);
  }

  const nextCategoryProvided = Object.prototype.hasOwnProperty.call(patch, 'category');
  const nextPriorityProvided = Object.prototype.hasOwnProperty.call(patch, 'priority');

  if (nextCategoryProvided) {
    const nextCategory = patch.category;
    if (nextCategory !== null && !PRODUCTION_CATEGORIES.includes(nextCategory)) {
      throw new Error('Invalid production category. Expected audio, screen, presenter, or null.');
    }
    if (nextCategory !== null) {
      const allowed = allowedCategoriesForStreamType(targetStream.type);
      if (!allowed.includes(nextCategory)) {
        throw new Error(
          `Category "${nextCategory}" is not valid for a ${targetStream.type} stream.`
        );
      }
    }
    targetStream.category = nextCategory;
    if (nextCategory === null) {
      targetStream.priority = null;
    } else if (!nextPriorityProvided) {
      // Auto-select Primary if this category has no Primary yet; otherwise Secondary.
      const hasOtherPrimary = findAllStreams(project).some(
        s => s.id !== targetStream.id && s.category === nextCategory && s.priority === 'primary'
      );
      targetStream.priority = hasOtherPrimary ? 'secondary' : 'primary';
    }
    changed.add(targetStream);
  }

  if (nextPriorityProvided) {
    const nextPriority = patch.priority;
    if (nextPriority !== null && !SOURCE_PRIORITIES.includes(nextPriority)) {
      throw new Error('Invalid source priority. Expected primary, secondary, or null.');
    }
    if (targetStream.category === null && nextPriority !== null) {
      throw new Error('Assign a production category before setting priority.');
    }
    targetStream.priority = targetStream.category === null ? null : nextPriority;
    changed.add(targetStream);
  }

  // Enforce single Primary per category by automatically demoting any previous Primary to Secondary.
  if (targetStream.category !== null && targetStream.priority === 'primary') {
    for (const other of findAllStreams(project)) {
      if (
        other.id !== targetStream.id &&
        other.category === targetStream.category &&
        other.priority === 'primary'
      ) {
        other.priority = 'secondary';
        changed.add(other);
      }
    }
  }

  // Synchronization reference is independent of category and priority.
  if (typeof patch.syncReference === 'boolean') {
    if (patch.syncReference) {
      if (targetStream.type !== 'audio' && targetStream.type !== 'video') {
        throw new Error('Only audio or video streams can be designated as the sync reference.');
      }
      for (const other of findAllStreams(project)) {
        if (other.id !== targetStream.id && other.syncReference) {
          other.syncReference = false;
          changed.add(other);
        }
      }
    }
    targetStream.syncReference = patch.syncReference;
    changed.add(targetStream);
  }

  return {
    stream: targetStream,
    changedStreams: Array.from(changed)
  };
}

/**
 * Computes structured production summary across Audio, Screen, Presenter, and Sync Reference.
 */
export function summarizeProductionSources(project) {
  const entries = (project?.media ?? []).flatMap(media =>
    (media.streams ?? []).map(stream => ({
      mediaId: media.id,
      mediaName: media.name,
      stream
    }))
  );

  const byCategory = {};
  for (const cat of PRODUCTION_CATEGORIES) {
    const matching = entries.filter(e => e.stream.category === cat);
    const enabled = matching.filter(e => e.stream.enabled !== false);
    const primary = matching.find(e => e.stream.priority === 'primary') ?? null;
    const secondaries = matching.filter(e => e.stream.priority === 'secondary');
    byCategory[cat] = {
      total: matching.length,
      enabled: enabled.length,
      primaryCount: matching.filter(e => e.stream.priority === 'primary').length,
      secondaryCount: secondaries.length,
      primary: primary ? formatRef(primary) : null,
      secondaries: secondaries.map(formatRef)
    };
  }

  const eligible = entries.filter(e => e.stream.type === 'audio' || e.stream.type === 'video');
  const unclassifiedEnabled = eligible.filter(
    e => e.stream.enabled !== false && e.stream.category === null
  );
  const categoriesMissingPrimary = PRODUCTION_CATEGORIES.filter(
    cat => byCategory[cat].enabled > 0 && byCategory[cat].primaryCount === 0
  );
  const syncEntry = eligible.find(e => Boolean(e.stream.syncReference)) ?? null;

  return {
    categories: byCategory,
    unclassifiedEnabled: unclassifiedEnabled.length,
    categoriesMissingPrimary,
    syncReference: syncEntry ? formatRef(syncEntry) : null,
    classificationReady:
      entries.some(e => e.stream.enabled !== false) &&
      unclassifiedEnabled.length === 0 &&
      categoriesMissingPrimary.length === 0
  };
}

function findAllStreams(project) {
  return (project?.media ?? []).flatMap(media => media.streams ?? []);
}

function formatRef(entry) {
  return {
    mediaId: entry.mediaId,
    mediaName: entry.mediaName,
    streamId: entry.stream.id,
    streamIndex: entry.stream.streamIndex,
    type: entry.stream.type,
    enabled: entry.stream.enabled !== false,
    category: entry.stream.category ?? null,
    priority: entry.stream.priority ?? null,
    sourceLabel: entry.stream.sourceLabel ?? null,
    syncReference: Boolean(entry.stream.syncReference)
  };
}
