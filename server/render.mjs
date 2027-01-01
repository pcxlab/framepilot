import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_RENDER_OPTIONS = {
  normalizeAudio: true,
  targetLufs: -16,
  targetTruePeak: -1.5,
  targetLra: 11,
  videoPreset: 'veryfast',
  videoCrf: 20,
  audioBitrate: '192k'
};

export class RenderError extends Error {
  constructor(message, statusCode = 400, code = 'RENDER_ERROR') {
    super(message);
    this.name = 'RenderError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function normalizeRenderOptions(raw = {}) {
  const normalizeAudio = raw.normalizeAudio !== false;
  const targetLufs = raw.targetLufs != null ? Number(raw.targetLufs) : DEFAULT_RENDER_OPTIONS.targetLufs;
  const targetTruePeak = raw.targetTruePeak != null ? Number(raw.targetTruePeak) : DEFAULT_RENDER_OPTIONS.targetTruePeak;
  const targetLra = raw.targetLra != null ? Number(raw.targetLra) : DEFAULT_RENDER_OPTIONS.targetLra;

  if (!Number.isFinite(targetLufs) || targetLufs < -36 || targetLufs > -6) {
    throw new RenderError('targetLufs must be between -36 and -6 LUFS.', 400, 'INVALID_OPTIONS');
  }
  if (!Number.isFinite(targetTruePeak) || targetTruePeak < -9 || targetTruePeak > 0) {
    throw new RenderError('targetTruePeak must be between -9 and 0 dBTP.', 400, 'INVALID_OPTIONS');
  }
  if (!Number.isFinite(targetLra) || targetLra < 1 || targetLra > 20) {
    throw new RenderError('targetLra must be between 1 and 20 LU.', 400, 'INVALID_OPTIONS');
  }

  const allowedPresets = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']);
  const videoPreset = allowedPresets.has(raw.videoPreset) ? raw.videoPreset : DEFAULT_RENDER_OPTIONS.videoPreset;
  const videoCrf =
    raw.videoCrf != null && Number.isFinite(Number(raw.videoCrf))
      ? Math.max(14, Math.min(30, Math.round(Number(raw.videoCrf))))
      : DEFAULT_RENDER_OPTIONS.videoCrf;

  return {
    normalizeAudio,
    targetLufs,
    targetTruePeak,
    targetLra,
    videoPreset,
    videoCrf,
    audioBitrate: typeof raw.audioBitrate === 'string' && /^\d+k$/.test(raw.audioBitrate)
      ? raw.audioBitrate
      : DEFAULT_RENDER_OPTIONS.audioBitrate
  };
}

/**
 * Validates that a project's approved EDL and referenced local source media are ready to render.
 * Never modifies the EDL, sync records, or source media.
 */
export async function validateRenderReadiness(project) {
  const edl = project?.edl;
  if (!edl) {
    throw new RenderError('No EDL exists for this project. Generate and approve an EDL first.', 400, 'NO_EDL');
  }
  if (edl.approval?.status !== 'approved') {
    throw new RenderError(
      `EDL v${edl.version} is not approved (status: ${edl.approval?.status ?? 'pending'}). Approve the EDL before rendering.`,
      409,
      'EDL_NOT_APPROVED'
    );
  }
  if (edl.stale) {
    throw new RenderError(
      `EDL v${edl.version} is stale: ${edl.staleReason ?? 'regenerate and re-approve before rendering.'}`,
      409,
      'EDL_STALE'
    );
  }
  if (!edl.validation?.valid) {
    throw new RenderError(
      `EDL v${edl.version} failed schema validation: ${(edl.validation?.errors ?? []).join('; ')}`,
      400,
      'EDL_INVALID'
    );
  }
  if (!Array.isArray(edl.segments) || edl.segments.length === 0) {
    throw new RenderError('Approved EDL contains no timeline segments to render.', 400, 'NO_SEGMENTS');
  }
  if (!edl.totalDurationSeconds || edl.totalDurationSeconds <= 0) {
    throw new RenderError('Approved EDL has invalid total duration.', 400, 'INVALID_DURATION');
  }

  const mediaById = new Map((project.media ?? []).map(m => [m.id, m]));
  const checkedMedia = new Map();

  const ensureMedia = async (mediaId, label) => {
    const media = mediaById.get(mediaId);
    if (!media || !media.path) {
      throw new RenderError(`Referenced ${label} media (${mediaId}) is missing from project.`, 400, 'MISSING_MEDIA');
    }
    if (!checkedMedia.has(mediaId)) {
      try {
        const stat = await fs.stat(media.path);
        if (!stat.isFile() || stat.size <= 0) {
          throw new Error('File is empty or not a regular file.');
        }
        checkedMedia.set(mediaId, media);
      } catch (err) {
        throw new RenderError(
          `Source file unavailable for ${media.name}: ${err.message}`,
          400,
          'MISSING_SOURCE_FILE'
        );
      }
    }
    return media;
  };

  for (const seg of edl.segments) {
    if (seg.video) await ensureMedia(seg.video.mediaId, `video (${seg.id})`);
    if (seg.presenter?.visible) await ensureMedia(seg.presenter.mediaId, `presenter (${seg.id})`);
    if (seg.audio && !seg.audio.muted && seg.audio.mediaId) {
      await ensureMedia(seg.audio.mediaId, `audio (${seg.id})`);
    }
  }

  return { edl, mediaById };
}

/**
 * Pure, deterministic builder that compiles an approved EDL into FFmpeg inputs,
 * filter graph, and encoding arguments. Exported for unit testing.
 */
export function buildRenderPlan(project, rawOptions = {}, { outputPath, maskPath = null } = {}) {
  const options = normalizeRenderOptions(rawOptions);
  const edl = project.edl;
  const mediaById = new Map((project.media ?? []).map(m => [m.id, m]));

  const outW = edl.output.width || 1920;
  const outH = edl.output.height || 1080;
  const fps = edl.output.frameRate || 30;
  const totalDur = edl.totalDurationSeconds;
  const audioRate = edl.output.audioSampleRate || 48000;
  const audioCh = edl.output.audioChannels || 1;
  const audioLayout = edl.output.audioChannelLayout || (audioCh === 1 ? 'mono' : 'stereo');

  // Identify primary continuous base video (most common video stream across segments)
  const videoStreamIds = new Set(edl.segments.map(s => s.video?.streamId).filter(Boolean));
  const audioStreamIds = new Set(edl.segments.filter(s => s.audio && !s.audio.muted).map(s => s.audio.streamId));

  if (videoStreamIds.size > 1) {
    throw new RenderError(
      'Multi-base video switching is not supported in this renderer version yet. Expected a single continuous base video stream.',
      400,
      'UNSUPPORTED_COMPOSITION'
    );
  }
  if (audioStreamIds.size > 1) {
    throw new RenderError(
      'Multiple primary audio drivers across segments are not supported yet. Expected a single continuous audio stream.',
      400,
      'UNSUPPORTED_COMPOSITION'
    );
  }

  const baseVideoSeg = edl.segments.find(s => s.video) ?? null;
  const baseAudioSeg = edl.segments.find(s => s.audio && !s.audio.muted) ?? null;
  if (!baseVideoSeg) {
    throw new RenderError('Approved EDL has no base video stream to render.', 400, 'NO_VIDEO_BASE');
  }

  const baseMedia = mediaById.get(baseVideoSeg.video.mediaId);
  if (!baseMedia?.path) {
    throw new RenderError('Base video media file not found.', 400, 'MISSING_MEDIA');
  }

  const inputs = [baseMedia.path];
  const inputIndexByMediaId = new Map([[baseMedia.id, 0]]);
  const getInputIndex = mediaId => {
    if (inputIndexByMediaId.has(mediaId)) return inputIndexByMediaId.get(mediaId);
    const m = mediaById.get(mediaId);
    if (!m?.path) throw new RenderError(`Media file missing for ${mediaId}.`, 400, 'MISSING_MEDIA');
    const idx = inputs.length;
    inputs.push(m.path);
    inputIndexByMediaId.set(mediaId, idx);
    return idx;
  };

  // Standard tv-range BT.709 yuv420p output normalization for universal compatibility
  const filterParts = [
    `[0:${baseVideoSeg.video.streamIndex}]scale=${outW}:${outH}:force_original_aspect_ratio=decrease:out_range=tv:out_color_matrix=bt709,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},format=yuv420p,tpad=stop_mode=clone:stop_duration=0.25,trim=0:${totalDur},setpts=PTS-STARTPTS[base0]`
  ];

  let currentVideoLabel = 'base0';
  const pipSegments = edl.segments.filter(s => s.presenter?.visible);
  let maskConfig = null;

  if (pipSegments.length > 0) {
    // Prepare rounded-rect mask using the first visible PiP segment's placement
    const firstPlacement = pipSegments[0].presenter.placement ?? {
      position: 'bottom-right',
      widthRatio: 0.26,
      marginPx: 28,
      borderRadiusPx: 12
    };
    const pipW = Math.round((outW * (firstPlacement.widthRatio ?? 0.26)) / 2) * 2;
    const pipH = Math.round((pipW * (9 / 16)) / 2) * 2;
    const radius = Math.max(0, Math.min(Math.floor(Math.min(pipW, pipH) / 2), firstPlacement.borderRadiusPx ?? 12));

    let maskInputIdx = null;
    if (radius > 0 && maskPath) {
      maskInputIdx = inputs.length;
      inputs.push(maskPath);
      maskConfig = { width: pipW, height: pipH, radius, maskPath };
    }

    pipSegments.forEach((seg, idx) => {
      const p = seg.presenter;
      const pIdx = getInputIndex(p.mediaId);
      const placement = p.placement ?? firstPlacement;
      const margin = placement.marginPx ?? 28;
      const srcIn = p.sourceIn;
      const srcOut = p.sourceOut;
      const pipDur = Math.max(0.05, srcOut - srcIn);
      const fadeDur =
        seg.transitionIn?.type === 'crossfade' && seg.transitionIn.durationSeconds > 0
          ? Math.min(seg.transitionIn.durationSeconds, pipDur / 4)
          : 0;
      const fadeOutStart = Math.max(0, pipDur - fadeDur).toFixed(3);
      const { x, y } = resolvePipCoords(placement.position ?? 'bottom-right', margin);

      const rawLabel = `pipraw${idx}`;
      const pipLabel = `pip${idx}`;
      const outLabel = `vstep${idx}`;

      filterParts.push(
        `[${pIdx}:${p.streamIndex}]trim=${srcIn}:${srcOut},setpts=PTS-STARTPTS,scale=${pipW}:${pipH}:force_original_aspect_ratio=increase:out_range=tv:out_color_matrix=bt709,crop=${pipW}:${pipH},setsar=1,fps=${fps},format=yuva420p[${rawLabel}]`
      );

      if (maskInputIdx !== null) {
        const maskLabel = `mask${idx}`;
        filterParts.push(`[${maskInputIdx}:0]loop=-1:size=1:start=0,fps=${fps},format=gray[${maskLabel}]`);
        filterParts.push(
          `[${rawLabel}][${maskLabel}]alphamerge=shortest=1${fadeDur > 0 ? `,fade=t=in:st=0:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1` : ''},setpts=PTS-STARTPTS+${seg.timelineIn}/TB[${pipLabel}]`
        );
      } else {
        filterParts.push(
          `[${rawLabel}]${fadeDur > 0 ? `fade=t=in:st=0:d=${fadeDur}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeDur}:alpha=1,` : ''}setpts=PTS-STARTPTS+${seg.timelineIn}/TB[${pipLabel}]`
        );
      }

      filterParts.push(
        `[${currentVideoLabel}][${pipLabel}]overlay=x=${x}:y=${y}:eof_action=pass:enable='between(t,${seg.timelineIn},${seg.timelineOut})':format=auto[${outLabel}]`
      );
      currentVideoLabel = outLabel;
    });
  }

