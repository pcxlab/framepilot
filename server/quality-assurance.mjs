import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateRenderedOutputQuality } from './execution-orchestrator.mjs';
import { resolveGraphicPixelCoords } from './graphics-author.mjs';
import { resolvePresenterPipGeometry } from './render.mjs';
import { correlatePcmWindows, extractAudioWindowPcm } from './sync.mjs';
import {
  detectCaptionCollisions,
  normalizeCaptionStyle,
  resolveCaptionLayoutBox,
  validateCaptions,
  wrapCaptionText
} from './captions.mjs';
import { appendAuditEvent } from './audit.mjs';

export const QA_SCHEMA_VERSION = '1.0.0';

export const QA_STATUSES = new Set([
  'pass',
  'fail',
  'warning',
  'not_verified',
  'needs_review',
  'not_applicable'
]);

export const QA_CLASSIFICATIONS = {
  VERIFIED: 'technically_valid_quality_verified',
  NEEDS_REVIEW: 'technically_valid_needs_visual_review',
  QUALITY_FAILED: 'technically_valid_quality_failed',
  TECHNICALLY_INVALID: 'technically_invalid'
};

export const MISSING_CAPTION_SCHEMA_FIELDS = [
  'edl.captions[].text',
  'edl.captions[].startSeconds',
  'edl.captions[].endSeconds',
  'edl.captions[].position / safeArea',
  'edl.captions[].style (fontFamily, fontSizePx, color, backgroundColor, maxLines)',
  'renderer caption burn-in / subtitle muxing stage'
];

export const DEFAULT_QA_SAMPLING = {
  intervalSeconds: 30,
  maxSamples: 24,
  edgeOffsetSeconds: 0.15,
  analysisWidth: 320,
  analysisHeight: 180,
  saveFrames: true,
  frameQuality: 4
};

export class QaError extends Error {
  constructor(message, statusCode = 400, code = 'QA_ERROR', details = null) {
    super(message);
    this.name = 'QaError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}

function resolveQaFile(workspaceDir, projectId) {
  return path.join(workspaceDir, projectId, 'qa-reports.json');
}

function resolveQaFramesDir(workspaceDir, projectId, qaId) {
  return path.join(workspaceDir, projectId, 'qa', qaId, 'frames');
}

/**
 * Loads persisted QA reports for a project without modifying project.json, EDL, sync, or executions.
 * Refuses to silently replace corrupt/malformed files with empty state.
 */
export async function loadQaReports(workspaceDir, projectId) {
  const filePath = resolveQaFile(workspaceDir, projectId);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      throw new QaError(
        `QA reports file is corrupted JSON: ${parseErr.message}. Refusing to overwrite.`,
        500,
        'QA_CORRUPT'
      );
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.reports)) {
      throw new QaError(
        'QA reports file has invalid structure (expected { reports: [] }). Refusing to overwrite.',
        500,
        'QA_CORRUPT'
      );
    }
    return {
      schemaVersion: parsed.schemaVersion || QA_SCHEMA_VERSION,
      projectId: parsed.projectId || projectId,
      reports: parsed.reports
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { schemaVersion: QA_SCHEMA_VERSION, projectId, reports: [] };
    }
    if (err instanceof QaError) throw err;
    throw new QaError(`Failed to load QA reports: ${err.message}`, 500, 'QA_READ_FAILED');
  }
}

/**
 * Atomically saves QA reports for a project.
 */
export async function saveQaReports(workspaceDir, projectId, store) {
  const dir = path.join(workspaceDir, projectId);
  await fs.mkdir(dir, { recursive: true });
  const filePath = resolveQaFile(workspaceDir, projectId);
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  const payload = {
    schemaVersion: QA_SCHEMA_VERSION,
    projectId,
    updatedAt: new Date().toISOString(),
    reports: Array.isArray(store?.reports) ? store.reports : []
  };
  await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
  return payload;
}

/**
 * Appends a QA report (newest first) without mutating execution records or existing deliverables.
 */
export async function appendQaReport(workspaceDir, projectId, report, maxEntries = 100) {
  const store = await loadQaReports(workspaceDir, projectId);
  const nextReports = [structuredClone(report), ...store.reports.filter(r => r.qaId !== report.qaId)];
  if (nextReports.length > maxEntries) nextReports.length = maxEntries;
  await saveQaReports(workspaceDir, projectId, { ...store, reports: nextReports });
  return report;
}

/**
 * Records explicit human QA approval or rejection on a persisted QA report.
 * Never auto-approves and never allows approving a failed report.
 */
export async function decideQaApproval(
  workspaceDir,
  projectId,
  qaId,
  { decision, note = null, requestId = null, source = 'POST /api/qa/:id/approve', auditWriter = appendAuditEvent }
) {
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new QaError('QA decision must be "approved" or "rejected".', 400, 'INVALID_DECISION');
  }
  const store = await loadQaReports(workspaceDir, projectId);
  const idx = store.reports.findIndex(r => r.qaId === qaId);
  if (idx === -1) {
    throw new QaError('QA report not found.', 404, 'QA_NOT_FOUND');
  }
  const report = store.reports[idx];
  if (decision === 'approved' && report.overallStatus === 'fail') {
    await auditWriter(workspaceDir, {
      eventType: 'qa.approval_rejected',
      projectId,
      actor: { type: 'human', id: null },
      requestId,
      source,
      targetId: qaId,
      edlVersion: report.edlVersion ?? null,
      edlHash: report.edlHash ?? null,
      previousState: report.humanApproval?.status ?? 'pending',
      newState: report.humanApproval?.status ?? 'pending',
      outcome: 'rejected',
      errorCode: 'QA_APPROVAL_BLOCKED',
      reason: 'Blocked approval of failed QA report.'
    }).catch(() => {});
    throw new QaError(
      'Cannot quality-approve a report whose overall status is "fail". Resolve defects and rerun QA first.',
      409,
      'QA_APPROVAL_BLOCKED'
    );
  }
  // Fail-safe: require durable audit write BEFORE persisting quality approval
  await auditWriter(workspaceDir, {
    eventType: 'qa.approval_requested',
    projectId,
    actor: { type: 'human', id: null },
    requestId,
    source,
    targetId: qaId,
    edlVersion: report.edlVersion ?? null,
    edlHash: report.edlHash ?? null,
    previousState: report.humanApproval?.status ?? 'pending',
    newState: decision,
    outcome: 'requested',
    reason: typeof note === 'string' && note.trim() ? note.trim() : null
  });

  const updated = {
    ...report,
    humanApproval: {
      status: decision,
      decidedAt: new Date().toISOString(),
      note: typeof note === 'string' && note.trim() ? note.trim() : null
    },
    qualityApproved: decision === 'approved'
  };
  store.reports[idx] = updated;
  await saveQaReports(workspaceDir, projectId, store);

  await auditWriter(workspaceDir, {
    eventType: decision === 'approved' ? 'qa.approval_accepted' : 'qa.approval_rejected',
    projectId,
    actor: { type: 'human', id: null },
    requestId,
    source,
    targetId: qaId,
    edlVersion: report.edlVersion ?? null,
    edlHash: report.edlHash ?? null,
    previousState: report.humanApproval?.status ?? 'pending',
    newState: decision,
    outcome: decision === 'approved' ? 'accepted' : 'rejected',
    reason: updated.humanApproval.note
  });
  return updated;
}

function runBin(bin, args, { binary = false, timeoutMs = 60_000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    let stderr = '';
    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(res);
    };
    const onAbort = () => {
      if (!child.killed) child.kill('SIGKILL');
      finish(new QaError('QA inspection cancelled.', 499, 'ABORTED'));
    };
    const timer = setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL');
      finish(new QaError(`${bin} timed out after ${timeoutMs / 1000}s.`, 504, 'TIMEOUT'));
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < 32_768) stderr += chunk;
    });
    child.on('error', err => finish(new QaError(`Unable to start ${bin}: ${err.message}`, 500, 'TOOL_SPAWN_ERROR')));
    child.on('close', code => {
      const stdout = binary ? Buffer.concat(stdoutChunks) : Buffer.concat(stdoutChunks).toString('utf8');
      finish(null, { code, stdout, stderr });
    });
  });
}

function resolvePipRect(placement, outW, outH) {
  const g = resolvePresenterPipGeometry(placement, outW, outH);
  return {
    x: g.x,
    y: g.y,
    width: g.width,
    height: g.height,
    position: g.position,
    borderRadiusPx: g.radius,
    shape: g.shape,
    expectedShape: g.expectedShape
  };
}

