import { spawn } from 'node:child_process';
import { resolveResourceLimits, terminateChildProcess } from './process-utils.mjs';

const LIMITS = resolveResourceLimits();

export const LOCALIZED_ACTIVITY_FEATURE_ID = 'localized-activity';

/**
 * Backward-compatible project-level enablement check for localized screen-activity detection.
 * Missing `project.features` or missing key defaults to `true`.
 * Setting `project.features['localized-activity'] = false` safely disables new scans
 * without removing or invalidating previously stored results.
 */
export function isLocalizedActivityEnabled(project) {
  if (!project || typeof project !== 'object') return true;
  if (
    project.features &&
    typeof project.features === 'object' &&
    typeof project.features[LOCALIZED_ACTIVITY_FEATURE_ID] === 'boolean'
  ) {
    return project.features[LOCALIZED_ACTIVITY_FEATURE_ID];
  }
  return true;
}

export const DEFAULT_LOCALIZED_ACTIVITY_PARAMS = Object.freeze({
  sampleFps: 2,
  analysisWidth: 320,
  gridCols: 16,
  gridRows: 9,
  pixelDeltaThreshold: 12,
  tileActiveRatio: 0.02,
  minPersistentSamples: 2,
  maxGapSeconds: 1.0,
  subtleUiTileRatio: 0.08,
  subtleUiPixelRatio: 0.02,
  cursorMaxActiveTiles: 2,
  cursorMaxPixelRatio: 0.0022,
  persistentMinActiveTiles: 2,
  persistentMinPixelRatio: 0.0018,
  blinkMaxPixelRatio: 0.0015
});

export function normalizeLocalizedActivityParams(raw = {}) {
  const num = (v, fallback, min, max) => {
    const n = v != null ? Number(v) : fallback;
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  return {
    sampleFps: num(raw.sampleFps, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.sampleFps, 0.25, 10),
    analysisWidth: Math.round(num(raw.analysisWidth, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.analysisWidth, 160, 640)),
    gridCols: Math.round(num(raw.gridCols, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.gridCols, 4, 32)),
    gridRows: Math.round(num(raw.gridRows, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.gridRows, 4, 24)),
    pixelDeltaThreshold: Math.round(num(raw.pixelDeltaThreshold, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.pixelDeltaThreshold, 3, 80)),
    tileActiveRatio: num(raw.tileActiveRatio, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.tileActiveRatio, 0.005, 0.5),
    minPersistentSamples: Math.round(num(raw.minPersistentSamples, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.minPersistentSamples, 2, 10)),
    maxGapSeconds: num(raw.maxGapSeconds, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.maxGapSeconds, 0.25, 5),
    subtleUiTileRatio: num(raw.subtleUiTileRatio, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.subtleUiTileRatio, 0.03, 0.8),
    subtleUiPixelRatio: num(raw.subtleUiPixelRatio, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.subtleUiPixelRatio, 0.005, 0.5),
    cursorMaxActiveTiles: Math.round(num(raw.cursorMaxActiveTiles, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.cursorMaxActiveTiles, 1, 6)),
    cursorMaxPixelRatio: num(raw.cursorMaxPixelRatio, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.cursorMaxPixelRatio, 0.0005, 0.02),
    persistentMinActiveTiles: Math.round(num(raw.persistentMinActiveTiles, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.persistentMinActiveTiles, 1, 16)),
    persistentMinPixelRatio: num(raw.persistentMinPixelRatio, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.persistentMinPixelRatio, 0.0005, 0.05),
    blinkMaxPixelRatio: num(raw.blinkMaxPixelRatio, DEFAULT_LOCALIZED_ACTIVITY_PARAMS.blinkMaxPixelRatio, 0.0002, 0.01)
  };
}

/**
 * Pure tile-grid frame differencer operating on two equal-length 8-bit grayscale buffers.
 * Returns exact measured metrics — never invents confidence probabilities.
 */
export function compareGrayscaleFrames(prev, curr, width, height, rawParams = DEFAULT_LOCALIZED_ACTIVITY_PARAMS) {
  const params = rawParams === DEFAULT_LOCALIZED_ACTIVITY_PARAMS ? rawParams : normalizeLocalizedActivityParams(rawParams);
  const cols = Math.max(1, Math.min(width, params.gridCols));
  const rows = Math.max(1, Math.min(height, params.gridRows));
  const totalPixels = width * height;
  const totalTiles = cols * rows;
  const tileChanged = new Uint32Array(totalTiles);
  const tileTotal = new Uint32Array(totalTiles);
  const deltaTh = params.pixelDeltaThreshold;

  let changedPixels = 0;
  for (let y = 0; y < height; y++) {
    const rIdx = Math.min(rows - 1, Math.floor((y * rows) / height));
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const cIdx = Math.min(cols - 1, Math.floor((x * cols) / width));
      const tIdx = rIdx * cols + cIdx;
      tileTotal[tIdx]++;
      const pIdx = rowOff + x;
      const diff = curr[pIdx] > prev[pIdx] ? curr[pIdx] - prev[pIdx] : prev[pIdx] - curr[pIdx];
      if (diff > deltaTh) {
        changedPixels++;
        tileChanged[tIdx]++;
      }
    }
  }

  let activeTileCount = 0;
  let sumCx = 0;
  let sumCy = 0;
  let minCol = cols;
  let maxCol = -1;
  let minRow = rows;
  let maxRow = -1;
  const activeTileIndices = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tIdx = r * cols + c;
      const denom = tileTotal[tIdx] || 1;
      if (tileChanged[tIdx] / denom >= params.tileActiveRatio) {
        activeTileCount++;
        activeTileIndices.push(tIdx);
        sumCx += c + 0.5;
        sumCy += r + 0.5;
        if (c < minCol) minCol = c;
        if (c > maxCol) maxCol = c;
        if (r < minRow) minRow = r;
        if (r > maxRow) maxRow = r;
      }
    }
  }

  const changedPixelRatio = totalPixels > 0 ? changedPixels / totalPixels : 0;
  const activeTileRatio = totalTiles > 0 ? activeTileCount / totalTiles : 0;
  const centroid = activeTileCount > 0 ? { x: sumCx / activeTileCount, y: sumCy / activeTileCount } : null;
  const boundingBox =
    activeTileCount > 0
      ? {
          x0: roundNum(minCol / cols, 3),
          y0: roundNum(minRow / rows, 3),
          x1: roundNum((maxCol + 1) / cols, 3),
          y1: roundNum((maxRow + 1) / rows, 3)
        }
      : null;

  return {
    changedPixels,
    changedPixelRatio: roundNum(changedPixelRatio, 6),
    activeTileCount,
    totalTiles,
    activeTileRatio: roundNum(activeTileRatio, 4),
    centroid,
    boundingBox,
    activeTileIndices
  };
}