  // Enforce standard yuv420p tv-range right before encoding
  filterParts.push(`[${currentVideoLabel}]format=yuv420p[vout]`);

  let hasAudio = false;
  if (baseAudioSeg) {
    const aIdx = getInputIndex(baseAudioSeg.audio.mediaId);
    const loudnorm = options.normalizeAudio
      ? `,loudnorm=I=${options.targetLufs}:TP=${options.targetTruePeak}:LRA=${options.targetLra},aresample=${audioRate}`
      : '';
    const gainFilter =
      typeof baseAudioSeg.audio.gainDb === 'number' && baseAudioSeg.audio.gainDb !== 0
        ? `,volume=${baseAudioSeg.audio.gainDb}dB`
        : '';
    filterParts.push(
      `[${aIdx}:${baseAudioSeg.audio.streamIndex}]atrim=0:${totalDur},asetpts=PTS-STARTPTS,aresample=${audioRate}${gainFilter}${loudnorm},aformat=sample_fmts=fltp:channel_layouts=${audioLayout}[aout]`
    );
    hasAudio = true;
  }

  const filterGraph = filterParts.join(';');
  const args = ['-y', '-hide_banner', '-progress', 'pipe:1', '-nostats'];
  for (const inp of inputs) {
    args.push('-i', inp);
  }
  args.push('-filter_complex', filterGraph, '-map', '[vout]');
  if (hasAudio) {
    args.push('-map', '[aout]');
  }
  args.push(
    '-c:v', edl.output.videoCodec || 'libx264',
    '-preset', options.videoPreset,
    '-crf', String(options.videoCrf),
    '-pix_fmt', 'yuv420p',
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-r', String(fps)
  );
  if (hasAudio) {
    args.push(
      '-c:a', edl.output.audioCodec || 'aac',
      '-b:a', options.audioBitrate,
      '-ar', String(audioRate),
      '-ac', String(audioCh)
    );
  }
  args.push('-t', String(totalDur), '-movflags', '+faststart', '-f', 'mp4');
  if (outputPath) {
    args.push(outputPath);
  }