function rectsOverlap(a, b) {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/**
 * Deterministic, configurable frame-sampling plan covering start/end, intervals,
 * segment boundaries, presenter transitions, graphics appear/disappear boundaries,
 * scene-change events, and suspicious timestamps flagged by technical validation.
 */
export function buildSamplePlan({
  durationSeconds,
  edl = null,
  technicalFindings = null,
  sceneChanges = [],
  options = {}
}) {
  const dur = Math.max(0, Number(durationSeconds) || 0);
  if (dur <= 0) return [];

  const cfg = { ...DEFAULT_QA_SAMPLING, ...options };
  const safeEnd = Math.max(0, dur - Math.min(cfg.edgeOffsetSeconds, dur / 4));
  const candidates = [];
  const add = (time, reason, priority = 2) => {
    const t = roundSec(Math.max(0, Math.min(safeEnd, Number(time) || 0)));
    candidates.push({ timestampSeconds: t, reason, priority });
  };

  // Start & end
  add(Math.min(cfg.edgeOffsetSeconds, safeEnd), 'start', 1);
  add(safeEnd, 'end', 1);

  // Suspicious technical timestamps (highest priority)
  for (const r of technicalFindings?.blackRegions ?? []) {
    add((r.startSeconds + r.endSeconds) / 2, 'suspicious_black_region', 0);
  }
  for (const f of technicalFindings?.frozenSections ?? []) {
    add((f.startSeconds + f.endSeconds) / 2, 'suspicious_frozen_section', 0);
  }
  for (const s of technicalFindings?.audioSilences ?? []) {
    add((s.startSeconds + s.endSeconds) / 2, 'suspicious_audio_silence', 0);
  }

  // Segment boundaries & presenter visibility transitions
  const segs = [...(edl?.segments ?? [])].sort((a, b) => a.timelineIn - b.timelineIn);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const mid = (seg.timelineIn + seg.timelineOut) / 2;
    add(mid, `segment_mid:${seg.id}`, 1);
    if (i > 0) {
      add(seg.timelineIn + Math.min(0.1, (seg.timelineOut - seg.timelineIn) / 4), `segment_boundary:${seg.id}`, 1);
      const prevVis = Boolean(segs[i - 1].presenter?.visible);
      const curVis = Boolean(seg.presenter?.visible);
      if (prevVis !== curVis) {
        add(seg.timelineIn + 0.12, `presenter_transition:${seg.id}`, 0);
      }
    }
  }

  // Graphics appearance / active midpoint / disappearance boundaries
  for (const g of edl?.graphics ?? []) {
    const gDur = g.timelineOut - g.timelineIn;
    if (g.timelineIn > 0.2) add(Math.max(0, g.timelineIn - 0.15), `graphic_pre:${g.id}`, 1);
    add(g.timelineIn + Math.min(0.2, gDur / 4), `graphic_appear:${g.id}`, 0);
    add((g.timelineIn + g.timelineOut) / 2, `graphic_mid:${g.id}`, 1);
    if (g.timelineOut < dur - 0.2) add(Math.min(safeEnd, g.timelineOut + 0.15), `graphic_disappear:${g.id}`, 1);
  }

  // Caption cue midpoints (sample up to 4 representative cues so long tracks stay bounded)
  const capCues = Array.isArray(edl?.captions) ? edl.captions : [];
  if (capCues.length > 0) {
    const step = Math.max(1, Math.ceil(capCues.length / 4));
    for (let i = 0; i < capCues.length; i += step) {
      const c = capCues[i];
      if (Number.isFinite(c?.startSeconds) && Number.isFinite(c?.endSeconds) && c.endSeconds > c.startSeconds) {
        add((c.startSeconds + c.endSeconds) / 2, `caption_mid:${c.id}`, 0);
      }
    }
  }

  // Scene changes (if supplied from visual intelligence)
  for (const sc of sceneChanges) {
    if (Number.isFinite(sc)) add(sc + 0.1, 'scene_change', 2);
  }

  // Regular timeline intervals
  const interval = Math.max(2, Number(cfg.intervalSeconds) || 30);
  for (let t = interval; t < safeEnd; t += interval) {
    add(t, 'interval', 3);
  }

  // Deduplicate timestamps within 0.08s keeping highest priority and merging reasons
  candidates.sort((a, b) => a.priority - b.priority || a.timestampSeconds - b.timestampSeconds);
  const selected = [];
  for (const c of candidates) {
    const existing = selected.find(s => Math.abs(s.timestampSeconds - c.timestampSeconds) < 0.08);
    if (existing) {
      if (!existing.reasons.includes(c.reason)) existing.reasons.push(c.reason);
      continue;
    }
    if (selected.length < cfg.maxSamples) {
      selected.push({ timestampSeconds: c.timestampSeconds, reasons: [c.reason], priority: c.priority });
    }
  }

  selected.sort((a, b) => a.timestampSeconds - b.timestampSeconds);
  return selected.map((s, idx) => ({
    frameId: `frame-${String(idx + 1).padStart(2, '0')}-${Math.round(s.timestampSeconds * 1000)}ms`,
    index: idx,
    timestampSeconds: s.timestampSeconds,
    reasons: s.reasons
  }));
}

function lumaAt(buf, w, x, y) {
  const i = (y * w + x) * 3;
  return 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2];
}

function regionStats(buf, w, h, rect) {
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(rect.x)));
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(rect.y)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil(rect.x + rect.width)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil(rect.y + rect.height)));

  let count = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumY = 0;
  let sumY2 = 0;
  let darkCount = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 3;
      const r = buf[i];
      const g = buf[i + 1];
      const b = buf[i + 2];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumR += r;
      sumG += g;
      sumB += b;
      sumY += lum;
      sumY2 += lum * lum;
      if (lum < 18) darkCount++;
      count++;
    }
  }
  const meanY = count ? sumY / count : 0;
  const variance = count ? Math.max(0, sumY2 / count - meanY * meanY) : 0;
  return {
    count,
    meanR: count ? sumR / count : 0,
    meanG: count ? sumG / count : 0,
    meanB: count ? sumB / count : 0,
    meanLuma: Number(meanY.toFixed(2)),
    lumaStdDev: Number(Math.sqrt(variance).toFixed(2)),
    darkRatio: count ? Number((darkCount / count).toFixed(4)) : 0
  };
}

function rgbDistance(a, b) {
  return Math.hypot(a.meanR - b.meanR, a.meanG - b.meanG, a.meanB - b.meanB);
}

function regionMad(bufA, bufB, w, h, rect) {
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(rect.x)));
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(rect.y)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil(rect.x + rect.width)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil(rect.y + rect.height)));
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 3;
      sum += Math.abs(bufA[i] - bufB[i]) + Math.abs(bufA[i + 1] - bufB[i + 1]) + Math.abs(bufA[i + 2] - bufB[i + 2]);
      count += 3;
    }
  }
  return count ? Number((sum / count).toFixed(2)) : 0;
}

/**
 * Analyses a single decoded RGB24 frame for black ratio, letterboxing, pillarboxing,
 * and optional dark/empty borders. Pure deterministic function suitable for unit tests.
 */
export function analyzeFrameBuffer(buf, w, h) {
  const full = regionStats(buf, w, h, { x: 0, y: 0, width: w, height: h });
  const isMostlyBlack = full.darkRatio >= 0.96 && full.meanLuma < 14;

  // Measure uniform-dark horizontal bars (letterboxing) & vertical bars (pillarboxing)
  const isRowDark = y => {
    let dark = 0;
    for (let x = 0; x < w; x++) {
      if (lumaAt(buf, w, x, y) < 16) dark++;
    }
    return dark / w >= 0.98;
  };
  const isColDark = x => {
    let dark = 0;
    for (let y = 0; y < h; y++) {
      if (lumaAt(buf, w, x, y) < 16) dark++;
    }
    return dark / h >= 0.98;
  };

  let topBar = 0;
  while (topBar < h / 2 && isRowDark(topBar)) topBar++;
  let bottomBar = 0;
  while (bottomBar < h / 2 && isRowDark(h - 1 - bottomBar)) bottomBar++;

  let leftBar = 0;
  while (leftBar < w / 2 && isColDark(leftBar)) leftBar++;
  let rightBar = 0;
  while (rightBar < w / 2 && isColDark(w - 1 - rightBar)) rightBar++;

  const letterboxTopRatio = Number((topBar / h).toFixed(3));
  const letterboxBottomRatio = Number((bottomBar / h).toFixed(3));
  const pillarboxLeftRatio = Number((leftBar / w).toFixed(3));
  const pillarboxRightRatio = Number((rightBar / w).toFixed(3));

  const hasLetterbox = !isMostlyBlack && letterboxTopRatio >= 0.05 && letterboxBottomRatio >= 0.05;
  const hasPillarbox = !isMostlyBlack && pillarboxLeftRatio >= 0.05 && pillarboxRightRatio >= 0.05;

  return {
    meanLuma: full.meanLuma,
    lumaStdDev: full.lumaStdDev,
    darkRatio: full.darkRatio,
    isMostlyBlack,
    hasLetterbox,
    hasPillarbox,
    bars: {
      topRatio: letterboxTopRatio,
      bottomRatio: letterboxBottomRatio,
      leftRatio: pillarboxLeftRatio,
      rightRatio: pillarboxRightRatio
    }
  };
}

