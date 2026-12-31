import { spawn } from 'node:child_process';

export function runFfprobe(filePath, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', [
      '-v', 'error', '-show_format', '-show_streams', '-show_chapters',
      '-show_entries', 'format=filename,nb_streams,nb_programs,format_name,format_long_name,start_time,duration,size,bit_rate:stream=index,codec_name,codec_long_name,profile,codec_type,codec_tag_string,width,height,coded_width,coded_height,sample_aspect_ratio,display_aspect_ratio,pix_fmt,level,field_order,r_frame_rate,avg_frame_rate,time_base,start_pts,start_time,duration_ts,duration,bit_rate,sample_rate,channels,channel_layout,bits_per_sample,bits_per_raw_sample:stream_tags=language,title,handler_name:stream_disposition=default,forced,attached_pic',
      '-of', 'json', filePath
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let settled = false;
    const timer = setTimeout(() => { settled = true; child.kill(); reject(new Error(`FFprobe timed out after ${timeoutMs / 1000} seconds.`)); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 20 * 1024 * 1024) { child.kill(); } });
    child.stderr.on('data', chunk => { stderr += chunk.slice(0, 16_384); });
    child.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`Unable to start ffprobe: ${error.message}`)); } });
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `FFprobe exited with code ${code}`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('FFprobe returned invalid or incomplete JSON.')); }
    });
  });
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
    role: defaultRole(stream.codec_type),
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

function defaultRole(type) {
  if (type === 'video') return 'unassigned-video';
  if (type === 'audio') return 'unassigned-audio';
  return 'unassigned';
}
function numberOrNull(value) { const n = Number(value); return value == null || value === '' || !Number.isFinite(n) ? null : n; }