  return {
    inputs,
    filterGraph,
    args,
    maskConfig,
    options,
    hasAudio,
    totalDurationSeconds: totalDur,
    expectedOutput: { width: outW, height: outH, fps, audioRate, audioCh, audioLayout }
  };
}

function resolvePipCoords(position, margin) {
  switch (position) {
    case 'top-left':
      return { x: `${margin}`, y: `${margin}` };
    case 'top-right':
      return { x: `W-w-${margin}`, y: `${margin}` };
    case 'bottom-left':
      return { x: `${margin}`, y: `H-h-${margin}` };
    case 'bottom-right':
    default:
      return { x: `W-w-${margin}`, y: `H-h-${margin}` };
  }
}

/**
 * Generates a single-frame grayscale rounded-rectangle alpha mask PNG.
 */
async function generateRoundedRectMask({ width, height, radius, maskPath }, ffmpegBin = 'ffmpeg') {
  const expr = `if(lte(hypot(max(0,max(${radius}-X,X-${width - 1 - radius})),max(0,max(${radius}-Y,Y-${height - 1 - radius}))),${radius}),255,0)`;
  await new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegBin,
      [
        '-y',
        '-f', 'lavfi',
        '-i', `color=c=white:s=${width}x${height}:d=0.04:r=30`,
        '-vf', `format=gray,geq=lum='${expr}'`,
        '-frames:v', '1',
        maskPath
      ],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c.slice(0, 4096); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new RenderError(`Failed to generate PiP mask: ${stderr.trim() || `exit ${code}`}`, 500, 'MASK_FAILED'));
    });
  });
}