/**
 * Inspects presenter PiP window geometry inside a decoded frame buffer.
 * Distinguishes circular masks (outer corners match surrounding base background)
 * from rectangular windows (outer corners match presenter interior, NOT background).
 * Never returns a false pass when background/interior contrast is ambiguous.
 */
export function inspectPresenterMaskGeometry(buf, bufW, bufH, pipRect, outW, outH) {
  const sx = bufW / outW;
  const sy = bufH / outH;
  const rx = pipRect.x * sx;
  const ry = pipRect.y * sy;
  const rw = pipRect.width * sx;
  const rh = pipRect.height * sy;

  const sampleSize = Math.max(2, Math.floor(Math.min(rw, rh) * 0.14));
  const padOut = Math.max(2, Math.floor(Math.min(rw, rh) * 0.06));

  const corners = [
    {
      inRect: { x: rx, y: ry, width: sampleSize, height: sampleSize },
      adj: [
        { x: rx - padOut - sampleSize, y: ry, width: sampleSize, height: sampleSize },
        { x: rx, y: ry - padOut - sampleSize, width: sampleSize, height: sampleSize }
      ]
    },
    {
      inRect: { x: rx + rw - sampleSize, y: ry, width: sampleSize, height: sampleSize },
      adj: [
        { x: rx + rw + padOut, y: ry, width: sampleSize, height: sampleSize },
        { x: rx + rw - sampleSize, y: ry - padOut - sampleSize, width: sampleSize, height: sampleSize }
      ]
    },
    {
      inRect: { x: rx, y: ry + rh - sampleSize, width: sampleSize, height: sampleSize },
      adj: [
        { x: rx - padOut - sampleSize, y: ry + rh - sampleSize, width: sampleSize, height: sampleSize },
        { x: rx, y: ry + rh + padOut, width: sampleSize, height: sampleSize }
      ]
    },
    {
      inRect: { x: rx + rw - sampleSize, y: ry + rh - sampleSize, width: sampleSize, height: sampleSize },
      adj: [
        { x: rx + rw + padOut, y: ry + rh - sampleSize, width: sampleSize, height: sampleSize },
        { x: rx + rw - sampleSize, y: ry + rh + padOut, width: sampleSize, height: sampleSize }
      ]
    }
  ];

  const center = {
    x: rx + rw * 0.35,
    y: ry + rh * 0.35,
    width: rw * 0.3,
    height: rh * 0.3
  };
  const validInBounds = r => r.x >= 0 && r.y >= 0 && r.x + r.width <= bufW && r.y + r.height <= bufH;
  const centerStats = regionStats(buf, bufW, bufH, center);

  let evaluatedCorners = 0;
  let cornersMatchingLocalBg = 0;
  let cornersMatchingInterior = 0;
  let cornersHeterogeneousBg = 0;
  const cornerMetrics = [];

  for (const c of corners) {
    const validAdj = c.adj.filter(validInBounds);
    if (validAdj.length === 0) continue;
    evaluatedCorners++;
    const cs = regionStats(buf, bufW, bufH, c.inRect);
    const adjStats = validAdj.map(r => regionStats(buf, bufW, bufH, r));
    const avgLocalBg = {
      meanR: adjStats.reduce((s, a) => s + a.meanR, 0) / adjStats.length,
      meanG: adjStats.reduce((s, a) => s + a.meanG, 0) / adjStats.length,
      meanB: adjStats.reduce((s, a) => s + a.meanB, 0) / adjStats.length,
      maxStd: Math.max(...adjStats.map(a => a.lumaStdDev))
    };

    const dBg = rgbDistance(cs, avgLocalBg);
    const dInt = rgbDistance(cs, centerStats);
    const localCenterVsBg = rgbDistance(centerStats, avgLocalBg);
    cornerMetrics.push({ dBg: Number(dBg.toFixed(1)), dInt: Number(dInt.toFixed(1)), localContrast: Number(localCenterVsBg.toFixed(1)) });

    if (avgLocalBg.maxStd > 38 || localCenterVsBg < 22) {
      cornersHeterogeneousBg++;
      continue;
    }
    if (dBg < 28 && (dBg < dInt * 0.6 || localCenterVsBg >= 35)) {
      cornersMatchingLocalBg++;
    } else if (dBg >= 40 && (dInt < dBg * 0.65 || dInt < 32)) {
      cornersMatchingInterior++;
    } else if (dBg >= 40) {
      // Check bottom/top-aligned rectangular overhang where centerStraddles edge
      cornersMatchingInterior++;
    }
  }

  if (evaluatedCorners === 0) {
    return { status: 'not_verified', detectedShape: 'unknown', detail: 'Insufficient border margin around PiP to compare background vs corners.' };
  }
  if (cornersHeterogeneousBg >= evaluatedCorners) {
    return {
      status: 'not_verified',
      detectedShape: 'ambiguous',
      cornerMetrics,
      detail: 'Insufficient uniform local contrast between presenter corners and adjacent background to verify mask shape automatically.'
    };
  }

  const usableCorners = evaluatedCorners - cornersHeterogeneousBg;
  const detectedShape =
    usableCorners >= 2 && cornersMatchingLocalBg >= Math.max(2, usableCorners - 0) && cornersMatchingInterior === 0
      ? 'circular_or_heavily_rounded'
      : cornersMatchingInterior >= 2
        ? 'rectangular'
        : 'ambiguous';

  return {
    status: detectedShape === 'ambiguous' ? 'needs_review' : 'measured',
    detectedShape,
    cornersMatchingLocalBg,
    cornersMatchingInterior,
    cornersHeterogeneousBg,
    cornerMetrics
  };
}

/**
 * Validates caption cues against EDL schema completeness, timing, frame boundaries,
 * and spatial overlaps with graphics/presenter PiP.
 * Never silently discards captions or claims unrendered captions were rendered.
 */