/**
 * Aggregates consecutive sampled frame-pair metrics into explainable, time-bounded
 * localized-activity intervals, filtering compression shimmer, isolated glitches,
 * and static single-tile blinking indicators.
 */
export function classifyAndAggregateActivitySamples(
  samples,
  {
    sourceId,
    streamId,
    streamIndex,
    syncMapping = null,
    params: rawParams = DEFAULT_LOCALIZED_ACTIVITY_PARAMS
  }
) {
  const params = rawParams === DEFAULT_LOCALIZED_ACTIVITY_PARAMS ? rawParams : normalizeLocalizedActivityParams(rawParams);
  const offset = syncMapping?.aligned ? syncMapping.offsetSeconds : null;
  const halfStep = 0.5 / params.sampleFps;

  const intervals = [];
  let filteredNoiseSamples = 0;
  let counter = 0;
  const nextId = () => `lact-${String(++counter).padStart(4, '0')}`;

  // First classify each frame-pair sample independently as subtle_ui, localized, cursor_like, or none
  const classified = samples.map(s => {
    if (s.activeTileCount === 0) {
      return { ...s, sampleKind: 'none' };
    }
    if (s.activeTileRatio >= params.subtleUiTileRatio || s.changedPixelRatio >= params.subtleUiPixelRatio) {
      return { ...s, sampleKind: 'subtle_ui' };
    }
    if (s.activeTileCount === 1 && s.changedPixelRatio <= params.blinkMaxPixelRatio) {
      // Candidate tiny blink or cursor hop; resolved temporally below
      return { ...s, sampleKind: 'tiny_local' };
    }
    if (
      s.activeTileCount <= params.cursorMaxActiveTiles &&
      s.changedPixelRatio <= params.cursorMaxPixelRatio
    ) {
      return { ...s, sampleKind: 'small_local' };
    }
    return { ...s, sampleKind: 'localized' };
  });

  // Group non-none samples separated by <= maxGapSeconds into candidate clusters
  const clusters = [];
  let cur = null;
  for (const s of classified) {
    if (s.sampleKind === 'none') {
      continue;
    }
    if (!cur || s.sourceStartSeconds - cur.lastEndSeconds > params.maxGapSeconds) {
      cur = {
        samples: [s],
        startSeconds: s.sourceStartSeconds,
        lastEndSeconds: s.sourceEndSeconds
      };
      clusters.push(cur);
    } else {
      cur.samples.push(s);
      cur.lastEndSeconds = Math.max(cur.lastEndSeconds, s.sourceEndSeconds);
    }
  }

  for (const cluster of clusters) {
    const hasSubtleUi = cluster.samples.some(s => s.sampleKind === 'subtle_ui');
    const maxActiveTiles = Math.max(...cluster.samples.map(s => s.activeTileCount));
    const maxActiveTileRatio = Math.max(...cluster.samples.map(s => s.activeTileRatio));
    const maxChangedPixelRatio = Math.max(...cluster.samples.map(s => s.changedPixelRatio));
    const avgChangedPixelRatio =
      cluster.samples.reduce((acc, s) => acc + s.changedPixelRatio, 0) / cluster.samples.length;

    // Measure unique tile indices and centroid travel across the cluster
    const tileUnion = new Set();
    let maxCentroidTravel = 0;
    const centroids = cluster.samples.map(s => s.centroid).filter(Boolean);
    for (const s of cluster.samples) {
      for (const ti of s.activeTileIndices ?? []) tileUnion.add(ti);
    }
    for (let i = 1; i < centroids.length; i++) {
      const dx = centroids[i].x - centroids[i - 1].x;
      const dy = centroids[i].y - centroids[i - 1].y;
      maxCentroidTravel = Math.max(maxCentroidTravel, Math.hypot(dx, dy));
    }

    let kind = null;
    let meaningful = false;
    let supportingCueOnly = false;
    let reason = '';

    if (hasSubtleUi) {
      kind = 'subtle_ui_change';
      meaningful = true;
      reason = `Subtle UI/slide transition across ${Math.round(maxActiveTileRatio * 100)}% of screen tiles (peak ${roundNum(maxChangedPixelRatio * 100, 2)}% pixels changed).`;
    } else if (
      cluster.samples.length >= params.minPersistentSamples &&
      (maxActiveTiles >= params.persistentMinActiveTiles || maxChangedPixelRatio >= params.persistentMinPixelRatio) &&
      // Reject stationary single-tile blinking indicator
      !(tileUnion.size === 1 && maxChangedPixelRatio <= params.blinkMaxPixelRatio) &&
      // Reject pure tiny shifting cursor movement when total area & tile footprint stay cursor-sized
      !(
        cluster.samples.every(s => s.sampleKind === 'tiny_local' || s.sampleKind === 'small_local') &&
        maxCentroidTravel >= 0.6 &&
        maxChangedPixelRatio <= params.cursorMaxPixelRatio
      )
    ) {
      kind = 'persistent_localized_change';
      meaningful = true;
      reason = `Persistent localized screen activity across ${cluster.samples.length} sampled intervals (${tileUnion.size} tile(s), peak ${roundNum(maxChangedPixelRatio * 100, 2)}% pixels changed).`;
    } else if (
      cluster.samples.length >= params.minPersistentSamples &&
      maxCentroidTravel >= 0.6 &&
      tileUnion.size >= 2 &&
      maxChangedPixelRatio <= params.cursorMaxPixelRatio
    ) {
      kind = 'cursor_only';
      meaningful = false;
      supportingCueOnly = true;
      reason = `Small moving pointer-like activity (${cluster.samples.length} samples, max travel ${roundNum(maxCentroidTravel, 1)} tiles, peak ${roundNum(maxChangedPixelRatio * 100, 3)}% pixels); supporting cue only — not meaningful content by itself.`;
    } else {
      // Single isolated glitch, stationary tiny blinking indicator, or sub-threshold transient
      filteredNoiseSamples += cluster.samples.length;
      continue;
    }

    const srcStart = roundNum(Math.max(0, cluster.startSeconds - halfStep), 3);
    const srcEnd = roundNum(cluster.lastEndSeconds, 3);
    intervals.push({
      id: nextId(),
      sourceId,
      streamId,
      streamIndex,
      kind,
      meaningful,
      supportingCueOnly,
      sourceStartSeconds: srcStart,
      sourceEndSeconds: srcEnd,
      durationSeconds: roundNum(Math.max(0, srcEnd - srcStart), 3),
      timelineStartSeconds: offset !== null ? roundNum(srcStart + offset, 3) : null,
      timelineEndSeconds: offset !== null ? roundNum(srcEnd + offset, 3) : null,
      detectionMethod: 'grid-frame-diff',
      metrics: {
        sampleCount: cluster.samples.length,
        uniqueTileCount: tileUnion.size,
        maxActiveTiles,
        maxActiveTileRatio: roundNum(maxActiveTileRatio, 4),
        maxChangedPixelRatio: roundNum(maxChangedPixelRatio, 6),
        avgChangedPixelRatio: roundNum(avgChangedPixelRatio, 6),
        maxCentroidTravelTiles: roundNum(maxCentroidTravel, 2)
      },
      reason
    });
  }

  return { intervals, filteredNoiseSamples };
}

