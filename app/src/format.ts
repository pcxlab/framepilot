import type {
  ProductionCategory,
  ProductionSourceRef,
  ProductionSummary,
  Project,
  Stream
} from './types';

export const PRODUCTION_CATEGORIES: ProductionCategory[] = ['audio', 'screen', 'presenter'];

export const CATEGORY_LABELS: Record<ProductionCategory, string> = {
  audio: 'Audio',
  screen: 'Screen',
  presenter: 'Presenter'
};

export function allowedCategoriesForStreamType(type: string): ProductionCategory[] {
  if (type === 'audio') return ['audio'];
  if (type === 'video') return ['screen', 'presenter'];
  return [];
}

export function isEligibleStream(stream: Stream): boolean {
  return stream.type === 'audio' || stream.type === 'video';
}

export function isUnclassified(stream: Stream): boolean {
  return isEligibleStream(stream) && !stream.category;
}

export function categoryLabel(category: ProductionCategory | null | undefined): string {
  return category ? CATEGORY_LABELS[category] : 'Unclassified';
}

export function priorityLabel(priority: 'primary' | 'secondary' | null | undefined): string {
  if (priority === 'primary') return 'Primary';
  if (priority === 'secondary') return 'Secondary';
  return 'Unset';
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

export function computeProductionSummary(project: Project | null): ProductionSummary {
  const entries = (project?.media ?? []).flatMap(media =>
    media.streams.map(stream => ({
      mediaId: media.id,
      mediaName: media.name,
      stream
    }))
  );

  const toRef = (e: { mediaId: string; mediaName: string; stream: Stream }): ProductionSourceRef => ({
    mediaId: e.mediaId,
    mediaName: e.mediaName,
    streamId: e.stream.id,
    streamIndex: e.stream.streamIndex,
    type: e.stream.type,
    enabled: e.stream.enabled !== false,
    category: e.stream.category ?? null,
    priority: e.stream.priority ?? null,
    sourceLabel: e.stream.sourceLabel ?? null,
    syncReference: Boolean(e.stream.syncReference)
  });

  const categories = {} as ProductionSummary['categories'];
  for (const cat of PRODUCTION_CATEGORIES) {
    const matching = entries.filter(e => e.stream.category === cat);
    const enabled = matching.filter(e => e.stream.enabled !== false);
    const primary = matching.find(e => e.stream.priority === 'primary') ?? null;
    const secondaries = matching.filter(e => e.stream.priority === 'secondary');
    categories[cat] = {
      total: matching.length,
      enabled: enabled.length,
      primaryCount: matching.filter(e => e.stream.priority === 'primary').length,
      secondaryCount: secondaries.length,
      primary: primary ? toRef(primary) : null,
      secondaries: secondaries.map(toRef)
    };
  }

  const eligible = entries.filter(e => isEligibleStream(e.stream));
  const unclassifiedEnabled = eligible.filter(
    e => e.stream.enabled !== false && !e.stream.category
  ).length;
  const categoriesMissingPrimary = PRODUCTION_CATEGORIES.filter(
    cat => categories[cat].enabled > 0 && categories[cat].primaryCount === 0
  );
  const syncEntry = eligible.find(e => Boolean(e.stream.syncReference)) ?? null;

  return {
    categories,
    unclassifiedEnabled,
    categoriesMissingPrimary,
    syncReference: syncEntry ? toRef(syncEntry) : null,
    classificationReady:
      entries.some(e => e.stream.enabled !== false) &&
      unclassifiedEnabled === 0 &&
      categoriesMissingPrimary.length === 0
  };
}

export function computeInventoryStats(project: Project | null) {
  const media = project?.media ?? [];
  const allStreams = media.flatMap(m => m.streams);
  const enabled = allStreams.filter(s => s.enabled);
  const excluded = allStreams.filter(s => !s.enabled);
  const video = allStreams.filter(s => s.type === 'video');
  const audio = allStreams.filter(s => s.type === 'audio');
  const other = allStreams.filter(s => s.type !== 'video' && s.type !== 'audio');
  const production = computeProductionSummary(project);

  return {
    sources: media.length,
    totalStreams: allStreams.length,
    enabledStreams: enabled.length,
    excludedStreams: excluded.length,
    videoStreams: video.length,
    audioStreams: audio.length,
    otherStreams: other.length,
    unclassifiedEnabled: production.unclassifiedEnabled,
    categoriesMissingPrimary: production.categoriesMissingPrimary,
    syncReference: production.syncReference,
    production,
    classificationReady: production.classificationReady
  };
}