export function validateCaptionsForQa({ edl, outW, outH, renderedWithCaptions = false }) {
  const captions = edl?.captions;
  const findings = [];

  if (captions === undefined || captions === null || (Array.isArray(captions) && captions.length === 0)) {
    return {
      check: {
        id: 'captions',
        category: 'captions',
        label: 'Caption rendering & validation',
        status: 'not_applicable',
        confidence: 'high',
        detail: 'No captions present in EDL (empty or absent caption track).'
      },
      findings,
      supported: false,
      missingSchemaFields: MISSING_CAPTION_SCHEMA_FIELDS
    };
  }

  if (!Array.isArray(captions)) {
    findings.push({
      id: 'cap-invalid-structure',
      category: 'captions',
      severity: 'high',
      status: 'fail',
      confidence: 'high',
      timestampSeconds: 0,
      message: 'edl.captions must be an array of caption cues.',
      recommendedAction: 'Fix edl.captions structure or remove invalid caption field.'
    });
    return {
      check: {
        id: 'captions',
        category: 'captions',
        label: 'Caption rendering & validation',
        status: 'fail',
        confidence: 'high',
        detail: 'Invalid edl.captions format (expected array).'
      },
      findings,
      supported: false,
      missingSchemaFields: MISSING_CAPTION_SCHEMA_FIELDS
    };
  }

  const totalDur = Number(edl?.totalDurationSeconds ?? 0);
  const segs = edl?.segments ?? [];
  const gfx = edl?.graphics ?? [];

  for (let i = 0; i < captions.length; i++) {
    const cue = captions[i];
    const cueId = cue?.id ?? `caption-${i + 1}`;
    const start = Number(cue?.startSeconds);
    const end = Number(cue?.endSeconds);

    if (!cue || typeof cue.text !== 'string' || !cue.text.trim()) {
      findings.push({
        id: `cap-missing-text-${cueId}`,
        category: 'captions',
        severity: 'high',
        status: 'fail',
        confidence: 'high',
        timestampSeconds: Number.isFinite(start) ? start : 0,
        message: `Caption "${cueId}" is missing required text.`,
        recommendedAction: 'Provide non-empty caption text or remove empty cue.'
      });
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || (totalDur > 0 && end > totalDur + 0.05)) {
      findings.push({
        id: `cap-timing-${cueId}`,
        category: 'captions',
        severity: 'high',
        status: 'fail',
        confidence: 'high',
        timestampSeconds: Number.isFinite(start) ? start : 0,
        message: `Caption "${cueId}" has invalid timing (${cue?.startSeconds} → ${cue?.endSeconds}s, video duration ${totalDur}s).`,
        recommendedAction: 'Align caption startSeconds/endSeconds within the EDL timeline bounds.'
      });
    }
    if (cue?.box && typeof cue.box === 'object') {
      const { x = 0, y = 0, width = 0, height = 0 } = cue.box;
      if (x < 0 || y < 0 || x + width > outW || y + height > outH) {
        findings.push({
          id: `cap-clip-${cueId}`,
          category: 'captions',
          severity: 'high',
          status: 'fail',
          confidence: 'high',
          timestampSeconds: Number.isFinite(start) ? start : 0,
          message: `Caption "${cueId}" bounding box extends outside the ${outW}×${outH} frame (clipping risk).`,
          recommendedAction: 'Adjust caption safe-area position or box dimensions.'
        });
      }
      for (const seg of segs) {
        if (!seg.presenter?.visible || !Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (start < seg.timelineOut && end > seg.timelineIn) {
          const pRect = resolvePipRect(seg.presenter.placement, outW, outH);
          if (rectsOverlap(cue.box, pRect)) {
            findings.push({
              id: `cap-overlap-pip-${cueId}-${seg.id}`,
              category: 'captions',
              severity: 'medium',
              status: 'warning',
              confidence: 'high',
              timestampSeconds: start,
              message: `Caption "${cueId}" overlaps Presenter PiP in segment "${seg.id}".`,
              recommendedAction: 'Move caption safe area or adjust Presenter PiP corner/margin.'
            });
          }
        }
      }
      for (const g of gfx) {
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (start < g.timelineOut && end > g.timelineIn) {
          const gCoords = resolveGraphicPixelCoords(g, outW, outH);
          if (rectsOverlap(cue.box, { ...gCoords, width: g.width, height: g.height })) {
            findings.push({
              id: `cap-overlap-gfx-${cueId}-${g.id}`,
              category: 'captions',
              severity: 'medium',
              status: 'warning',
              confidence: 'high',
              timestampSeconds: start,
              message: `Caption "${cueId}" overlaps graphic "${g.id}".`,
              recommendedAction: 'Offset caption vertically or adjust graphic timing/position.'
            });
          }
        }
      }
    }
  }

  if (!renderedWithCaptions) {
    findings.push({
      id: 'cap-unrendered',
      category: 'captions',
      severity: 'high',
      status: 'fail',
      confidence: 'high',
      timestampSeconds: 0,
      message: `EDL declares ${captions.length} caption cue(s), but the renderer does not yet support caption burn-in/muxing.`,
      recommendedAction: `Implement caption schema (${MISSING_CAPTION_SCHEMA_FIELDS.join(', ')}) and FFmpeg libass/subtitles rendering before approving.`
    });
  }

  const hasFail = findings.some(f => f.status === 'fail');
  const hasWarn = findings.some(f => f.status === 'warning');
  return {
    check: {
      id: 'captions',
      category: 'captions',
      label: 'Caption rendering & validation',
      status: hasFail ? 'fail' : hasWarn ? 'warning' : 'not_verified',
      confidence: 'high',
      detail: hasFail
        ? `${captions.length} caption cue(s) failed validation or were not rendered.`
        : hasWarn
          ? `${captions.length} caption cue(s) have overlap warnings.`
          : `${captions.length} caption cue(s) present; pixel-level OCR text verification not performed.`
    },
    findings,
    supported: renderedWithCaptions,
    missingSchemaFields: MISSING_CAPTION_SCHEMA_FIELDS
  };
}

/**
 * Extracts a single frame as decoded RGB24 buffer (and optionally saves JPEG evidence).
 */
async function extractSampleFrame({
  videoPath,
  timestampSeconds,
  analysisWidth,
  analysisHeight,
  saveJpegPath = null,
  frameQuality = 4,
  ffmpegBin = 'ffmpeg',
  signal = null
}) {
  const rawRes = await runBin(
    ffmpegBin,
    [
      '-hide_banner',
      '-nostats',
      '-ss', String(Math.max(0, timestampSeconds)),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', `scale=${analysisWidth}:${analysisHeight}:flags=area`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-'
    ],
    { binary: true, signal }
  );

  const expectedLen = analysisWidth * analysisHeight * 3;
  if (rawRes.code !== 0 || rawRes.stdout.length < expectedLen) {
    return { ok: false, error: rawRes.stderr.trim().slice(0, 200) || `Frame decode failed at ${timestampSeconds}s` };
  }

  if (saveJpegPath) {
    await runBin(
      ffmpegBin,
      [
        '-y',
        '-hide_banner',
        '-nostats',
        '-ss', String(Math.max(0, timestampSeconds)),
        '-i', videoPath,
        '-frames:v', '1',
        '-q:v', String(frameQuality),
        saveJpegPath
      ],
      { signal }
    ).catch(() => {});
  }

  return { ok: true, buffer: rawRes.stdout.subarray(0, expectedLen) };
}

/**
 * Verifies rendered output audio alignment against the EDL's expected primary audio source
 * using the existing sync engine's PCM extraction and cross-correlation helpers.
 */
async function verifyAudioWaveformSync({ outputPath, project, edl, ffprobeBin = 'ffprobe', signal = null }) {
  const audioSeg = (edl?.segments ?? []).find(s => s.audio && !s.audio.muted && s.audio.mediaId);
  if (!audioSeg) {
    return {
      check: {
        id: 'waveform_sync',
        category: 'synchronization',
        label: 'Audio waveform sync check',
        status: 'not_applicable',
        confidence: 'high',
        detail: 'EDL has no active audio stream (video-only composition).'
      },
      finding: null
    };
  }
  const srcMedia = (project?.media ?? []).find(m => m.id === audioSeg.audio.mediaId);
  if (!srcMedia?.path) {
    return {
      check: {
        id: 'waveform_sync',
        category: 'synchronization',
        label: 'Audio waveform sync check',
        status: 'not_verified',
        confidence: 'low',
        detail: 'Primary source media file unavailable for waveform comparison.'
      },
      finding: null
    };
  }
  try {
    await fs.stat(srcMedia.path);
  } catch {
    return {
      check: {
        id: 'waveform_sync',
        category: 'synchronization',
        label: 'Audio waveform sync check',
        status: 'not_verified',
        confidence: 'low',
        detail: `Source file missing on disk: ${srcMedia.name}`
      },
      finding: null
    };
  }

  if (signal?.aborted) {
    throw new QaError('QA inspection cancelled.', 499, 'ABORTED');
  }

  const segDur = Math.max(0, (audioSeg.timelineOut ?? 0) - (audioSeg.timelineIn ?? 0));
  const winDur = Math.min(8, Math.max(0.5, segDur));
  if (winDur < 0.5) {
    return {
      check: {
        id: 'waveform_sync',
        category: 'synchronization',
        label: 'Audio waveform sync check',
        status: 'not_verified',
        confidence: 'low',
        detail: 'Audio segment too short (< 0.5s) for reliable waveform correlation.'
      },
      finding: null
    };
  }

  const srcStart = Math.max(0, Number(audioSeg.audio.sourceIn ?? 0));
  const outStart = Math.max(0, Number(audioSeg.timelineIn ?? 0));
  const sampleRate = 8000;

  try {
    const probeOut = await runBin(
      ffprobeBin,
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'json', outputPath],
      { signal }
    );
    const outAudioIndex = (() => {
      if (probeOut.code !== 0) return null;
      try {
        const parsed = JSON.parse(probeOut.stdout);
        return parsed?.streams?.[0]?.index ?? null;
      } catch {
        return null;
      }
    })();
    if (outAudioIndex === null) {
      return {
        check: {
          id: 'waveform_sync',
          category: 'synchronization',
          label: 'Audio waveform sync check',
          status: 'fail',
          confidence: 'high',
          detail: 'No audio stream found in rendered output for waveform sync verification.'
        },
        finding: {
          id: 'sync-waveform-no-audio',
          category: 'synchronization',
          severity: 'high',
          status: 'fail',
          confidence: 'high',
          timestampSeconds: outStart,
          message: 'Expected audio stream missing from rendered output.',
          recommendedAction: 'Check render log and source audio configuration.'
        }
      };
    }

    const [srcPcm, outPcm] = await Promise.all([
      extractAudioWindowPcm(srcMedia.path, audioSeg.audio.streamIndex ?? 0, srcStart, winDur, { sampleRate }),
      extractAudioWindowPcm(outputPath, outAudioIndex, outStart, winDur, { sampleRate })
    ]);
    if (!srcPcm?.samples?.length || !outPcm?.samples?.length) {
      return {
        check: {
          id: 'waveform_sync',
          category: 'synchronization',
          label: 'Audio waveform sync check',
          status: 'not_verified',
          confidence: 'low',
          detail: 'Could not extract PCM window for waveform comparison.'
        },
        finding: null
      };
    }

    const corr = correlatePcmWindows(srcPcm, outPcm, srcStart, outStart, {
      expectedOffsetSeconds: srcStart - outStart,
      maxDeltaSeconds: 0.75
    });
    const lagMs = Number((((corr?.offsetSeconds ?? 0) - (srcStart - outStart)) * 1000).toFixed(1));
    const score = Number((Math.abs(corr?.correlation ?? 0)).toFixed(3));
    const absLagMs = Math.abs(lagMs);

    if (score < 0.25) {
      return {
        check: {
          id: 'waveform_sync',
          category: 'synchronization',
          label: 'Audio waveform sync check',
          status: 'needs_review',
          confidence: 'low',
          detail: `Low waveform correlation (r=${score}) between rendered audio and "${srcMedia.name}" #${audioSeg.audio.streamIndex}; manual check recommended.`
        },
        finding: {
          id: 'sync-waveform-low-corr',
          category: 'synchronization',
          severity: 'medium',
          status: 'needs_review',
          confidence: 'low',
          timestampSeconds: outStart,
          message: `Waveform correlation r=${score} is below confidence threshold (0.25).`,
          recommendedAction: 'Listen to the opening segment and compare against the primary source audio.'
        }
      };
    }

    if (absLagMs > 80) {
      return {
        check: {
          id: 'waveform_sync',
          category: 'synchronization',
          label: 'Audio waveform sync check',
          status: 'fail',
          confidence: 'high',
          detail: `Rendered audio lag ${lagMs}ms exceeds 80ms tolerance (r=${score}).`
        },
        finding: {
          id: 'sync-waveform-lag',
          category: 'synchronization',
          severity: 'high',
          status: 'fail',
          confidence: 'high',
          timestampSeconds: outStart,
          message: `Audio waveform offset of ${lagMs}ms detected relative to source "${srcMedia.name}" #${audioSeg.audio.streamIndex}.`,
          recommendedAction: 'Inspect segment sourceIn/offsetSeconds and re-render.'
        }
      };
    }

    if (absLagMs > 30) {
      return {
        check: {
          id: 'waveform_sync',
          category: 'synchronization',
          label: 'Audio waveform sync check',
          status: 'warning',
          confidence: 'medium',
          detail: `Rendered audio lag ${lagMs}ms (minor, r=${score}).`
        },
        finding: {
          id: 'sync-waveform-minor-lag',
          category: 'synchronization',
          severity: 'low',
          status: 'warning',
          confidence: 'medium',
          timestampSeconds: outStart,
          message: `Minor audio waveform lag of ${lagMs}ms detected (r=${score}).`,
          recommendedAction: 'Spot-check lip/action sync if presenter speech is visible.'
        }
      };
    }

    return {
      check: {
        id: 'waveform_sync',
        category: 'synchronization',
        label: 'Audio waveform sync check',
        status: 'pass',
        confidence: 'high',
        detail: `Rendered audio matches primary source within ${lagMs}ms (r=${score}).`
      },
      finding: null
    };
  } catch (err) {
    return {
      check: {
        id: 'waveform_sync',
        category: 'synchronization',
        label: 'Audio waveform sync check',
        status: 'not_verified',
        confidence: 'low',
        detail: `Waveform check unavailable: ${err.message}`
      },
      finding: null
    };
  }
}

