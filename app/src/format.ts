import type { Project, Stream } from './types';

export const STREAM_ROLES: Record<string, { value: string; label: string }[]> = {
  video: [
    { value: 'unassigned-video', label: 'Unassigned video' },
    { value: 'presenter-camera', label: 'Presenter camera' },
    { value: 'screen-recording', label: 'Screen recording' },
    { value: 'b-roll', label: 'B-roll / secondary' },
    { value: 'other-video', label: 'Other video' }
  ],
  audio: [
    { value: 'unassigned-audio', label: 'Unassigned audio' },
    { value: 'primary-audio', label: 'Primary audio' },
    { value: 'presenter-mic', label: 'Presenter microphone' },
    { value: 'backup-audio', label: 'Backup audio' },
    { value: 'sync-reference', label: 'Sync reference' },
    { value: 'other-audio', label: 'Other audio' }
  ],
  other: [
    { value: 'unassigned', label: 'Unassigned' },
    { value: 'subtitle', label: 'Subtitle' },
    { value: 'data', label: 'Data' },
    { value: 'other', label: 'Other' }
  ]
};

export function roleLabel(role: string | null | undefined): string {
  if (!role) return 'Unassigned';
  for (const list of Object.values(STREAM_ROLES)) {
    const found = list.find(item => item.value === role);
    if (found) return found.label;
  }
  return role;
}

export function isUnassignedRole(role: string | null | undefined): boolean {
  return !role || role === 'unassigned' || role === 'unassigned-video' || role === 'unassigned-audio';
}

export function fmtDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function fmtBitRate(bps: number | null | undefined): string {
  if (bps == null || !Number.isFinite(bps) || bps <= 0) return '—';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

export function fmtFileSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function fmtFrameRate(rate: string | null | undefined): string {
  if (!rate || rate === '0/0') return '—';
  const parts = rate.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      const value = num / den;
      return `${Number.isInteger(value) ? value : value.toFixed(2)} fps`;
    }
  }
  const direct = Number(rate);
  if (Number.isFinite(direct) && direct > 0) {
    return `${Number.isInteger(direct) ? direct : direct.toFixed(2)} fps`;
  }
  return `${rate} fps`;
}

export function fmtRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 604800) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function fmtClock(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function summarizeStreamSpecs(stream: Stream): string {
  if (stream.type === 'video') {
    const parts = [
      stream.width && stream.height ? `${stream.width}×${stream.height}` : null,
      fmtFrameRate(stream.frameRate) !== '—' ? fmtFrameRate(stream.frameRate) : null,
      stream.pixelFormat,
      fmtBitRate(stream.bitRate) !== '—' ? fmtBitRate(stream.bitRate) : null
    ].filter(Boolean);
    return parts.join(' · ') || 'Video metadata unavailable';
  }
  if (stream.type === 'audio') {
    const parts = [
      stream.sampleRate ? `${(stream.sampleRate / 1000).toFixed(stream.sampleRate % 1000 === 0 ? 0 : 1)} kHz` : null,
      stream.channels != null ? `${stream.channels} ch` : null,
      stream.channelLayout,
      fmtBitRate(stream.bitRate) !== '—' ? fmtBitRate(stream.bitRate) : null
    ].filter(Boolean);
    return parts.join(' · ') || 'Audio metadata unavailable';
  }
  return `Duration ${fmtDuration(stream.durationSeconds)}${stream.language ? ` · ${stream.language}` : ''}`;
}

export function computeInventoryStats(project: Project | null) {
  const media = project?.media ?? [];
  const allStreams = media.flatMap(m => m.streams);
  const enabled = allStreams.filter(s => s.enabled);
  const excluded = allStreams.filter(s => !s.enabled);
  const video = allStreams.filter(s => s.type === 'video');
  const audio = allStreams.filter(s => s.type === 'audio');
  const other = allStreams.filter(s => s.type !== 'video' && s.type !== 'audio');
  const enabledVideo = enabled.filter(s => s.type === 'video');
  const enabledAudio = enabled.filter(s => s.type === 'audio');
  const unassignedEnabled = enabled.filter(s => isUnassignedRole(s.role));
  const hasPrimaryAudio = enabledAudio.some(s => s.role === 'primary-audio');
  const hasSyncReference = enabledAudio.some(s => s.role === 'sync-reference');
  return {
    sources: media.length,
    totalStreams: allStreams.length,
    enabledStreams: enabled.length,
    excludedStreams: excluded.length,
    videoStreams: video.length,
    audioStreams: audio.length,
    otherStreams: other.length,
    enabledVideo: enabledVideo.length,
    enabledAudio: enabledAudio.length,
    unassignedEnabled: unassignedEnabled.length,
    hasPrimaryAudio,
    hasSyncReference,
    rolesReady: enabled.length > 0 && unassignedEnabled.length === 0
  };
}
