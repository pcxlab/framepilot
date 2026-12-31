import { spawn } from 'node:child_process';

export function runFfprobe(filePath) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath], { windowsHide: true });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);
    child.on('error', error => reject(new Error(`Unable to start ffprobe: ${error.message}`)));
    child.on('close', code => {
      if (code !== 0) return reject(new Error(stderr.trim() || `ffprobe exited with code ${code}`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('ffprobe returned invalid JSON')); }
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
    enabled: true,
    role: null,
    durationSeconds: numberOrNull(stream.duration),
    width: stream.width ?? null,
    height: stream.height ?? null,
    frameRate: stream.avg_frame_rate ?? stream.r_frame_rate ?? null,
    sampleRate: stream.sample_rate ? Number(stream.sample_rate) : null,
    channels: stream.channels ?? null,
    channelLayout: stream.channel_layout ?? null,
    timeBase: stream.time_base ?? null,
    startTime: numberOrNull(stream.start_time),
    language: stream.tags?.language ?? null,
    title: stream.tags?.title ?? null
  }));
  return { ...file, durationSeconds: numberOrNull(format.duration), formatName: format.format_name ?? null, streams };
}
function numberOrNull(value) { const n = Number(value); return value == null || !Number.isFinite(n) ? null : n; }
