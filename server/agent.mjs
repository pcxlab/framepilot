// Agent boundary: planning is intentionally separated from media execution.
// This module provides a deterministic local planner; model adapters, sync,
// edit decision execution, rendering, and automated verification plug in later.

const ROLE_LABELS = {
  'unassigned-video': 'Unassigned video',
  'presenter-camera': 'Presenter camera',
  'screen-recording': 'Screen recording',
  'b-roll': 'B-roll',
  'other-video': 'Other video',
  'unassigned-audio': 'Unassigned audio',
  'primary-audio': 'Primary audio',
  'presenter-mic': 'Presenter mic',
  'backup-audio': 'Backup audio',
  'sync-reference': 'Sync reference',
  'other-audio': 'Other audio',
  unassigned: 'Unassigned',
  subtitle: 'Subtitle',
  data: 'Data',
  other: 'Other'
};

export function createInitialPlan(project, options = {}) {
  const sources = project.media ?? [];
  const allStreams = sources.flatMap(source =>
    (source.streams ?? []).map(stream => ({ ...stream, sourceName: source.name }))
  );
  const enabledStreams = allStreams.filter(stream => stream.enabled !== false);
  const excludedStreams = allStreams.filter(stream => stream.enabled === false);
  const video = allStreams.filter(stream => stream.type === 'video');
  const audio = allStreams.filter(stream => stream.type === 'audio');
  const other = allStreams.filter(stream => stream.type !== 'video' && stream.type !== 'audio');

  const enabledVideo = enabledStreams.filter(stream => stream.type === 'video');
  const enabledAudio = enabledStreams.filter(stream => stream.type === 'audio');
  const unassignedEnabled = enabledStreams.filter(isUnassignedRole);
  const hasPrimaryAudio = enabledAudio.some(stream => stream.role === 'primary-audio');
  const hasSyncRef = enabledAudio.some(stream => stream.role === 'sync-reference');
  const roleAssignmentComplete = enabledStreams.length > 0 && unassignedEnabled.length === 0;

  const instruction = typeof options.instruction === 'string' && options.instruction.trim()
    ? options.instruction.trim().slice(0, 2000)
    : (project.agentState?.instruction ?? '');

  const answers = project.agentState?.answers ?? {};
  const approvals = project.agentState?.approvals ?? {};
  const now = new Date().toISOString();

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
      id: 'roles',
      title: 'Assign stream roles and confirm active sources',
      status: !sources.length
        ? 'blocked'
        : roleAssignmentComplete
          ? 'complete'
          : 'needs_input',
      tool: 'inventory.roles',
      live: true,
      detail: !sources.length
        ? 'Waiting for imported media streams.'
        : roleAssignmentComplete
          ? `All ${enabledStreams.length} enabled stream(s) have explicit production roles assigned.`
          : `${unassignedEnabled.length} enabled stream(s) still need role assignment (${enabledVideo.length} video, ${enabledAudio.length} audio active).`
    },
    {
      id: 'confirm-inventory',
      title: 'Approve source inventory for planning',
      status: !sources.length
        ? 'blocked'
        : approvals['approve-inventory'] === 'approved'
          ? 'complete'
          : approvals['approve-inventory'] === 'rejected'
            ? 'needs_input'
            : roleAssignmentComplete
              ? 'awaiting_approval'
              : 'blocked',
      tool: 'user.approval',
      live: true,
      detail: approvals['approve-inventory'] === 'approved'
        ? 'Source selection and stream roles confirmed by user.'
        : approvals['approve-inventory'] === 'rejected'
          ? 'Inventory approval held — adjust roles or excluded streams and re-approve.'
          : roleAssignmentComplete
            ? 'Ready for your sign-off before synchronization and edit planning.'
            : 'Complete role assignments to unlock inventory confirmation.'
    },
    {
      id: 'sync',
      title: 'Detect synchronization relationships',
      status: !sources.length ? 'blocked' : 'unavailable',
      tool: 'sync.correlate (planned)',
      live: false,
      detail: enabledAudio.length > 1 || enabledVideo.length > 1
        ? `Multiple active streams detected (${enabledVideo.length} video, ${enabledAudio.length} audio). ${hasSyncRef ? 'Sync reference stream is designated.' : 'No sync reference stream designated yet.'} Automated waveform/timecode correlation is not yet implemented.`
        : 'Automated synchronization engine is scheduled for a future milestone.'
    },
    {
      id: 'edit',
      title: 'Compose editing decision list from instruction',
      status: !sources.length ? 'blocked' : 'unavailable',
      tool: 'agent.llm_planner (planned)',
      live: false,
      detail: instruction
        ? `Brief captured: "${instruction.slice(0, 140)}${instruction.length > 140 ? '…' : ''}". Model-backed edit decision generation is not yet connected.`
        : 'No editing instruction provided yet. Model-backed edit planning is not yet connected.'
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
  if (sources.length > 0 && unassignedEnabled.length > 0) {
    questions.push({
      id: 'q-unassigned-roles',
      prompt: `${unassignedEnabled.length} enabled stream(s) have no role assigned. Should these remain active or be excluded before planning?`,
      context: unassignedEnabled
        .slice(0, 5)
        .map(s => `${s.sourceName} #${s.streamIndex} (${s.type}: ${ROLE_LABELS[s.role] ?? s.role})`)
        .join(' · '),
      options: [
        'I will assign roles in Media Inventory',
        'Exclude unused streams manually',
        'Keep defaults as provisional'
      ],
      answer: answers['q-unassigned-roles'] ?? null
    });
  }
  if (enabledAudio.length > 1 && !hasPrimaryAudio) {
    questions.push({
      id: 'q-primary-audio',
      prompt: `There are ${enabledAudio.length} active audio streams and none is set as Primary audio. Which should anchor the mix?`,
      context: enabledAudio
        .slice(0, 5)
        .map(s => `${s.sourceName} #${s.streamIndex} (${s.sampleRate ? `${s.sampleRate} Hz` : '?'} · ${s.channels ?? '?'} ch)`)
        .join(' · '),
      options: [
        'Use presenter microphone as primary',
        'Select primary audio manually',
        'Decide during sync milestone'
      ],
      answer: answers['q-primary-audio'] ?? null
    });
  }
  if (enabledVideo.length > 1) {
    questions.push({
      id: 'q-video-layout',
      prompt: `How should the ${enabledVideo.length} active video streams be treated once the editing engine is enabled?`,
      context: enabledVideo
        .slice(0, 5)
        .map(s => `${s.sourceName} #${s.streamIndex} (${s.width ?? '?'}×${s.height ?? '?'} · ${ROLE_LABELS[s.role] ?? s.role})`)
        .join(' · '),
      options: [
        'Switch between angles dynamically',
        'Picture-in-picture (screen + presenter)',
        'Keep separate tracks for review'
      ],
      answer: answers['q-video-layout'] ?? null
    });
  }
  if (!instruction && sources.length > 0) {
    questions.push({
      id: 'q-delivery-goal',
      prompt: 'What kind of deliverable are you aiming for?',
      context: 'Used to capture intent in the project brief for when model-backed editing is connected.',
      options: [
        'YouTube long-form / tutorial (16:9)',
        'Short-form vertical cut (9:16)',
        'Clean multi-cam archival cut'
      ],
      answer: answers['q-delivery-goal'] ?? null
    });
  }

  const approvalGates = [
    {
      id: 'approve-inventory',
      title: 'Confirm source & stream inventory',
      description: roleAssignmentComplete
        ? `Confirm ${enabledVideo.length} video and ${enabledAudio.length} audio stream(s) with assigned roles before moving to sync.`
        : `Requires assigning roles to the remaining ${unassignedEnabled.length} enabled stream(s) first.`,
      status: approvals['approve-inventory'] ?? (roleAssignmentComplete ? 'pending' : 'locked'),
      canAct: sources.length > 0 && roleAssignmentComplete,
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
      id: `log-roles-${now}`,
      tool: 'roles.validate',
      status: roleAssignmentComplete ? 'ok' : sources.length ? 'warn' : 'info',
      timestamp: now,
      summary: !sources.length
        ? 'No streams available to validate yet.'
        : roleAssignmentComplete
          ? 'All enabled streams have non-default roles assigned.'
          : `${unassignedEnabled.length} enabled stream(s) remain unassigned.${hasPrimaryAudio ? '' : ' No primary audio stream designated.'}`
    },
    {
      id: `log-plan-${now}`,
      tool: 'plan.compose',
      status: 'ok',
      timestamp: now,
      summary: instruction
        ? `Deterministic local plan updated with project brief (${instruction.length} chars).`
        : 'Deterministic local readiness plan generated from current project inventory.'
    }
  ];

  const nextAction = !sources.length
    ? 'Import local media files to inspect streams and build an inventory.'
    : !roleAssignmentComplete
      ? `Assign roles to ${unassignedEnabled.length} enabled stream(s) in the Media Inventory.`
      : approvals['approve-inventory'] !== 'approved'
        ? 'Review and approve the source & stream inventory.'
        : 'Inventory confirmed. Automated sync, LLM planning, and FFmpeg rendering are upcoming milestones.';

  const summary = sources.length
    ? `Media inventory ready: ${sources.length} source(s), ${video.length} video stream(s), ${audio.length} audio stream(s), ${enabledStreams.length} enabled.${unassignedEnabled.length ? ` ${unassignedEnabled.length} enabled stream(s) need roles.` : ' All enabled streams have roles.'}`
    : 'No media imported yet. Add local files to inspect streams and start planning.';

  return {
    summary,
    nextAction,
    tasks,
    // Extended metadata for the agent-first workspace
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
      unassignedEnabled: unassignedEnabled.length,
      hasPrimaryAudio,
      hasSyncRef
    },
    questions,
    approvals: approvalGates,
    toolLog,
    capabilities: [
      { id: 'import', label: 'Local media import', status: 'live' },
      { id: 'ffprobe', label: 'FFprobe stream discovery', status: 'live' },
      { id: 'streams', label: 'Stream toggle & roles', status: 'live' },
      { id: 'planner', label: 'Deterministic planner', status: 'live' },
      { id: 'llm', label: 'Model-backed agent', status: 'planned' },
      { id: 'sync', label: 'Auto A/V sync', status: 'planned' },
      { id: 'render', label: 'FFmpeg render engine', status: 'planned' },
      { id: 'verify', label: 'Output verification', status: 'planned' }
    ]
  };
}

function isUnassignedRole(stream) {
  return !stream.role || stream.role === 'unassigned' || stream.role === 'unassigned-video' || stream.role === 'unassigned-audio';
}
