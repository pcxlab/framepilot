import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from '@remotion/bundler';
import { makeCancelSignal, openBrowser, renderFrames, selectComposition } from '@remotion/renderer';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultEntryPoint = path.join(rootDir, 'graphics', 'index.ts');

export const GRAPHIC_TYPES = ['lower-third', 'callout', 'highlight'];
export const GRAPHIC_POSITIONS = [
  'bottom-left',
  'bottom-right',
  'top-left',
  'top-right',
  'center',
  'custom'
];

const DEFAULT_DIMENSIONS = {
  'lower-third': { width: 720, height: 120, position: 'bottom-left', marginPx: 32, zIndex: 30 },
  callout: { width: 520, height: 120, position: 'top-right', marginPx: 32, zIndex: 25 },
  highlight: { width: 420, height: 220, position: 'center', marginPx: 0, zIndex: 20 }
};

export class GraphicError extends Error {
  constructor(message, statusCode = 400, code = 'GRAPHIC_ERROR') {
    super(message);
    this.name = 'GraphicError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Normalizes and validates a single graphic item against supported initial templates.
 */
export function normalizeGraphicItem(raw, { totalDurationSeconds = null } = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new GraphicError('Each graphic entry must be an object.');
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new GraphicError('Graphic item must have a valid id (alphanumeric, ".", "_", "-").');
  }
  if (!GRAPHIC_TYPES.includes(raw.type)) {
    throw new GraphicError(
      `Unsupported graphic type "${raw.type}". Expected one of: ${GRAPHIC_TYPES.join(', ')}.`
    );
  }

  const timelineIn = Number(raw.timelineIn);
  const timelineOut = Number(raw.timelineOut);
  if (!Number.isFinite(timelineIn) || !Number.isFinite(timelineOut)) {
    throw new GraphicError(`Graphic "${id}" timelineIn and timelineOut must be finite numbers.`);
  }
  if (timelineIn < 0) {
    throw new GraphicError(`Graphic "${id}" timelineIn cannot be negative (${timelineIn}).`);
  }
  if (timelineOut <= timelineIn) {
    throw new GraphicError(
      `Graphic "${id}" timelineOut (${timelineOut}) must be greater than timelineIn (${timelineIn}).`
    );
  }
  if (typeof totalDurationSeconds === 'number' && totalDurationSeconds > 0 && timelineOut > totalDurationSeconds + 0.05) {
    throw new GraphicError(
      `Graphic "${id}" timelineOut (${timelineOut}s) exceeds EDL total duration (${totalDurationSeconds}s).`
    );
  }

  const defaults = DEFAULT_DIMENSIONS[raw.type];
  const width = raw.width != null ? Math.round(Number(raw.width)) : defaults.width;
  const height = raw.height != null ? Math.round(Number(raw.height)) : defaults.height;
  if (!Number.isFinite(width) || width < 32 || width > 3840) {
    throw new GraphicError(`Graphic "${id}" width must be between 32 and 3840 px.`);
  }
  if (!Number.isFinite(height) || height < 32 || height > 2160) {
    throw new GraphicError(`Graphic "${id}" height must be between 32 and 2160 px.`);
  }

  const position = raw.position ?? defaults.position;
  if (!GRAPHIC_POSITIONS.includes(position)) {
    throw new GraphicError(
      `Graphic "${id}" has invalid position "${position}". Expected one of: ${GRAPHIC_POSITIONS.join(', ')}.`
    );
  }

  const marginPx = raw.marginPx != null ? Math.max(0, Math.round(Number(raw.marginPx))) : defaults.marginPx;
  const zIndex = raw.zIndex != null && Number.isFinite(Number(raw.zIndex)) ? Number(raw.zIndex) : defaults.zIndex;

  let x;
  let y;
  if (position === 'custom') {
    x = Number(raw.x);
    y = Number(raw.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new GraphicError(`Graphic "${id}" with position "custom" must define finite numeric x and y.`);
    }
    x = Math.round(x);
    y = Math.round(y);
  }

  const rawProps = raw.props && typeof raw.props === 'object' ? raw.props : {};
  const props = normalizeTemplateProps(raw.type, id, rawProps);

  return {
    id,
    type: raw.type,
    timelineIn: roundSec(timelineIn),
    timelineOut: roundSec(timelineOut),
    width,
    height,
    position,
    ...(position === 'custom' ? { x, y } : {}),
    marginPx,
    zIndex,
    props
  };
}

function normalizeTemplateProps(type, id, props) {
  const safeStr = (val, fallback = '') =>
    typeof val === 'string' ? val.slice(0, 240) : fallback;
  const safeColor = (val, fallback) =>
    typeof val === 'string' && val.trim() ? val.trim().slice(0, 64) : fallback;

  if (type === 'lower-third') {
    const title = safeStr(props.title).trim();
    if (!title) throw new GraphicError(`Lower third graphic "${id}" requires props.title.`);
    const allowedAnim = new Set(['slide', 'fade', 'none']);
    return {
      title,
      subtitle: safeStr(props.subtitle, ''),
      accentColor: safeColor(props.accentColor, '#a9ec66'),
      backgroundColor: safeColor(props.backgroundColor, 'rgba(18, 20, 23, 0.92)'),
      textColor: safeColor(props.textColor, '#f4f6f8'),
      animation: allowedAnim.has(props.animation) ? props.animation : 'slide'
    };
  }

  if (type === 'callout') {
    const title = safeStr(props.title).trim();
    if (!title) throw new GraphicError(`Callout graphic "${id}" requires props.title.`);
    const allowedAnim = new Set(['pop', 'slide', 'fade', 'none']);
    return {
      title,
      body: safeStr(props.body, ''),
      badge: safeStr(props.badge, 'NOTE'),
      accentColor: safeColor(props.accentColor, '#a9ec66'),
      backgroundColor: safeColor(props.backgroundColor, 'rgba(20, 23, 27, 0.94)'),
      textColor: safeColor(props.textColor, '#f4f6f8'),
      animation: allowedAnim.has(props.animation) ? props.animation : 'pop'
    };
  }

  // highlight
  const allowedAnim = new Set(['pulse', 'draw', 'fade', 'none']);
  const strokeWidth =
    props.strokeWidth != null && Number.isFinite(Number(props.strokeWidth))
      ? Math.max(1, Math.min(24, Math.round(Number(props.strokeWidth))))
      : 5;
  const borderRadius =
    props.borderRadius != null && Number.isFinite(Number(props.borderRadius))
      ? Math.max(0, Math.min(120, Math.round(Number(props.borderRadius))))
      : 12;
  return {
    label: safeStr(props.label, ''),
    color: safeColor(props.color, '#a9ec66'),
    backgroundColor: safeColor(props.backgroundColor, 'rgba(169, 236, 102, 0.14)'),
    strokeWidth,
    borderRadius,
    animation: allowedAnim.has(props.animation) ? props.animation : 'pulse'
  };
}

/**
 * Validates an optional EDL graphics array without throwing; returns `{ valid, errors, normalized }`.
 */
export function validateGraphics(graphics, totalDurationSeconds = null) {
  if (graphics === undefined || graphics === null) {
    return { valid: true, errors: [], normalized: [] };
  }
  if (!Array.isArray(graphics)) {
    return { valid: false, errors: ['edl.graphics must be an array.'], normalized: [] };
  }
  const errors = [];
  const normalized = [];
  const seenIds = new Set();

  for (let i = 0; i < graphics.length; i++) {
    try {
      const item = normalizeGraphicItem(graphics[i], { totalDurationSeconds });
      if (seenIds.has(item.id)) {
        errors.push(`Duplicate graphic id "${item.id}".`);
        continue;
      }
      seenIds.add(item.id);
      normalized.push(item);
    } catch (err) {
      errors.push(`graphics[${i}]: ${err.message}`);
    }
  }

  return { valid: errors.length === 0, errors, normalized };
}

/**
 * Computes FFmpeg overlay `x` and `y` expressions for a graphic placement.
 * When `overrideCoords` (`{ x, y }` in output pixel space) is provided by layout
 * collision avoidance, those deterministic coordinates are used without mutating the EDL.
 */
export function resolveGraphicCoords(graphic, overrideCoords = null) {
  if (
    overrideCoords &&
    Number.isFinite(overrideCoords.x) &&
    Number.isFinite(overrideCoords.y)
  ) {
    return { x: `${Math.round(overrideCoords.x)}`, y: `${Math.round(overrideCoords.y)}` };
  }
  const m = graphic.marginPx ?? 32;
  switch (graphic.position) {
    case 'top-left':
      return { x: `${m}`, y: `${m}` };
    case 'top-right':
      return { x: `W-w-${m}`, y: `${m}` };
    case 'bottom-right':
      return { x: `W-w-${m}`, y: `H-h-${m}` };
    case 'center':
      return { x: `(W-w)/2`, y: `(H-h)/2` };
    case 'custom':
      return { x: `${Math.round(graphic.x ?? 0)}`, y: `${Math.round(graphic.y ?? 0)}` };
    case 'bottom-left':
    default:
      return { x: `${m}`, y: `H-h-${m}` };
  }
}

/**
 * Detects an existing Chromium/Chrome binary to avoid unnecessary browser downloads.
 */
export function detectBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.REMOTION_CHROME_EXECUTABLE,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

let cachedBundlePromise = null;
let cachedBundleEntry = null;

/**
 * Lazily bundles the Remotion graphics root once per process and caches the bundle location.
 */
export function getOrCreateGraphicsBundle(entryPoint = defaultEntryPoint) {
  if (cachedBundlePromise && cachedBundleEntry === entryPoint) {
    return cachedBundlePromise;
  }
  cachedBundleEntry = entryPoint;
  cachedBundlePromise = bundle({
    entryPoint,
    webpackOverride: config => config
  }).catch(err => {
    cachedBundlePromise = null;
    cachedBundleEntry = null;
    throw new GraphicError(`Failed to bundle Remotion graphics templates: ${err.message}`, 500, 'BUNDLE_FAILED');
  });
  return cachedBundlePromise;
}

/**
 * Renders one validated graphic item to a transparent RGBA PNG sequence via Remotion.
 */
export async function renderGraphicToPngSequence({
  graphic,
  fps = 30,
  outputDir,
  serveUrl,
  browserExecutable = detectBrowserExecutable(),
  puppeteerInstance = undefined,
  signal = null,
  onFrameProgress = null
}) {
  if (signal?.aborted) {
    throw new GraphicError('Graphics rendering cancelled before start.', 499, 'ABORTED');
  }
  await fs.mkdir(outputDir, { recursive: true });

  const durationSeconds = Math.max(1 / fps, graphic.timelineOut - graphic.timelineIn);
  const durationInFrames = Math.max(1, Math.round(durationSeconds * fps));
  const inputProps = {
    ...graphic.props,
    _meta: {
      width: graphic.width,
      height: graphic.height,
      fps,
      durationInFrames
    }
  };

  const { cancelSignal, cancel } = makeCancelSignal();
  const onAbort = () => cancel();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const composition = await selectComposition({
      serveUrl,
      id: graphic.type,
      inputProps,
      browserExecutable,
      puppeteerInstance,
      logLevel: 'error'
    });

    await renderFrames({
      composition,
      serveUrl,
      outputDir,
      inputProps,
      imageFormat: 'png',
      muted: true,
      overwrite: true,
      everyNthFrame: 1,
      browserExecutable,
      puppeteerInstance,
      cancelSignal,
      logLevel: 'error',
      onStart: () => {},
      onFrameUpdate: framesRendered => {
        onFrameProgress?.(framesRendered, durationInFrames);
      }
    });

    if (signal?.aborted) {
      throw new GraphicError('Graphics rendering cancelled.', 499, 'ABORTED');
    }

    const detected = await detectPngSequencePattern(outputDir);
    if (!detected) {
      throw new GraphicError(`Remotion rendered no PNG frames for graphic "${graphic.id}".`, 500, 'NO_FRAMES');
    }

    return {
      graphic,
      fps,
      durationInFrames,
      outputDir,
      pattern: detected.pattern,
      startNumber: detected.startNumber,
      frameCount: detected.frameCount
    };
  } catch (err) {
    if (signal?.aborted || err?.name === 'CancelError' || /cancelled|canceled/i.test(err?.message ?? '')) {
      throw new GraphicError('Graphics rendering cancelled by user.', 499, 'ABORTED');
    }
    throw err instanceof GraphicError
      ? err
      : new GraphicError(`Failed to render graphic "${graphic.id}": ${err.message}`, 500, 'RENDER_FAILED');
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Renders all validated EDL graphics sequentially over a single shared Chromium instance
 * into job-scoped temporary subdirectories. Caller is responsible for cleaning `outputRootDir`
 * in a `finally` block (handled automatically in `executeRenderJob`).
 */
export async function renderGraphicsAssets({
  graphics,
  fps = 30,
  outputRootDir,
  signal = null,
  onProgress = null,
  entryPoint = defaultEntryPoint,
  browserExecutable = detectBrowserExecutable()
}) {
  const { valid, errors, normalized } = validateGraphics(graphics);
  if (!valid) {
    throw new GraphicError(`Invalid graphics configuration: ${errors.join('; ')}`, 400, 'INVALID_GRAPHICS');
  }
  if (normalized.length === 0) return [];
  if (signal?.aborted) {
    throw new GraphicError('Graphics rendering cancelled before start.', 499, 'ABORTED');
  }

  await fs.mkdir(outputRootDir, { recursive: true });
  const serveUrl = await getOrCreateGraphicsBundle(entryPoint);

  let browser = null;
  try {
    browser = await openBrowser('chrome', {
      browserExecutable,
      logLevel: 'error'
    });

    const ordered = [...normalized].sort(
      (a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0) || a.timelineIn - b.timelineIn
    );
    const assets = [];

    for (let i = 0; i < ordered.length; i++) {
      const g = ordered[i];
      if (signal?.aborted) {
        throw new GraphicError('Graphics rendering cancelled by user.', 499, 'ABORTED');
      }
      const gfxDir = path.join(outputRootDir, `${String(i).padStart(2, '0')}-${g.id}`);
      const asset = await renderGraphicToPngSequence({
        graphic: g,
        fps,
        outputDir: gfxDir,
        serveUrl,
        browserExecutable,
        puppeteerInstance: browser,
        signal,
        onFrameProgress: (rendered, total) => {
          onProgress?.({
            graphicId: g.id,
            graphicIndex: i + 1,
            graphicCount: ordered.length,
            renderedFrames: rendered,
            totalFrames: total
          });
        }
      });
      assets.push(asset);
    }

    return assets;
  } finally {
    if (browser) {
      await browser.close({ silent: true }).catch(() => {});
    }
  }
}

async function detectPngSequencePattern(outputDir) {
  const entries = (await fs.readdir(outputDir)).filter(name => name.endsWith('.png'));
  if (entries.length === 0) return null;

  const parsed = entries
    .map(name => {
      const m = name.match(/^(.*?)(\d+)\.png$/);
      if (!m) return null;
      return { name, prefix: m[1], digits: m[2], num: Number(m[2]) };
    })
    .filter(Boolean)
    .sort((a, b) => a.num - b.num);

  if (parsed.length === 0) return null;
  const first = parsed[0];
  const padWidth = first.digits.length;
  return {
    pattern: path.join(outputDir, `${first.prefix}%0${padWidth}d.png`),
    startNumber: first.num,
    frameCount: parsed.length
  };
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}