/**
 * Executes an approved EDL render end-to-end with atomic `.mp4.part` writing,
 * live progress parsing, cancellation, render logging, and FFprobe verification.
 */
export async function executeRenderJob({
  project,
  deliverablesDir,
  rawOptions = {},
  signal = null,
  onProgress = null,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe'
}) {
  const { edl } = await validateRenderReadiness(project);
  const options = normalizeRenderOptions(rawOptions);
  await fs.mkdir(deliverablesDir, { recursive: true });

  const deliverableId = randomUUID();
  const slug = sanitizeSlug(project.name || 'framepilot');
  const normTag = options.normalizeAudio ? `lufs${Math.abs(options.targetLufs)}` : 'nonorm';
  const baseName = `${slug}-edl-v${edl.version}-${edl.edlHash}-${normTag}-${deliverableId.slice(0, 8)}`;
  const partPath = path.join(deliverablesDir, `${baseName}.mp4.part`);
  const finalPath = path.join(deliverablesDir, `${baseName}.mp4`);
  const logPath = path.join(deliverablesDir, `${baseName}.render.log`);
  const maskPath = path.join(deliverablesDir, `${baseName}.pip-mask.png`);

  const plan = buildRenderPlan(project, options, { outputPath: partPath, maskPath });
  const startedAt = Date.now();
  const logStream = createWriteStream(logPath, { flags: 'w' });
  logStream.write(
    `FramePilot Render Log\n` +
    `Deliverable ID: ${deliverableId}\n` +
    `Project: ${project.name} (${project.id})\n` +
    `EDL: v${edl.version} (#${edl.edlHash})\n` +
    `Options: ${JSON.stringify(options)}\n` +
    `Started: ${new Date(startedAt).toISOString()}\n` +
    `Command: ${ffmpegBin} ${plan.args.map(a => (a.includes(' ') || a.includes(';') ? `"${a}"` : a)).join(' ')}\n\n`
  );

  let child = null;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    if (child && !child.killed) {
      child.kill('SIGKILL');
    }
  };
  if (signal) {
    if (signal.aborted) {
      logStream.end();
      throw new RenderError('Render cancelled before start.', 499, 'ABORTED');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    if (plan.maskConfig) {
      onProgress?.({ phase: 'preparing', percent: 0, currentTimeSeconds: 0, totalDurationSeconds: plan.totalDurationSeconds, speed: null, frame: 0, elapsedSeconds: 0 });
      await generateRoundedRectMask(plan.maskConfig, ffmpegBin);
    }

    onProgress?.({ phase: 'rendering', percent: 0, currentTimeSeconds: 0, totalDurationSeconds: plan.totalDurationSeconds, speed: null, frame: 0, elapsedSeconds: 0 });

    const exitCode = await new Promise((resolve, reject) => {
      child = spawn(ffmpegBin, plan.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let outBuf = '';
      let frame = 0;
      let speed = null;

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        outBuf += chunk;
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (line.startsWith('frame=')) {
            const parsed = Number(line.slice(6));
            if (Number.isFinite(parsed)) frame = parsed;
          } else if (line.startsWith('speed=')) {
            const s = line.slice(6).trim();
            speed = s && s !== 'N/A' ? s : null;
          } else if (line.startsWith('out_time_us=')) {
            const us = Number(line.slice(12));
            if (Number.isFinite(us) && us >= 0) {
              const currentSec = us / 1_000_000;
              const pct = Math.min(99, Math.max(0, Math.round((currentSec / plan.totalDurationSeconds) * 100)));
              onProgress?.({
                phase: 'rendering',
                percent: pct,
                currentTimeSeconds: Number(currentSec.toFixed(2)),
                totalDurationSeconds: plan.totalDurationSeconds,
                speed,
                frame,
                elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1))
              });
            }
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        logStream.write(chunk);
      });

      child.on('error', err => reject(new RenderError(`Unable to start ffmpeg: ${err.message}`, 500, 'FFMPEG_SPAWN_ERROR')));
      child.on('close', code => resolve(code));
    });

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    logStream.write(`\nExit code: ${exitCode}\nElapsed: ${elapsedSeconds}s\nFinished: ${new Date().toISOString()}\n`);

    if (aborted) {
      throw new RenderError('Render cancelled by user.', 499, 'ABORTED');
    }
    if (exitCode !== 0) {
      throw new RenderError(`FFmpeg render exited with code ${exitCode}. See render log for details.`, 500, 'FFMPEG_FAILED');
    }

    await fs.rename(partPath, finalPath);
    onProgress?.({ phase: 'verifying', percent: 99, currentTimeSeconds: plan.totalDurationSeconds, totalDurationSeconds: plan.totalDurationSeconds, speed: null, frame: 0, elapsedSeconds });

    const verification = await verifyRenderedOutput(finalPath, plan, ffprobeBin);
    logStream.write(`\nVerification: ${JSON.stringify(verification.checks, null, 2)}\n`);

    return {
      id: deliverableId,
      name: `${baseName}.mp4`,
      version: `EDL v${edl.version} (#${edl.edlHash})`,
      edlVersion: edl.version,
      edlHash: edl.edlHash,
      status: 'ready',
      progress: 100,
      createdAt: new Date().toISOString(),
      outputPath: finalPath,
      logPath,
      renderElapsedSeconds: elapsedSeconds,
      renderOptions: options,
      durationSeconds: verification.durationSeconds,
      resolution: verification.resolution,
      pixelFormat: verification.pixelFormat,
      sizeBytes: verification.sizeBytes,
      previewUrl: `/api/deliverables/${encodeURIComponent(deliverableId)}/video`,
      logUrl: `/api/deliverables/${encodeURIComponent(deliverableId)}/log`,
      verification: verification.checks
    };
  } catch (error) {
    await fs.rm(partPath, { force: true }).catch(() => {});
    logStream.write(`\nERROR: ${error.message}\n`);
    throw error;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    await fs.rm(maskPath, { force: true }).catch(() => {});
    logStream.end();
  }
}