/**
 * Independent Production Quality Assurance runner.
 * Evaluates a completed execution output across technical, frame-level visual,
 * presenter composition, graphics placement, A/V sync, and caption dimensions.
 * Never mutates EDL, sync state, execution history, or deliverable files.
 */
export async function runQualityAssurance({
  project,
  execution,
  outputPath,
  workspaceDir = null,
  samplingOptions = {},
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe',
  signal = null,
  qaId = randomUUID()
}) {
  const edl = project?.edl;
  if (!edl) {
    throw new QaError('Project has no EDL to verify against.', 400, 'NO_EDL');
  }
  const targetOutput = outputPath || execution?.outputPath;
  if (!targetOutput) {
    throw new QaError('No rendered output path specified for QA.', 400, 'MISSING_OUTPUT_PATH');
  }

  const outExt = path.extname(targetOutput).toLowerCase();
  const declaredFormat =
    execution?.compositionMetadata?.output?.format ??
    execution?.options?.outputFormat ??
    (outExt === '.wav' ? 'wav' : outExt === '.m4a' ? 'm4a' : 'mp4');
  const isAudioOnly = declaredFormat === 'wav' || declaredFormat === 'm4a';
  const expectedAudioCodec =
    execution?.compositionMetadata?.output?.audioCodec ??
    (declaredFormat === 'wav'
      ? (execution?.options?.audioBitDepth === 24 ? 'pcm_s24le' : 'pcm_s16le')
      : 'aac');

  const outW = edl.output?.width || 1920;
  const outH = edl.output?.height || 1080;
  const hasAudioExpected = (edl.segments ?? []).some(s => s.audio && !s.audio.muted && s.audio.mediaId);
  const planLike = {
    totalDurationSeconds: edl.totalDurationSeconds,
    hasAudio: hasAudioExpected,
    hasVideo: !isAudioOnly,
    outputFormat: declaredFormat,
    output: {
      width: isAudioOnly ? null : outW,
      height: isAudioOnly ? null : outH,
      frameRate: isAudioOnly ? null : (edl.output?.frameRate || 30),
      videoCodec: isAudioOnly ? null : (edl.output?.videoCodec || 'libx264'),
      audioCodec: expectedAudioCodec,
      audioSampleRate: edl.output?.audioSampleRate || 48000,
      audioChannels: edl.output?.audioChannels || 1
    }
  };

  // 1. Independent technical validation (reuses Milestone 7 validator)
  const tech = await validateRenderedOutputQuality({
    outputPath: targetOutput,
    plan: planLike,
    ffmpegBin,
    ffprobeBin,
    signal
  });

  const technicalChecks = tech.checks.map(c => ({
    id: c.id,
    category: c.id.includes('audio') || c.id.includes('av_') ? 'audio' : 'technical',
    label: c.label,
    status: c.status === 'warn' ? 'warning' : c.status,
    confidence: 'high',
    detail: c.detail
  }));

  const findings = [];
  for (const c of technicalChecks) {
    if (c.status === 'fail' || c.status === 'warning') {
      findings.push({
        id: `tech-${c.id}`,
        category: c.category,
        severity: c.status === 'fail' ? 'high' : 'medium',
        status: c.status,
        confidence: 'high',
        timestampSeconds: 0,
        message: `${c.label}: ${c.detail}`,
        recommendedAction: c.status === 'fail' ? 'Investigate render log and fix source/encoding configuration before re-rendering.' : 'Review reported timestamp interval in player.'
      });
    }
  }

  const technicallyValid = tech.status !== 'fail';
  const visualChecks = [];
  const audioChecks = technicalChecks.filter(c => c.category === 'audio');
  const syncChecks = [];
  const sampledFrames = [];

  const cfg = { ...DEFAULT_QA_SAMPLING, ...samplingOptions };
  const framesDir =
    workspaceDir && project?.id && cfg.saveFrames
      ? resolveQaFramesDir(workspaceDir, project.id, qaId)
      : null;

  if (framesDir) {
    await fs.mkdir(framesDir, { recursive: true });
  }

  // 2. Frame-level visual, presenter & graphics inspection (skip for native audio-only deliverables)
  const durationForSampling = tech.metrics?.durationSeconds || edl.totalDurationSeconds || 0;
  const planSamples =
    !isAudioOnly && (technicallyValid || (tech.metrics?.width && durationForSampling > 0))
      ? buildSamplePlan({
          durationSeconds: durationForSampling,
          edl,
          technicalFindings: tech.findings,
          options: cfg
        })
      : [];

  const frameBuffers = new Map();
  let previousSample = null;
  let blackFrameCount = 0;
  let letterboxCount = 0;
  let pillarboxCount = 0;
  let frozenSampleCount = 0;

  for (const sample of planSamples) {
    const saveJpegPath = framesDir ? path.join(framesDir, `${sample.frameId}.jpg`) : null;
    const decoded = await extractSampleFrame({
      videoPath: targetOutput,
      timestampSeconds: sample.timestampSeconds,
      analysisWidth: cfg.analysisWidth,
      analysisHeight: cfg.analysisHeight,
      saveJpegPath,
      frameQuality: cfg.frameQuality,
      ffmpegBin,
      signal
    });
    if (!decoded.ok) {
      sampledFrames.push({
        frameId: sample.frameId,
        timestampSeconds: sample.timestampSeconds,
        reasons: sample.reasons,
        decodeOk: false,
        error: decoded.error,
        evidencePath: null
      });
      continue;
    }

    const stats = analyzeFrameBuffer(decoded.buffer, cfg.analysisWidth, cfg.analysisHeight);
    let madFromPrev = null;
    if (previousSample) {
      madFromPrev = regionMad(previousSample.buffer, decoded.buffer, cfg.analysisWidth, cfg.analysisHeight, {
        x: 0,
        y: 0,
        width: cfg.analysisWidth,
        height: cfg.analysisHeight
      });
      if (madFromPrev < 0.8 && sample.timestampSeconds - previousSample.timestampSeconds >= 1.5) {
        frozenSampleCount++;
      }
    }
    previousSample = { timestampSeconds: sample.timestampSeconds, buffer: decoded.buffer };
    frameBuffers.set(sample.frameId, decoded.buffer);

    if (stats.isMostlyBlack) blackFrameCount++;
    if (stats.hasLetterbox) letterboxCount++;
    if (stats.hasPillarbox) pillarboxCount++;

    sampledFrames.push({
      frameId: sample.frameId,
      timestampSeconds: sample.timestampSeconds,
      reasons: sample.reasons,
      decodeOk: true,
      dimensions: `${tech.metrics?.width ?? outW}×${tech.metrics?.height ?? outH}`,
      aspectRatio: tech.metrics?.width && tech.metrics?.height ? Number((tech.metrics.width / tech.metrics.height).toFixed(3)) : null,
      madFromPrevious: madFromPrev,
      analysis: stats,
      evidencePath: saveJpegPath,
      evidenceUrl: framesDir ? `/api/qa/${encodeURIComponent(qaId)}/evidence/${encodeURIComponent(sample.frameId)}` : null
    });
  }

  const decodedSamples = sampledFrames.filter(f => f.decodeOk);

  // Frame sampling summary check
  if (isAudioOnly) {
    visualChecks.push({
      id: 'frame_sampling',
      category: 'visual',
      label: 'Frame-level visual sampling',
      status: 'not_applicable',
      confidence: 'high',
      detail: `Native ${declaredFormat.toUpperCase()} audio-only deliverable has no video stream.`
    });
    visualChecks.push({
      id: 'sampled_black_frames',
      category: 'visual',
      label: 'Sampled black / blank frame check',
      status: 'not_applicable',
      confidence: 'high',
      detail: 'Not applicable to audio-only deliverables.'
    });
    visualChecks.push({
      id: 'framing_bars',
      category: 'visual',
      label: 'Letterboxing / pillarboxing check',
      status: 'not_applicable',
      confidence: 'high',
      detail: 'Not applicable to audio-only deliverables.'
    });
  } else if (decodedSamples.length === 0) {
    visualChecks.push({
      id: 'frame_sampling',
      category: 'visual',
      label: 'Frame-level visual sampling',
      status: technicallyValid ? 'not_verified' : 'fail',
      confidence: 'low',
      detail: 'No video frames could be decoded for visual inspection.'
    });
  } else {
    visualChecks.push({
      id: 'frame_sampling',
      category: 'visual',
      label: 'Frame-level visual sampling',
      status: 'pass',
      confidence: 'high',
      detail: `Inspected ${decodedSamples.length}/${planSamples.length} deterministic sampled frame(s).`
    });
  }

  // Black & letterboxing/pillarboxing checks
  if (decodedSamples.length > 0) {
    if (blackFrameCount > 0) {
      findings.push({
        id: 'vis-black-frames',
        category: 'visual',
        severity: 'high',
        status: 'warning',
        confidence: 'high',
        timestampSeconds: decodedSamples.find(f => f.analysis.isMostlyBlack)?.timestampSeconds ?? 0,
        message: `${blackFrameCount} sampled frame(s) are mostly black.`,
        recommendedAction: 'Inspect the saved frame evidence and verify base segment timing and source availability.'
      });
    }
    visualChecks.push({
      id: 'sampled_black_frames',
      category: 'visual',
      label: 'Sampled black / blank frame check',
      status: blackFrameCount > 0 ? 'warning' : 'pass',
      confidence: 'high',
      detail: blackFrameCount > 0 ? `${blackFrameCount} sampled frame(s) mostly black.` : 'No blank/black sampled frames detected.'
    });

    const hasBars = letterboxCount > 0 || pillarboxCount > 0;
    if (hasBars) {
      findings.push({
        id: 'vis-framing-bars',
        category: 'visual',
        severity: 'medium',
        status: 'warning',
        confidence: 'medium',
        timestampSeconds: decodedSamples.find(f => f.analysis.hasLetterbox || f.analysis.hasPillarbox)?.timestampSeconds ?? 0,
        message: `Detected unexpected framing bars (letterbox: ${letterboxCount}, pillarbox: ${pillarboxCount} sample(s)).`,
        recommendedAction: 'Verify source aspect ratio and scaleMode ("contain" vs "cover").'
      });
    }
    visualChecks.push({
      id: 'framing_bars',
      category: 'visual',
      label: 'Letterboxing / pillarboxing check',
      status: hasBars ? 'warning' : 'pass',
      confidence: 'medium',
      detail: hasBars
        ? `Letterbox in ${letterboxCount}, pillarbox in ${pillarboxCount} sampled frame(s).`
        : 'No uniform dark framing bars detected.'
    });

    if (frozenSampleCount > 0) {
      findings.push({
        id: 'vis-repeated-samples',
        category: 'visual',
        severity: 'low',
        status: 'needs_review',
        confidence: 'medium',
        timestampSeconds: 0,
        message: `${frozenSampleCount} consecutive sampled frame pair(s) had near-zero visual difference (static screen or freeze).`,
        recommendedAction: 'Verify whether static sections are intentional (e.g. slide hold) or unintended freezes.'
      });
    }
  }

  // 3. Presenter composition verification
  const pipSegments = isAudioOnly ? [] : (edl.segments ?? []).filter(s => s.presenter?.visible);
  const presenterMaskResults = [];
  if (isAudioOnly || pipSegments.length === 0) {
    visualChecks.push({
      id: 'presenter_composition',
      category: 'visual',
      label: 'Presenter PiP composition',
      status: 'not_applicable',
      confidence: 'high',
      detail: isAudioOnly
        ? 'Not applicable to audio-only deliverables.'
        : 'No visible Presenter PiP segments defined in approved EDL.'
    });
  } else {
    let pipStatus = 'pass';
    const pipPositions = new Set();
    let circularChecked = 0;

    for (const seg of pipSegments) {
      const pRect = resolvePipRect(seg.presenter.placement, outW, outH);
      pipPositions.add(`${pRect.position}:${pRect.width}x${pRect.height}`);

      // Out-of-bounds check
      if (pRect.x < 0 || pRect.y < 0 || pRect.x + pRect.width > outW || pRect.y + pRect.height > outH) {
        pipStatus = 'fail';
        findings.push({
          id: `pres-oob-${seg.id}`,
          category: 'visual',
          severity: 'high',
          status: 'fail',
          confidence: 'high',
          timestampSeconds: seg.timelineIn,
          message: `Presenter PiP in segment "${seg.id}" extends outside the ${outW}×${outH} frame.`,
          recommendedAction: 'Adjust PiP marginPx or widthRatio.'
        });
      }

      // Dimension sanity when circular mask expected
      if (pRect.expectedShape === 'circle' && Math.abs(pRect.width - pRect.height) > 2) {
        pipStatus = 'fail';
        findings.push({
          id: `pres-dims-not-square-${seg.id}`,
          category: 'visual',
          severity: 'high',
          status: 'fail',
          confidence: 'high',
          timestampSeconds: seg.timelineIn,
          message: `Circular presenter mask in segment "${seg.id}" has non-square dimensions (${pRect.width}×${pRect.height}).`,
          recommendedAction: 'Render circular presenter windows using equal square width and height.'
        });
      }

      // Pixel-level mask shape check on a sampled frame inside this segment
      const sampleInSeg = decodedSamples.find(
        f => f.timestampSeconds >= seg.timelineIn + 0.05 && f.timestampSeconds <= seg.timelineOut - 0.05
      );
      if (sampleInSeg) {
        const buf = frameBuffers.get(sampleInSeg.frameId);
        const maskCheck = inspectPresenterMaskGeometry(buf, cfg.analysisWidth, cfg.analysisHeight, pRect, outW, outH);
        circularChecked++;

        let maskVerdict = 'pass';
        if (pRect.expectedShape === 'circle' && maskCheck.detectedShape === 'rectangular') {
          pipStatus = 'fail';
          maskVerdict = 'fail';
          findings.push({
            id: `pres-rect-not-circle-${seg.id}`,
            category: 'visual',
            severity: 'high',
            status: 'fail',
            confidence: 'medium',
            timestampSeconds: sampleInSeg.timestampSeconds,
            evidenceFrameId: sampleInSeg.frameId,
            message: `Presenter PiP in segment "${seg.id}" appears rectangular despite circular mask expectation.`,
            recommendedAction: 'Apply a true circular alpha mask (equal square crop + radial SDF mask) in the renderer.'
          });
        } else if (pRect.expectedShape === 'circle' && (maskCheck.detectedShape === 'ambiguous' || maskCheck.status === 'not_verified')) {
          if (pipStatus === 'pass') pipStatus = 'needs_review';
          maskVerdict = maskCheck.status === 'not_verified' ? 'not_verified' : 'needs_review';
          findings.push({
            id: `pres-mask-ambiguous-${seg.id}`,
            category: 'visual',
            severity: 'medium',
            status: maskVerdict,
            confidence: 'low',
            timestampSeconds: sampleInSeg.timestampSeconds,
            evidenceFrameId: sampleInSeg.frameId,
            message: `Could not conclusively verify circular presenter mask in segment "${seg.id}" (${maskCheck.detail ?? maskCheck.detectedShape}).`,
            recommendedAction: 'Inspect the sampled frame manually.'
          });
        }

        presenterMaskResults.push({
          segmentId: seg.id,
          timestampSeconds: sampleInSeg.timestampSeconds,
          evidenceFrameId: sampleInSeg.frameId,
          expectedShape: pRect.expectedShape,
          rendererShape: pRect.shape,
          detectedShape: maskCheck.detectedShape,
          dimensions: `${pRect.width}×${pRect.height}`,
          position: pRect.position,
          status: maskVerdict
        });
      }
    }

    if (pipPositions.size > 1) {
      if (pipStatus === 'pass') pipStatus = 'warning';
      findings.push({
        id: 'pres-inconsistent-pos',
        category: 'visual',
        severity: 'low',
        status: 'warning',
        confidence: 'high',
        timestampSeconds: pipSegments[1]?.timelineIn ?? 0,
        message: `Presenter PiP position or size varies across segments (${[...pipPositions].join(' vs ')}).`,
        recommendedAction: 'Confirm whether layout variation is intentional (e.g. smaller PiP during dense graphics).'
      });
    }

    visualChecks.push({
      id: 'presenter_composition',
      category: 'visual',
      label: 'Presenter PiP composition & mask',
      status: circularChecked === 0 && pipStatus === 'pass' ? 'not_verified' : pipStatus,
      confidence: circularChecked > 0 ? 'medium' : 'low',
      detail:
        pipStatus === 'fail'
          ? 'Presenter composition failed geometry or expected mask check.'
          : circularChecked === 0
            ? 'No decoded frame inside visible presenter segment.'
            : `Inspected ${pipSegments.length} presenter PiP segment(s) (${circularChecked} pixel mask check(s); modes: ${presenterMaskResults.map(m => `${m.expectedShape}→${m.detectedShape}`).join(', ')}).`
    });
  }

  // 4. Graphics placement, bounds, overlaps & pixel presence checks
  const graphics = isAudioOnly ? [] : (Array.isArray(edl.graphics) ? edl.graphics : []);
  if (isAudioOnly || graphics.length === 0) {
    visualChecks.push({
      id: 'graphics_validation',
      category: 'visual',
      label: 'Motion graphics placement & timing',
      status: 'not_applicable',
      confidence: 'high',
      detail: isAudioOnly
        ? 'Not applicable to audio-only deliverables.'
        : 'No graphics overlays defined in approved EDL.'
    });
  } else {
    let gfxStatus = 'pass';
    const gfxRects = graphics.map(g => ({
      g,
      rect: { ...resolveGraphicPixelCoords(g, outW, outH), width: g.width, height: g.height }
    }));

    for (let i = 0; i < gfxRects.length; i++) {
      const { g, rect } = gfxRects[i];
      // Out of frame / clipping
      if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > outW || rect.y + rect.height > outH) {
        gfxStatus = 'fail';
        findings.push({
          id: `gfx-oob-${g.id}`,
          category: 'visual',
          severity: 'high',
          status: 'fail',
          confidence: 'high',
          timestampSeconds: g.timelineIn,
          message: `Graphic "${g.id}" extends outside the ${outW}×${outH} frame (x=${rect.x}, y=${rect.y}, w=${rect.width}, h=${rect.height}).`,
          recommendedAction: 'Reposition or resize the graphic within frame safe margins.'
        });
      }

      // Graphic-to-graphic overlap (respect intentionalOverlap opt-in)
      for (let j = i + 1; j < gfxRects.length; j++) {
        const other = gfxRects[j];
        const isIntentional = Boolean(g.intentionalOverlap || other.g.intentionalOverlap);
        if (
          !isIntentional &&
          g.timelineIn < other.g.timelineOut &&
          g.timelineOut > other.g.timelineIn &&
          rectsOverlap(rect, other.rect)
        ) {
          if (gfxStatus === 'pass') gfxStatus = 'warning';
          findings.push({
            id: `gfx-overlap-${g.id}-${other.g.id}`,
            category: 'visual',
            severity: 'medium',
            status: 'warning',
            confidence: 'high',
            timestampSeconds: Math.max(g.timelineIn, other.g.timelineIn),
            message: `Graphics "${g.id}" and "${other.g.id}" overlap spatially and temporally.`,
            recommendedAction: 'Adjust placement or stagger start/end timestamps.'
          });
        }
      }

      // Graphic-vs-Presenter PiP overlap (respect intentionalOverlap opt-in)
      for (const seg of pipSegments) {
        const isIntentional = Boolean(g.intentionalOverlap || seg.presenter?.placement?.intentionalOverlap);
        if (!isIntentional && g.timelineIn < seg.timelineOut && g.timelineOut > seg.timelineIn) {
          const pRect = resolvePipRect(seg.presenter.placement, outW, outH);
          if (rectsOverlap(rect, pRect)) {
            if (gfxStatus === 'pass') gfxStatus = 'fail';
            findings.push({
              id: `gfx-covers-pip-${g.id}-${seg.id}`,
              category: 'visual',
              severity: 'high',
              status: 'fail',
              confidence: 'high',
              timestampSeconds: Math.max(g.timelineIn, seg.timelineIn),
              message: `Graphic "${g.id}" overlaps Presenter PiP in segment "${seg.id}".`,
              recommendedAction: 'Move graphic away from Presenter PiP corner or hide presenter during full graphic.'
            });
          }
        }
      }

      // Pixel-level presence & blank-region check inside active frame
      const activeSample = decodedSamples.find(
        f => f.timestampSeconds >= g.timelineIn && f.timestampSeconds <= g.timelineOut
      );
      if (activeSample) {
        const buf = frameBuffers.get(activeSample.frameId);
        const scaledRect = {
          x: rect.x * (cfg.analysisWidth / outW),
          y: rect.y * (cfg.analysisHeight / outH),
          width: Math.max(2, rect.width * (cfg.analysisWidth / outW)),
          height: Math.max(2, rect.height * (cfg.analysisHeight / outH))
        };
        const region = regionStats(buf, cfg.analysisWidth, cfg.analysisHeight, scaledRect);
        if (region.darkRatio >= 0.98 && region.lumaStdDev < 2) {
          if (gfxStatus === 'pass') gfxStatus = 'warning';
          findings.push({
            id: `gfx-blank-${g.id}`,
            category: 'visual',
            severity: 'medium',
            status: 'warning',
            confidence: 'medium',
            timestampSeconds: activeSample.timestampSeconds,
            evidenceFrameId: activeSample.frameId,
            message: `Graphic region for "${g.id}" appears blank or solid black at ${activeSample.timestampSeconds}s.`,
            recommendedAction: 'Inspect sampled frame evidence and verify graphic alpha transparency / text contrast.'
          });
        }

        const preSample = decodedSamples.find(
          f => f.timestampSeconds >= Math.max(0, g.timelineIn - 0.5) && f.timestampSeconds < g.timelineIn
        );
        if (preSample) {
          const mad = regionMad(frameBuffers.get(preSample.frameId), buf, cfg.analysisWidth, cfg.analysisHeight, scaledRect);
          if (mad < 1.0) {
            if (gfxStatus === 'pass') gfxStatus = 'needs_review';
            findings.push({
              id: `gfx-no-delta-${g.id}`,
              category: 'visual',
              severity: 'medium',
              status: 'needs_review',
              confidence: 'low',
              timestampSeconds: activeSample.timestampSeconds,
              evidenceFrameId: activeSample.frameId,
              message: `Little visual change (MAD=${mad}) detected when graphic "${g.id}" entered the timeline.`,
              recommendedAction: 'Verify graphic visibility and timing in the player.'
            });
          }
        }
      } else {
        if (gfxStatus === 'pass') gfxStatus = 'needs_review';
      }
    }

    visualChecks.push({
      id: 'graphics_validation',
      category: 'visual',
      label: 'Motion graphics placement & timing',
      status: gfxStatus,
      confidence: 'medium',
      detail: `Checked ${graphics.length} graphic overlay(s) for frame bounds, overlaps, presenter occlusion, and pixel presence.`
    });
  }

  // 5. Synchronization verification (metadata provenance + real waveform check)
  const syncState = project?.sync;
  const unverifiedUsedStreams = Object.values(syncState?.results ?? {}).filter(
    r =>
      (edl.segments ?? []).some(
        s => s.video?.streamId === r.streamId || s.presenter?.streamId === r.streamId || s.audio?.streamId === r.streamId
      ) &&
      (r.verificationState === 'manual_unverified' || r.verificationState === 'needs_review' || r.verificationState === 'unaligned')
  );

  syncChecks.push({
    id: 'sync_provenance',
    category: 'synchronization',
    label: 'Source sync provenance for used streams',
    status: unverifiedUsedStreams.length > 0 ? 'needs_review' : 'pass',
    confidence: 'high',
    detail:
      unverifiedUsedStreams.length > 0
        ? `${unverifiedUsedStreams.length} stream(s) used in EDL rely on unverified/manual synchronization.`
        : 'All streams used in EDL have reference, waveform-verified, or inherited sync alignment.'
  });
  if (unverifiedUsedStreams.length > 0) {
    findings.push({
      id: 'sync-used-unverified',
      category: 'synchronization',
      severity: 'medium',
      status: 'needs_review',
      confidence: 'high',
      timestampSeconds: 0,
      message: `${unverifiedUsedStreams.length} used stream(s) lack independent sync verification.`,
      recommendedAction: 'Inspect Synchronization workspace or review output timing manually.'
    });
  }

  const waveformResult = await verifyAudioWaveformSync({ outputPath: targetOutput, project, edl, ffprobeBin, signal });
  syncChecks.push(waveformResult.check);
  if (waveformResult.finding) findings.push(waveformResult.finding);

  // 6. Caption validation (not applicable for audio-only deliverables)
  const renderedWithCaptions = !isAudioOnly && Boolean(execution?.compositionMetadata?.captions?.rendered === true);
  const captionResult = isAudioOnly
    ? {
        check: {
          id: 'captions',
          category: 'captions',
          label: 'Caption rendering & validation',
          status: 'not_applicable',
          confidence: 'high',
          detail: 'Not applicable to audio-only deliverables.'
        },
        findings: [],
        supported: false,
        missingSchemaFields: MISSING_CAPTION_SCHEMA_FIELDS
      }
    : validateCaptionsForQa({
        edl,
        outW,
        outH,
        renderedWithCaptions
      });

  // Also check canonical schema & layout collisions when captions are rendered with Milestone 9 model
  if (Array.isArray(edl.captions) && edl.captions.length > 0 && renderedWithCaptions) {
    const capVal = validateCaptions(edl.captions, edl.totalDurationSeconds);
    for (const errMsg of capVal.errors) {
      findings.push({
        id: `cap-schema-${findings.length + 1}`,
        category: 'captions',
        severity: 'high',
        status: 'fail',
        confidence: 'high',
        timestampSeconds: 0,
        message: errMsg,
        recommendedAction: 'Fix invalid caption cue before re-rendering.'
      });
    }
    const collisions = detectCaptionCollisions(edl.captions, edl, edl.overrides?.captionStyle);
    for (const col of collisions) {
      findings.push({
        id: `cap-col-${col.type}-${col.captionId}-${col.targetId}`,
        category: 'captions',
        severity: col.type === 'frame_overflow' ? 'high' : 'medium',
        status: col.type === 'frame_overflow' ? 'fail' : 'warning',
        confidence: 'high',
        timestampSeconds: col.startSeconds,
        message: col.message,
        recommendedAction: 'Adjust caption alignment/safe margins or move presenter/graphic to clear the caption zone.'
      });
    }

    // Verify rendered pixel contrast inside caption safe area on at least one sampled active cue frame
    const style = normalizeCaptionStyle(edl.overrides?.captionStyle);
    let visibleCueChecks = 0;
    let lowContrastCues = 0;
    for (const c of edl.captions.slice(0, 6)) {
      const sample = decodedSamples.find(f => f.timestampSeconds >= c.startSeconds && f.timestampSeconds <= c.endSeconds);
      if (!sample) continue;
      visibleCueChecks++;
      const lines = wrapCaptionText(c.text, style.maxCharsPerLine, style.maxLines);
      const box = resolveCaptionLayoutBox(style, outW, outH, lines.length);
      const scaledBox = {
        x: box.x * (cfg.analysisWidth / outW),
        y: box.y * (cfg.analysisHeight / outH),
        width: Math.max(4, box.width * (cfg.analysisWidth / outW)),
        height: Math.max(4, box.height * (cfg.analysisHeight / outH))
      };
      const st = regionStats(frameBuffers.get(sample.frameId), cfg.analysisWidth, cfg.analysisHeight, scaledBox);
      if (st.lumaStdDev < 4) lowContrastCues++;
    }

    const hasCapFail = findings.some(f => f.category === 'captions' && f.status === 'fail');
    const hasCapWarn = findings.some(f => f.category === 'captions' && f.status === 'warning');
    if (visibleCueChecks > 0 && lowContrastCues === visibleCueChecks) {
      findings.push({
        id: 'cap-pixel-low-contrast',
        category: 'captions',
        severity: 'medium',
        status: 'needs_review',
        confidence: 'low',
        timestampSeconds: edl.captions[0].startSeconds ?? 0,
        message: 'Sampled caption safe area showed very low pixel variance; verify burned-in captions visually.',
        recommendedAction: 'Inspect sampled caption evidence frames manually.'
      });
    }
    captionResult.check = {
      id: 'captions',
      category: 'captions',
      label: 'Caption rendering & validation',
      status: hasCapFail
        ? 'fail'
        : hasCapWarn
          ? 'warning'
          : visibleCueChecks === 0 || lowContrastCues > 0
            ? 'needs_review'
            : 'pass',
      confidence: visibleCueChecks > 0 ? 'medium' : 'low',
      detail: `Burned-in ASS (${edl.captions.length} cue(s)); ${visibleCueChecks} sampled active cue frame(s) inspected (semantic/OCR text accuracy requires human review).`
    };
  }

  const captionChecks = [captionResult.check];
  findings.push(...captionResult.findings.filter(f => !(renderedWithCaptions && f.id === 'cap-unrendered')));

  // 7. Compute honest overall QA classification
  const visualHasFail = visualChecks.some(c => c.status === 'fail');
  const captionHasFail = captionChecks.some(c => c.status === 'fail');
  const syncHasFail = syncChecks.some(c => c.status === 'fail');
  const anyNeedsReview = [...visualChecks, ...syncChecks, ...captionChecks].some(
    c => c.status === 'needs_review' || c.status === 'not_verified' || c.status === 'warning'
  );

  let classification;
  let overallStatus;
  if (!technicallyValid) {
    classification = QA_CLASSIFICATIONS.TECHNICALLY_INVALID;
    overallStatus = 'fail';
  } else if (visualHasFail || captionHasFail || syncHasFail) {
    classification = QA_CLASSIFICATIONS.QUALITY_FAILED;
    overallStatus = 'fail';
  } else if (anyNeedsReview || findings.some(f => f.status === 'warning' || f.status === 'needs_review')) {
    classification = QA_CLASSIFICATIONS.NEEDS_REVIEW;
    overallStatus = 'needs_review';
  } else {
    classification = QA_CLASSIFICATIONS.VERIFIED;
    overallStatus = 'pass';
  }

  const visualStatus = isAudioOnly
    ? 'not_applicable'
    : visualChecks.some(c => c.status === 'fail')
      ? 'fail'
      : visualChecks.some(c => c.status === 'needs_review' || c.status === 'not_verified')
        ? 'needs_review'
        : visualChecks.some(c => c.status === 'warning')
          ? 'warning'
          : 'pass';

  const report = {
    schemaVersion: QA_SCHEMA_VERSION,
    qaId,
    executionId: execution?.id ?? null,
    projectId: project.id,
    edlVersion: edl.version,
    edlHash: edl.edlHash,
    outputPath: targetOutput,
    inspectedAt: new Date().toISOString(),
    overallStatus,
    classification,
    technicalStatus: tech.status === 'warn' ? 'warning' : tech.status,
    visualStatus,
    syncStatus: syncChecks.some(c => c.status === 'fail')
      ? 'fail'
      : syncChecks.some(c => c.status === 'needs_review' || c.status === 'not_verified')
        ? 'needs_review'
        : syncChecks.some(c => c.status === 'warning')
          ? 'warning'
          : 'pass',
    captionStatus: captionResult.check.status,
    // Render completion or automated pass NEVER auto-approves quality!
    qualityApproved: false,
    humanApproval: { status: 'pending', decidedAt: null, note: null },
    visualVerification: {
      automatedPixelInspectionPerformed: decodedSamples.length > 0,
      semanticReviewPerformed: false,
      sampledFrameCount: decodedSamples.length,
      note: 'Deterministic pixel & geometry checks performed locally on sampled frames. Semantic visual quality review requires human inspection.'
    },
    technicalChecks,
    visualChecks,
    audioChecks,
    syncChecks,
    captionChecks,
    presenterMaskResults,
    findings,
    sampledFrames,
    metrics: tech.metrics ?? {}
  };

  if (workspaceDir && project?.id) {
    await appendQaReport(workspaceDir, project.id, report);
  }

  return report;
}
