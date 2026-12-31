import { useEffect, useMemo, useState } from 'react';

type Stream = {
  id: string; streamIndex: number; type: string; codec: string | null; codecLongName: string | null;
  profile: string | null; role: string | null; enabled: boolean; width: number | null; height: number | null;
  frameRate: string | null; nominalFrameRate: string | null; pixelFormat: string | null; bitRate: number | null;
  sampleRate: number | null; channels: number | null; channelLayout: string | null; timeBase: string | null;
  language: string | null; title: string | null; durationSeconds: number | null; startTimeSeconds: number | null;
  disposition?: { default: boolean; forced: boolean; attachedPicture: boolean };
};
type Media = { id: string; name: string; sizeBytes: number; durationSeconds: number | null; formatName: string | null; formatLongName: string | null; totalBitRate: number | null; streams: Stream[] };
type Project = { id: string; name: string; media: Media[] };
type Plan = { summary: string; nextAction: string; tasks: { id: string; title: string; status: string; detail: string }[] };
const api = async <T,>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, init);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data as T;
};
const fmtDuration = (n: number | null) => n == null ? 'Unknown duration' : `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
const fmtRate = (n: number | null) => n == null ? '—' : `${(n / 1_000_000).toFixed(2)} Mbps`;
const roles: Record<string, { value: string; label: string }[]> = {
  video: [
    { value: 'unassigned-video', label: 'Unassigned video' }, { value: 'presenter-camera', label: 'Presenter camera' },
    { value: 'screen-recording', label: 'Screen recording' }, { value: 'b-roll', label: 'B-roll / secondary video' }, { value: 'other-video', label: 'Other video' }
  ],
  audio: [
    { value: 'unassigned-audio', label: 'Unassigned audio' }, { value: 'primary-audio', label: 'Primary audio' },
    { value: 'presenter-mic', label: 'Presenter microphone' }, { value: 'backup-audio', label: 'Backup audio' },
    { value: 'sync-reference', label: 'Synchronization reference' }, { value: 'other-audio', label: 'Other audio' }
  ]
};

export default function App() {
  const [project, setProject] = useState<Project | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('Connecting to local media engine…');
  const [tab, setTab] = useState<'media' | 'agent'>('media');
  const [expanded, setExpanded] = useState<string[]>([]);
  useEffect(() => { api<Project>('/api/project').then(setProject).then(() => setMessage('Local project loaded')).catch(e => setMessage(e.message)); }, []);

  const streamCounts = useMemo(() => {
    const all = project?.media.flatMap(media => media.streams) ?? [];
    return { video: all.filter(s => s.type === 'video').length, audio: all.filter(s => s.type === 'audio').length, other: all.filter(s => !['video', 'audio'].includes(s.type)).length, enabled: all.filter(s => s.enabled).length };
  }, [project]);

  async function importFiles(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true); setMessage(`Importing ${files.length} file(s) and inspecting streams…`);
    let succeeded = 0; const failures: string[] = [];
    try {
      for (const file of Array.from(files)) {
        try {
          const media = await api<Media>('/api/media/upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: await file.arrayBuffer() });
          setProject(current => current ? { ...current, media: [...current.media, media] } : current); succeeded++;
        } catch (error) { failures.push(`${file.name}: ${(error as Error).message}`); }
      }
      setPlan(null);
      setMessage(failures.length ? `${succeeded} imported; ${failures.length} failed. ${failures.join(' | ')}` : `${succeeded} file(s) imported. All streams inspected.`);
    } finally { setBusy(false); }
  }

  async function updateStream(mediaId: string, streamId: string, patch: { enabled?: boolean; role?: string }) {
    try {
      const stream = await api<Stream>(`/api/media/${encodeURIComponent(mediaId)}/streams/${encodeURIComponent(streamId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
      setProject(current => current ? { ...current, media: current.media.map(media => media.id !== mediaId ? media : { ...media, streams: media.streams.map(item => item.id === streamId ? stream : item) }) } : current);
      setMessage(`Updated stream ${stream.streamIndex} in project.`);
    } catch (error) { setMessage((error as Error).message); }
  }

  async function createPlan() {
    setBusy(true); setTab('agent');
    try { setPlan(await api<Plan>('/api/agent/plan', { method: 'POST' })); }
    catch (error) { setMessage((error as Error).message); }
    finally { setBusy(false); }
  }

  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark">F</div><div><b>FRAMEPILOT</b><small>INTELLIGENT VIDEO EDITOR</small></div></div>
      <div className="side-label">WORKSPACE</div><button className="nav active">▣ &nbsp; Current project</button>
      <div className="side-label">WORKFLOW</div>
      <button className={`nav ${tab === 'media' ? 'selected' : ''}`} onClick={() => setTab('media')}>▤ &nbsp; Media sources</button>
      <button className={`nav ${tab === 'agent' ? 'selected' : ''}`} onClick={() => setTab('agent')}>✳ &nbsp; Editing agent</button>
      <div className="side-bottom"><span className="dot" /> LOCAL ENGINE<small>FramePilot · 0.2.0</small></div>
    </aside>
    <main className="main">
      <header><div><div className="eyebrow">PROJECT WORKSPACE</div><h1>{project?.name ?? 'Loading project…'}</h1></div><div className="status"><span className="dot" /> LOCAL</div></header>
      <section className="hero"><div><div className="eyebrow">MEDIA INTELLIGENCE · 0.2</div><h2>Understand every stream.</h2><p>Import media, inspect its streams independently and define what each stream contributes to your edit.</p><button className="primary" disabled={busy || !project?.media.length} onClick={createPlan}>✳ &nbsp; Analyse project & create plan</button></div><div className="hero-orbit"><div className="orbit-ring ring-one" /><div className="orbit-ring ring-two" /><div className="orbit-core">✳</div><span className="orbit-tag tag-a">DISCOVER</span><span className="orbit-tag tag-b">CLASSIFY</span><span className="orbit-tag tag-c">PREPARE</span></div></section>
      <div className="metrics"><div><small>MEDIA SOURCES</small><strong>{project?.media.length ?? 0}</strong></div><div><small>VIDEO STREAMS</small><strong>{streamCounts.video}</strong></div><div><small>AUDIO STREAMS</small><strong>{streamCounts.audio}</strong></div><div><small>ENABLED STREAMS</small><strong>{streamCounts.enabled}</strong></div></div>
      <div className="section-head"><div><div className="eyebrow">{tab === 'media' ? 'SOURCE MANAGEMENT' : 'AGENT ORCHESTRATION'}</div><h3>{tab === 'media' ? 'Media sources & streams' : 'Editing agent'}</h3></div>{tab === 'media' && <label className="upload">＋ Import media<input type="file" multiple accept="video/*,audio/*,.mkv,.mov,.mp4,.wav,.mp3,.m4a,.webm,.flac,.aac,.ogg" onChange={e => { void importFiles(e.target.files); e.currentTarget.value = ''; }} disabled={busy} /></label>}</div>
      {tab === 'media' ? <div className="media-list">
        {!project?.media.length ? <div className="empty"><div className="empty-icon">＋</div><h3>Bring in your source media</h3><p>Import recordings, camera footage and separate audio files. FramePilot will discover every audio, video and other stream independently.</p><label className="primary upload big">Choose media files<input type="file" multiple onChange={e => { void importFiles(e.target.files); e.currentTarget.value = ''; }} disabled={busy} /></label><small>Files are copied into this local project workspace.</small></div> : project.media.map(media => {
          const isOpen = expanded.includes(media.id);
          return <article className="media-card media-card-expanded" key={media.id}>
            <button className="media-toggle" onClick={() => setExpanded(current => isOpen ? current.filter(id => id !== media.id) : [...current, media.id])} aria-expanded={isOpen}>
              <span className="file-icon">▧</span><span className="media-info"><b>{media.name}</b><small>{media.formatLongName ?? media.formatName ?? 'Media'} · {fmtDuration(media.durationSeconds)} · {(media.sizeBytes / 1024 / 1024).toFixed(1)} MB · {media.streams.length} stream(s)</small></span><span className="good">INSPECTED</span><span className="chevron">{isOpen ? '−' : '+'}</span>
            </button>
            {isOpen && <div className="stream-table-wrap"><div className="stream-table-head"><span>STREAM</span><span>TECHNICAL DETAILS</span><span>ROLE</span><span>USE</span></div>
              {media.streams.map(stream => <div className={`stream-row ${stream.enabled ? '' : 'stream-disabled'}`} key={stream.id}>
                <div className="stream-kind"><b>{stream.type.toUpperCase()}</b><small>Index {stream.streamIndex}{stream.disposition?.default ? ' · Default' : ''}{stream.disposition?.attachedPicture ? ' · Cover art' : ''}</small></div>
                <div className="stream-specs"><b>{stream.codecLongName ?? stream.codec ?? 'Unknown codec'}{stream.profile ? ` · ${stream.profile}` : ''}</b><small>{stream.type === 'video' ? `${stream.width ?? '?'} × ${stream.height ?? '?'} · ${stream.frameRate ?? 'Unknown'} fps · ${stream.pixelFormat ?? 'pixel format n/a'} · ${fmtRate(stream.bitRate)}` : stream.type === 'audio' ? `${stream.sampleRate ? `${stream.sampleRate.toLocaleString()} Hz` : 'Unknown rate'} · ${stream.channels ?? '?'} ch · ${stream.channelLayout ?? 'layout n/a'} · ${fmtRate(stream.bitRate)}` : `Duration ${fmtDuration(stream.durationSeconds)} · ${stream.language ?? 'Language unspecified'}`}</small><small className="muted-spec">Time base: {stream.timeBase ?? '—'} · Start: {stream.startTimeSeconds ?? '—'}s{stream.language ? ` · ${stream.language}` : ''}{stream.title ? ` · ${stream.title}` : ''}</small></div>
                <div><select aria-label={`Role for stream ${stream.streamIndex}`} value={stream.role ?? (stream.type === 'video' ? 'unassigned-video' : 'unassigned-audio')} onChange={e => void updateStream(media.id, stream.id, { role: e.target.value })} disabled={!roles[stream.type]}>{(roles[stream.type] ?? [{ value: 'unassigned', label: 'Unassigned' }, { value: 'other', label: 'Other' }]).map(role => <option key={role.value} value={role.value}>{role.label}</option>)}</select></div>
                <div className="stream-use"><input type="checkbox" checked={stream.enabled} onChange={e => void updateStream(media.id, stream.id, { enabled: e.target.checked })} aria-label={`Use stream ${stream.streamIndex}`} /><span>{stream.enabled ? 'Included' : 'Excluded'}</span></div>
              </div>)}
            </div>}
          </article>;
        })}
      </div> : <div className="agent-panel">{plan ? <><div className="plan-summary"><span className="spark">✳</span><div><b>Agent analysis</b><p>{plan.summary}</p><small>Next action: {plan.nextAction}</small></div></div>{plan.tasks.map(task => <div className="task" key={task.id}><span className={`task-state ${task.status}`}>{task.status === 'complete' ? '✓' : task.status === 'needs_input' ? '!' : '·'}</span><div><b>{task.title}</b><p>{task.detail}</p></div><small>{task.status.replace('_', ' ').toUpperCase()}</small></div>)}</> : <div className="empty compact"><div className="empty-icon">✳</div><h3>Your editing agent is ready</h3><p>Import media, assign stream roles and ask the agent to prepare its first workflow plan.</p><button className="primary" disabled={!project?.media.length || busy} onClick={createPlan}>Analyse project</button></div>}</div>}
      <footer><span>{busy ? 'Working…' : message}</span><span>Media remains on this computer</span></footer>
    </main>
  </div>;
}
