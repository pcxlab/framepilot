// Agent boundary: planning is intentionally separated from media execution.
// This module provides a deterministic local planner; model adapters, sync,
// edit decision execution, rendering, and automated verification plug in later.

import {
  CATEGORY_LABELS,
  PRODUCTION_CATEGORIES,
  migrateProjectClassification,
  summarizeProductionSources
} from './classification.mjs';

export function createInitialPlan(project, options = {}) {
  // Ensure legacy projects passed directly to the planner are normalized first.
  const cloned = structuredClone(project ?? { media: [] });
  migrateProjectClassification(cloned);

  const sources = cloned.media ?? [];
  const allStreams = sources.flatMap(source =>
    (source.streams ?? []).map(stream => ({ ...stream, sourceName: source.name }))
  );
  const enabledStreams = allStreams.filter(stream => stream.enabled !== false);
  const excludedStreams = allStreams.filter(stream => stream.enabled === false);
  const video = allStreams.filter(stream => stream.type === 'video');
  const audio = allStreams.filter(stream => stream.type === 'audio');
  const other = allStreams.filter(stream => stream.type !== 'video' && stream.type !== 'audio');

  const enabledEligible = enabledStreams.filter(s => s.type === 'audio' || s.type === 'video');
  const unclassifiedEnabled = enabledEligible.filter(s => s.category === null);

  const summaryInfo = summarizeProductionSources(cloned);
  const { categories, categoriesMissingPrimary, syncReference, classificationReady } = summaryInfo;

  const instruction = typeof options.instruction === 'string' && options.instruction.trim()
    ? options.instruction.trim().slice(0, 2000)
    : (cloned.agentState?.instruction ?? '');

  const answers = cloned.agentState?.answers ?? {};
  const approvals = cloned.agentState?.approvals ?? {};
  const now = new Date().toISOString();

  const categorySummaryLine = PRODUCTION_CATEGORIES.map(cat => {
    const info = categories[cat];
    if (info.total === 0) return `${CATEGORY_LABELS[cat]}: none`;
    const primaryLabel = info.primary
      ? `Primary=${displayRef(info.primary)}`
      : 'no Primary';
    return `${CATEGORY_LABELS[cat]}: ${info.total} (${primaryLabel}, ${info.secondaryCount} Secondary)`;
  }).join(' · ');

  const needsClassificationInput = sources.length > 0 && !classificationReady;

  const syncState = cloned.sync;
  const syncResults = syncState?.results ? Object.values(syncState.results) : [];
  const syncHasRun = Boolean(syncState?.lastRunAt && syncResults.length > 0);
  const syncedCount = syncResults.filter(r => r.status === 'reference' || r.status === 'synchronized').length;
  const syncReviewCount = syncResults.filter(r => r.status === 'needs_review').length;
  const syncMissingCount = syncResults.filter(r => r.status === 'not_synchronized').length;
  const syncTaskStatus = !sources.length
    ? 'blocked'
    : !syncHasRun
      ? 'needs_input'
      : syncState.stale || syncReviewCount > 0 || syncMissingCount > 0
        ? 'needs_input'
        : 'complete';

  const edlState = cloned.edl;
  const edlStatus = !sources.length
    ? 'blocked'
    : !edlState
      ? 'needs_input'
      : edlState.stale || edlState.approval?.status !== 'approved'
        ? 'awaiting_approval'
        : 'complete';

  const tasks = [
    {
      id: 'inspect',
      title: 'Inspect imported media and all streams',
      status: sources.length > 0 ? 'complete' : 'needs_input',
      tool: 'ffprobe.inspect',
      live: true,
      detail: sources.length > 0
        ? `${sources.length} source(s) probed locally: ${video.length} video, ${audio.length} audio, ${other.length} other (${enabledStreams.length} enabled, ${excludedStreams.length} excluded).`
        : 'No local media files imported yet. Add video or audio sources to begin inspection.'
    },
    {
      id: 'classify',
      title: 'Classify streams into Audio, Screen and Presenter',
      status: !sources.length
        ? 'blocked'
        : classificationReady
          ? 'complete'
          : 'needs_input',
      tool: 'inventory.classify',
      live: true,
      detail: !sources.length
        ? 'Waiting for imported media streams.'
        : classificationReady
          ? `All active audio/video streams are classified with a single Primary per active category. ${categorySummaryLine}.`
          : [
              unclassifiedEnabled.length > 0
                ? `${unclassifiedEnabled.length} enabled stream(s) still unclassified.`
                : null,
              categoriesMissingPrimary.length > 0
                ? `Missing Primary in: ${categoriesMissingPrimary.map(c => CATEGORY_LABELS[c]).join(', ')}.`
                : null,
              categorySummaryLine
            ].filter(Boolean).join(' ')
    },
    {
      id: 'confirm-inventory',
      title: 'Approve production source configuration',
      status: !sources.length
        ? 'blocked'
        : approvals['approve-inventory'] === 'approved'
          ? 'complete'
          : approvals['approve-inventory'] === 'rejected'
            ? 'needs_input'
            : classificationReady
              ? 'awaiting_approval'
              : 'blocked',
      tool: 'user.approval',
      live: true,
      detail: approvals['approve-inventory'] === 'approved'
        ? 'Production source categories, priorities, and active streams confirmed by user.'
        : approvals['approve-inventory'] === 'rejected'
          ? 'Source configuration held — adjust categories, priorities, or excluded streams and re-approve.'
          : classificationReady
            ? 'Ready for your sign-off before synchronization and edit planning.'
            : 'Complete stream classification and category priorities to unlock confirmation.'
    },
    {
      id: 'sync',
      title: 'Synchronize sources onto common timeline',
      status: syncTaskStatus,
      tool: 'sync.correlate',
      live: true,
      detail: !sources.length
        ? 'Import media sources before running synchronization.'
        : !syncHasRun
          ? syncReference
            ? `Sync reference designated: ${displayRef(syncReference)}. Run synchronization to compute relative offsets.`
            : 'Synchronization has not been run yet. Open Synchronization to run waveform & timestamp alignment.'
          : `${syncedCount}/${syncResults.length} aligned${syncReviewCount ? `, ${syncReviewCount} needs review` : ''}${syncMissingCount ? `, ${syncMissingCount} not synchronized` : ''}${syncState.stale ? ' (stale — recalculate after source/reference change).' : '.'}`
    },
    {
      id: 'edit',
      title: 'Generate & review Editing Decision List (EDL)',
      status: edlStatus,
      tool: 'edl.plan',
      live: true,
      detail: !sources.length
        ? 'Import media before generating an EDL.'
        : !edlState
          ? 'No EDL generated yet. Open EDL Plan to build a deterministic, reviewable timeline plan (LLM adapter not connected).'
          : `EDL v${edlState.version}: ${edlState.segments?.length ?? 0} segment(s), approval ${edlState.approval?.status ?? 'pending'}${edlState.stale ? ' (stale — regenerate)' : ''}. Deterministic local planner.`
    },
    {
      id: 'render',
      title: 'Render deliverable and run output verification',
      status: 'unavailable',
      tool: 'ffmpeg.render (planned)',
      live: false,
      detail: 'Deterministic FFmpeg rendering and automated A/V verification are planned for a later milestone.'
    }
  ];

  const questions = [];
  if (sources.length > 0 && unclassifiedEnabled.length > 0) {
    questions.push({
      id: 'q-unclassified-streams',
      prompt: `${unclassifiedEnabled.length} enabled stream(s) have no production category assigned. Should they be classified into Audio, Screen, or Presenter, or excluded?`,
      context: unclassifiedEnabled
        .slice(0, 5)
        .map(s => `${s.sourceName} #${s.streamIndex} (${s.type})`)
        .join(' · '),
      options: [
        'Classify in Media Inventory',
        'Exclude unused streams',
        'Leave unclassified for now'
      ],
      answer: answers['q-unclassified-streams'] ?? null
    });
  }

  for (const cat of categoriesMissingPrimary) {
    questions.push({
      id: `q-missing-primary-${cat}`,
      prompt: `${CATEGORY_LABELS[cat]} has ${categories[cat].enabled} active stream(s) but no Primary source selected.`,
      context: categories[cat].secondaries.slice(0, 4).map(displayRef).join(' · '),
      options: [
        `Select a Primary ${CATEGORY_LABELS[cat]} source`,
        'Decide before synchronization'
      ],
      answer: answers[`q-missing-primary-${cat}`] ?? null
    });
  }

  if (categories.screen.enabled > 0 && categories.presenter.enabled > 0) {
    questions.push({
      id: 'q-visual-priority',
      prompt: `Both Screen (${categories.screen.enabled}) and Presenter (${categories.presenter.enabled}) sources are active. How should the agent balance them once editing is implemented?`,
      context: `Screen Primary: ${categories.screen.primary ? displayRef(categories.screen.primary) : 'unset'} · Presenter Primary: ${categories.presenter.primary ? displayRef(categories.presenter.primary) : 'unset'}`,
      options: [
        'Screen primary with Presenter PiP',
        'Switch between Screen and Presenter',
        'Review cuts manually first'
      ],
      answer: answers['q-visual-priority'] ?? null
    });
  }

  if (sources.length > 1 && !syncReference) {
    questions.push({
      id: 'q-sync-reference',
      prompt: 'Optional: Do you want to designate a sync-reference stream across your sources?',
      context: 'Sync reference is independent of Primary priority. Automated sync is not yet implemented.',
      options: [
        'Designate a stream manually in Media Inventory',
        'No sync reference needed right now'
      ],
      answer: answers['q-sync-reference'] ?? null
    });
  }

  const approvalGates = [
    {
      id: 'approve-inventory',
      title: 'Confirm production source configuration',
      description: classificationReady
        ? `Confirm ${categories.audio.enabled} Audio, ${categories.screen.enabled} Screen, and ${categories.presenter.enabled} Presenter active stream(s).`
        : needsClassificationInput
          ? 'Classify active streams and ensure each active category has a Primary source first.'
          : 'Import media to configure production sources.',
      status: approvals['approve-inventory'] ?? (classificationReady ? 'pending' : 'locked'),
      canAct: sources.length > 0 && classificationReady,
      live: true
    },
    {
      id: 'approve-render',
      title: 'Approve final render execution',
      description: 'Will gate local FFmpeg export once edit decision generation and rendering are implemented.',
      status: 'unavailable',
      canAct: false,
      live: false
    }
  ];

  const toolLog = [
    {
      id: `log-scan-${now}`,
      tool: 'inventory.scan',
      status: 'ok',
      timestamp: now,
      summary: `Scanned ${sources.length} source(s) and ${allStreams.length} stream(s) (${enabledStreams.length} enabled, ${excludedStreams.length} excluded).`
    },
    {
      id: `log-classify-${now}`,
      tool: 'inventory.classify',
      status: classificationReady ? 'ok' : sources.length ? 'warn' : 'info',
      timestamp: now,
      summary: !sources.length
        ? 'No streams available to classify yet.'
        : classificationReady
          ? `Production classification ready — ${categorySummaryLine}.`
          : `${unclassifiedEnabled.length} unclassified enabled stream(s). ${categoriesMissingPrimary.length ? `Missing Primary in ${categoriesMissingPrimary.map(c => CATEGORY_LABELS[c]).join(', ')}.` : ''}`.trim()
    },
    {
      id: `log-sync-${now}`,
      tool: 'sync.status',
      status: syncHasRun ? (syncReviewCount || syncMissingCount || syncState.stale ? 'warn' : 'ok') : 'info',
      timestamp: now,
      summary: syncHasRun
        ? `Last sync: ${syncedCount}/${syncResults.length} aligned, ${syncReviewCount} needs review, ${syncMissingCount} not synchronized${syncState.stale ? ' (stale)' : ''}.`
        : syncReference
          ? `Sync reference designated: ${displayRef(syncReference)}. Synchronization has not been run yet.`
          : 'No sync reference designated (falls back to Primary Audio, then Primary Video). Synchronization has not been run yet.'
    },
    {
      id: `log-plan-${now}`,
      tool: 'plan.compose',
      status: 'ok',
      timestamp: now,
      summary: instruction
        ? `Deterministic local plan updated with project brief (${instruction.length} chars).`
        : 'Deterministic local readiness plan generated from current production sources.'
    }
  ];

  const nextAction = !sources.length
    ? 'Import local media files to inspect streams and classify production sources.'
    : unclassifiedEnabled.length > 0
      ? `Classify ${unclassifiedEnabled.length} enabled stream(s) into Audio, Screen, or Presenter.`
      : categoriesMissingPrimary.length > 0
        ? `Select a Primary source for: ${categoriesMissingPrimary.map(c => CATEGORY_LABELS[c]).join(', ')}.`
        : approvals['approve-inventory'] !== 'approved'
          ? 'Review and approve the production source configuration.'
          : 'Sources confirmed. Synchronization, LLM planning, and FFmpeg rendering are upcoming milestones.';

  const summary = sources.length
    ? `Sources ready: ${sources.length} file(s) · Audio ${categories.audio.enabled}, Screen ${categories.screen.enabled}, Presenter ${categories.presenter.enabled}${unclassifiedEnabled.length ? ` · ${unclassifiedEnabled.length} unclassified` : ''}${syncReference ? ` · Sync ref set` : ''}.`
    : 'No media imported yet. Add local files to inspect streams and start planning.';

  return {
    summary,
    nextAction,
    tasks,
    generatedAt: now,
    mode: 'deterministic-local',
    instruction,
    stats: {
      sources: sources.length,
      totalStreams: allStreams.length,
      enabledStreams: enabledStreams.length,
      excludedStreams: excludedStreams.length,
      videoStreams: video.length,
      audioStreams: audio.length,
      otherStreams: other.length,
      unclassifiedEnabled: unclassifiedEnabled.length,
      audioCategoryCount: categories.audio.enabled,
      screenCategoryCount: categories.screen.enabled,
      presenterCategoryCount: categories.presenter.enabled,
      hasSyncRef: Boolean(syncReference),
      syncReference
    },
    productionSummary: summaryInfo,
    questions,
    approvals: approvalGates,
    toolLog,
    capabilities: [
      { id: 'import', label: 'Local media import', status: 'live' },
      { id: 'ffprobe', label: 'FFprobe stream discovery', status: 'live' },
      { id: 'classify', label: 'Source categories & priority', status: 'live' },
      { id: 'syncref', label: 'Sync ref selection', status: 'live' },
      { id: 'sync', label: 'Waveform & timestamp sync', status: 'live' },
      { id: 'edl', label: 'Deterministic EDL planner', status: 'live' },
      { id: 'planner', label: 'Agent orchestration plan', status: 'live' },
      { id: 'llm', label: 'Model-backed LLM adapter', status: 'planned' },
      { id: 'render', label: 'FFmpeg render engine', status: 'planned' },
      { id: 'verify', label: 'Output verification', status: 'planned' }
    ]
  };
}

function displayRef(ref) {
  const label = ref.sourceLabel ? ` (${ref.sourceLabel})` : '';
  return `${ref.mediaName} #${ref.streamIndex}${label}`;
}