async function verifyRenderedOutput(filePath, plan, ffprobeBin = 'ffprobe') {
  const stdout = await new Promise((resolve, reject) => {
    const child = spawn(
      ffprobeBin,
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', c => { out += c; });
    child.stderr.on('data', c => { err += c.slice(0, 4096); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(out);
      else reject(new RenderError(`FFprobe verification failed: ${err.trim() || `exit ${code}`}`, 500, 'VERIFY_FAILED'));
    });
  });

  const probe = JSON.parse(stdout);
  const vStream = (probe.streams ?? []).find(s => s.codec_type === 'video');
  const aStream = (probe.streams ?? []).find(s => s.codec_type === 'audio');
  const sizeBytes = Number(probe.format?.size ?? 0);
  const durationSeconds = Number(probe.format?.duration ?? 0);
  const durDelta = Math.abs(durationSeconds - plan.totalDurationSeconds);
  const expected = plan.expectedOutput;

  const checks = [
    {
      label: 'Container & file non-empty',
      status: sizeBytes > 0 ? 'pass' : 'fail',
      detail: `${probe.format?.format_name ?? 'mp4'} · ${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
    },
    {
      label: 'Video codec, resolution & yuv420p',
      status:
        vStream?.codec_name === 'h264' &&
        vStream?.width === expected.width &&
        vStream?.height === expected.height &&
        vStream?.pix_fmt === 'yuv420p'
          ? 'pass'
          : vStream?.codec_name === 'h264' && vStream?.width === expected.width && vStream?.height === expected.height
            ? 'warn'
            : 'fail',
      detail: `${vStream?.codec_name ?? '?'} ${vStream?.width ?? '?'}×${vStream?.height ?? '?'} ${vStream?.pix_fmt ?? '?'} (${vStream?.color_range ?? 'auto'}, ${vStream?.r_frame_rate ?? '?'})`
    },
    {
      label: 'Timeline duration match',
      status: durDelta <= 0.25 ? 'pass' : 'warn',
      detail: `actual ${durationSeconds.toFixed(3)}s vs planned ${plan.totalDurationSeconds.toFixed(3)}s (delta ${durDelta.toFixed(3)}s)`
    }
  ];

  if (plan.hasAudio) {
    checks.push({
      label: 'Audio codec & sample rate',
      status:
        aStream?.codec_name === 'aac' &&
        Number(aStream?.sample_rate) === expected.audioRate &&
        Number(aStream?.channels) === expected.audioCh
          ? 'pass'
          : 'fail',
      detail: `${aStream?.codec_name ?? '?'} ${aStream?.sample_rate ?? '?'} Hz ${aStream?.channels ?? '?'} ch (${aStream?.channel_layout ?? '?'})`
    });
  }

  return {
    sizeBytes,
    durationSeconds,
    resolution: vStream ? `${vStream.width}×${vStream.height}` : null,
    pixelFormat: vStream?.pix_fmt ?? null,
    checks
  };
}

function sanitizeSlug(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'framepilot';
}

/**
 * Ensures a deliverable or log path resolves strictly inside the workspace directory.
 */
export function resolveSafeWorkspacePath(workspaceRoot, candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return null;
  const rootResolved = path.resolve(workspaceRoot);
  const fileResolved = path.resolve(candidatePath);
  const rel = path.relative(rootResolved, fileResolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return fileResolved;
}

/**
 * Parses a single HTTP `Range: bytes=start-end` header against a known file size.
 * Returns null if no Range header, `'invalid'` if unsatisfiable/malformed, or `{ start, end }`.
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  if (typeof rangeHeader !== 'string' || !rangeHeader.startsWith('bytes=')) {
    return 'invalid';
  }
  const spec = rangeHeader.slice(6).trim();
  if (spec.includes(',')) return 'invalid';
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match || (match[1] === '' && match[2] === '')) {
    return 'invalid';
  }
  if (totalSize <= 0) return 'invalid';

  if (match[1] === '') {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid';
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number(match[1]);
  const end = match[2] === '' ? totalSize - 1 : Number(match[2]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return 'invalid';
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

/**
 * Streams a local file over HTTP with byte-range (`206 Partial Content`) and `HEAD` support.
 */
export async function streamLocalFileWithRange(req, res, filePath, contentType = 'video/mp4') {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new RenderError('Deliverable file not found.', 404, 'NOT_FOUND');
  }
  const totalSize = stat.size;
  const range = parseByteRange(req.headers.range, totalSize);
  const baseHeaders = {
    'access-control-allow-origin': 'http://127.0.0.1:5173',
    'accept-ranges': 'bytes',
    'content-type': contentType,
    'cache-control': 'no-store'
  };

  if (range === 'invalid') {
    res.writeHead(416, {
      ...baseHeaders,
      'content-range': `bytes */${totalSize}`
    });
    res.end();
    return;
  }

  if (range) {
    const chunkSize = range.end - range.start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${range.start}-${range.end}/${totalSize}`,
      'content-length': chunkSize
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(filePath, { start: range.start, end: range.end });
    stream.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    res.once('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'content-length': totalSize
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}