/**
 * Streams downscaled 8-bit grayscale frames from FFmpeg `stdout` at low `sampleFps`,
 * comparing only 2 frames in memory at a time (zero temporary image files on disk).
 */
export async function runLocalizedActivityScan({
  media,
  stream,
  syncMapping = null,
  rawParams = DEFAULT_LOCALIZED_ACTIVITY_PARAMS,
  signal = null,
  onChild = null,
  ffmpegBin = 'ffmpeg',
  timeoutMs = LIMITS.ffmpegValidationTimeoutMs
}) {
  const params = normalizeLocalizedActivityParams(rawParams);
  const srcW = Number(stream.width ?? 0);
  const srcH = Number(stream.height ?? 0);
  const width = params.analysisWidth;
  // Match FFmpeg `scale=W:-2` even-height rounding
  const rawH = srcW > 0 && srcH > 0 ? Math.round((width * srcH) / srcW) : Math.round((width * 9) / 16);
  const height = Math.max(2, rawH % 2 === 0 ? rawH : rawH + 1);
  const frameSize = width * height;
  const startedAt = Date.now();

  if (signal?.aborted) {
    const err = new Error('Localized activity scan cancelled before start.');
    err.code = 'ABORTED';
    err.statusCode = 499;
    throw err;
  }

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', media.path,
    '-map', `0:${stream.streamIndex}`,
    '-an',
    '-vf', `fps=${params.sampleFps},scale=${width}:${height},format=gray`,
    '-f', 'rawvideo',
    '-pix_fmt', 'gray',
    'pipe:1'
  ];

  const samples = [];
  let prevFrame = null;
  let frameIndex = 0;
  let remainder = Buffer.alloc(0);
  let stderr = '';
  let aborted = false;

  const exitInfo = await new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    onChild?.(child);
    let settled = false;

    const onAbort = () => {
      aborted = true;
      void terminateChildProcess(child);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            if (signal) signal.removeEventListener('abort', onAbort);
            void terminateChildProcess(child).finally(() => {
              const err = new Error(`Localized activity scan timed out after ${Math.round(timeoutMs / 1000)}s.`);
              err.code = 'FFMPEG_TIMEOUT';
              err.statusCode = 504;
              reject(err);
            });
          }, timeoutMs)
        : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', chunk => {
      const buf = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      let offset = 0;
      while (buf.length - offset >= frameSize) {
        const frame = buf.subarray(offset, offset + frameSize);
        if (prevFrame !== null) {
          const metrics = compareGrayscaleFrames(prevFrame, frame, width, height, params);
          const pairEnd = frameIndex / params.sampleFps;
          const pairStart = Math.max(0, (frameIndex - 1) / params.sampleFps);
          samples.push({
            sourceStartSeconds: roundNum(pairStart, 3),
            sourceEndSeconds: roundNum(pairEnd, 3),
            ...metrics
          });
        }
        // Copy into a reusable single previous-frame buffer to avoid retaining stream chunks
        if (prevFrame === null) prevFrame = Buffer.allocUnsafe(frameSize);
        frame.copy(prevFrame);
        frameIndex++;
        offset += frameSize;
      }
      remainder = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < LIMITS.maxStderrCaptureBytes) {
        stderr += chunk.slice(0, LIMITS.maxStderrCaptureBytes - stderr.length);
      }
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, stderr });
    });
  });

  if (aborted) {
    const err = new Error('Localized activity scan cancelled by user.');
    err.code = 'ABORTED';
    err.statusCode = 499;
    throw err;
  }
  if (exitInfo.exitCode !== 0) {
    throw new Error(`Localized activity scan exited with code ${exitInfo.exitCode}${exitInfo.stderr.trim() ? `: ${exitInfo.stderr.trim()}` : ''}`);
  }

  const { intervals, filteredNoiseSamples } = classifyAndAggregateActivitySamples(samples, {
    sourceId: media.id,
    streamId: stream.id,
    streamIndex: stream.streamIndex,
    syncMapping,
    params
  });

  return {
    intervals,
    diagnostics: {
      sourceId: media.id,
      streamId: stream.id,
      streamIndex: stream.streamIndex,
      analysisWidth: width,
      analysisHeight: height,
      sampleFps: params.sampleFps,
      sampledFrames: frameIndex,
      comparedPairs: samples.length,
      filteredNoiseSamples,
      runtimeMs: Date.now() - startedAt
    }
  };
}

function roundNum(val, decimals = 3) {
  const f = 10 ** decimals;
  return Math.round(Number(val) * f) / f;
}
