import { resolveResourceLimits, runManagedProcess } from './process-utils.mjs';

const DEFAULT_LIMITS = resolveResourceLimits();

export async function runFfprobe(filePath, { timeoutMs = DEFAULT_LIMITS.ffprobeTimeoutMs, signal = null } = {}) {
  let res;
  try {
    res = await runManagedProcess(
      'ffprobe',
      [
        '-v', 'error', '-show_format', '-show_streams', '-show_chapters',
        '-show_entries', 'format=filename,nb_streams,nb_programs,format_name,format_long_name,start_time,duration,size,bit_rate:stream=index,codec_name,codec_long_name,profile,codec_type,codec_tag_string,width,height,coded_width,coded_height,sample_aspect_ratio,display_aspect_ratio,pix_fmt,level,field_order,r_frame_rate,avg_frame_rate,time_base,start_pts,start_time,duration_ts,duration,bit_rate,sample_rate,channels,channel_layout,bits_per_sample,bits_per_raw_sample:stream_tags=language,title,handler_name:stream_disposition=default,forced,attached_pic',
        '-of', 'json', filePath
      ],
      {
        timeoutMs,
        signal,
        maxStdoutBytes: 20 * 1024 * 1024,
        maxStderrBytes: 256 * 1024
      }
    );
  } catch (error) {
    if (error?.code === 'TIMEOUT') {
      throw new Error(`FFprobe timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
    }
    if (error?.code === 'ABORTED') {
      throw new Error('FFprobe cancelled.');
    }
    throw new Error(`Unable to start ffprobe: ${error.message}`);
  }
  if (res.stdoutTruncated) {
    throw new Error('FFprobe output exceeded maximum allowed size (20 MB).');
  }
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || `FFprobe exited with code ${res.code}`);
  }
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new Error('FFprobe returned invalid or incomplete JSON.');
  }
}

export function normalizeProbe(file, probe) {
  const format = probe.format ?? {};
  const streams = (probe.streams ?? []).map((stream, index) => ({
    id: `${file.id}:stream:${stream.index ?? index}`,
    sourceId: file.id,
    streamIndex: stream.index ?? index,
    type: stream.codec_type ?? 'unknown',
    codec: stream.codec_name ?? null,
    codecLongName: stream.codec_long_name ?? null,
    profile: stream.profile ?? null,
    codecTag: stream.codec_tag_string ?? null,
    enabled: true,
    category: null,
    priority: null,
    syncReference: false,
    sourceLabel: null,
    durationSeconds: numberOrNull(stream.duration),
    startTimeSeconds: numberOrNull(stream.start_time),
    startPts: numberOrNull(stream.start_pts),
    durationTs: numberOrNull(stream.duration_ts),
    bitRate: numberOrNull(stream.bit_rate),
    width: stream.width ?? null,
    height: stream.height ?? null,
    codedWidth: stream.coded_width ?? null,
    codedHeight: stream.coded_height ?? null,
    pixelFormat: stream.pix_fmt ?? null,
    frameRate: stream.avg_frame_rate ?? null,
    nominalFrameRate: stream.r_frame_rate ?? null,
    sampleAspectRatio: stream.sample_aspect_ratio ?? null,
    displayAspectRatio: stream.display_aspect_ratio ?? null,
    fieldOrder: stream.field_order ?? null,
    level: stream.level ?? null,
    sampleRate: stream.sample_rate ? Number(stream.sample_rate) : null,
    channels: stream.channels ?? null,
    channelLayout: stream.channel_layout ?? null,
    bitsPerSample: numberOrNull(stream.bits_per_sample),
    bitsPerRawSample: numberOrNull(stream.bits_per_raw_sample),
    timeBase: stream.time_base ?? null,
    language: stream.tags?.language ?? null,
    title: stream.tags?.title ?? stream.tags?.handler_name ?? null,
    disposition: {
      default: Boolean(stream.disposition?.default),
      forced: Boolean(stream.disposition?.forced),
      attachedPicture: Boolean(stream.disposition?.attached_pic)
    }
  }));
  return {
    ...file,
    durationSeconds: numberOrNull(format.duration),
    startTimeSeconds: numberOrNull(format.start_time),
    totalBitRate: numberOrNull(format.bit_rate),
    formatName: format.format_name ?? null,
    formatLongName: format.format_long_name ?? null,
    streamCount: streams.length,
    streams
  };
}

function numberOrNull(value) { const n = Number(value); return value == null || value === '' || !Number.isFinite(n) ? null : n; }
