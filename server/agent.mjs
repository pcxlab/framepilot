// Agent boundary: planning is intentionally separated from media execution.
// The first cut provides a deterministic local planner; model adapters can be added independently.
export function createInitialPlan(project) {
  const sources = project.media ?? [];
  const streamCount = sources.reduce((total, source) => total + (source.streams?.length ?? 0), 0);
  const audio = sources.flatMap(source => source.streams ?? []).filter(stream => stream.type === 'audio').length;
  const video = sources.flatMap(source => source.streams ?? []).filter(stream => stream.type === 'video').length;
  const tasks = [
    { id: 'inspect', title: 'Inspect imported media and all streams', status: 'complete', detail: `${sources.length} source(s), ${streamCount} stream(s) detected.` },
    { id: 'roles', title: 'Assign stream roles', status: 'needs_input', detail: 'Choose presenter, screen, primary audio and backup sources. No vendor-specific assumptions.' },
    { id: 'sync', title: 'Find synchronization relationships', status: 'blocked', detail: 'Synchronization requires shared audio, visual events, timecode, timestamps or manual reference points.' },
    { id: 'edit', title: 'Create an editing directive', status: 'blocked', detail: 'The agent will plan edits after source roles and synchronization are confirmed.' },
    { id: 'render', title: 'Render and verify output', status: 'blocked', detail: 'Rendering and quality checks will be executed by deterministic media tools.' }
  ];
  return { summary: `Media inventory complete: ${sources.length} source(s), ${video} video stream(s), ${audio} audio stream(s).`, tasks, nextAction: sources.length ? 'Assign stream roles before synchronization.' : 'Import media to begin.' };
}
