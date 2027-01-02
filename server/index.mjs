import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runFfprobe, normalizeProbe } from './media.mjs';
import { createInitialPlan } from './agent.mjs';
import {
  applyStreamClassificationPatch,
  migrateLegacyRole,
  migrateProjectClassification,
  summarizeProductionSources
} from './classification.mjs';
import {
  applyManualSyncOffset,
  createEmptySyncState,
  decorateSyncState,
  evaluateSyncStaleness,
  runProjectSynchronization,
  selectSyncReference
} from './sync.mjs';
import {
  GAP_FALLBACK_MODES,
  OUTPUT_PRESETS,
  PIP_POSITIONS,
  PRESENTER_MODES,
  TRANSITION_STYLES,
  applyEdlApproval,
  invalidateEdlIfChanged,
  planProjectEdl,
  validatePipBorder
} from './edl.mjs';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  UploadError,
  getAvailableDiskBytes,
  parseExpectedSize,
  sanitizeUploadFilename,
  streamUploadToDisk
} from './upload.mjs';
import {
  DEFAULT_RENDER_OPTIONS,
  RenderError,
  normalizeRenderOptions,
  resolveSafeWorkspacePath,
  streamLocalFileWithRange
} from './render.mjs';
import { GraphicError, validateGraphics } from './graphics.mjs';
import {
  extractRealTimelineFramePng,
  renderGraphicPreviewStill,
  resolveGraphicPixelCoords,
  suggestProjectGraphics
} from './graphics-author.mjs';
import {
  AudioIntelError,
  DEFAULT_WHISPER_MODEL_FILE,
  SILENCE_DETECTION_FEATURE_ID,
  WHISPER_TRANSCRIPTION_FEATURE_ID,
  isSilenceDetectionEnabled,
  isWhisperTranscriptionEnabled,
  loadProjectIntelligence,
  resolveDefaultModelsDir,
  resolveWhisperModelPath,
  runAudioIntelligence
} from './audio-intel.mjs';
import {
  DEFAULT_VISUAL_PARAMS,
  VISUAL_ANALYSIS_FEATURE_ID,
  VisualIntelError,
  isVisualAnalysisEnabled,
  projectVisualAnalysisToTimeline,
  runVisualIntelligence
} from './visual-intel.mjs';
import { PROJECT_TOGGLEABLE_FEATURE_IDS, buildFeatureRegistryReport } from './features.mjs';
import {
  CONTENT_UNDERSTANDING_FLAG_ENV,
  ContentIntelError,
  UNDERSTAND_SCHEMA_VERSION,
  isContentUnderstandingEnabled,
  listContentProviders,
  understandProjectContent
} from './content-intel.mjs';
import {
  SEMANTIC_SCHEMA_VERSION,
  SEMANTIC_SIDECAR_FILENAME,
  computeSemanticInputFingerprint,
  loadProjectSemanticAnalysis
} from './semantic-events.mjs';
import {
  SemanticProviderError,
  cancelActiveSemanticJob,
  getActiveSemanticJob,
  listSemanticProviders,
  resolveConfiguredProviderId,
  runSemanticAnalysis
} from './semantic-provider.mjs';
import {
  RECOMMENDATIONS_FLAG_ENV,
  RECOMMENDATIONS_SCHEMA_VERSION,
  RecommendationError,
  generateRecommendations,
  isRecommendationsEnabled,
  listRecommenders
} from './recommendations.mjs';
import {
  ProposedEdlError,
  applyApprovedProposal,
  approveProposal,
  buildProposedEdl,
  loadProjectProposals,
  saveProjectProposals
} from './proposed-edl.mjs';
import {
  RecommendationEngineError,
  RECOMMENDATION_ENGINE_SCHEMA_VERSION,
  convertRecommendationsToProposedEdl,
  listRecommendationProviders,
  loadProjectRecommendations,
  runRecommendationEngine,
  updateRecommendationStatus
} from './recommendation-engine.mjs';
import {
  ExecutionError,
  buildExecutionPlan,
  commitDeliverableSnapshot,
  executeOrchestratedRender,
  loadExecutionHistory,
  reconcileActiveProjectWithSnapshot,
  reconcileInterruptedExecutions,
  validateExecutionRequest
} from './execution-orchestrator.mjs';
import {
  AuditError,
  appendAuditEvent,
  readAuditEvents,
  verifyAuditChain
} from './audit.mjs';
import {
  QaError,
  decideQaApproval,
  loadQaReports,
  runQualityAssurance
} from './quality-assurance.mjs';
import {
  CAPTION_STYLE_PRESETS,
  CaptionError,
  detectCaptionCollisions,
  exportCaptionsSrt,
  exportCaptionsVtt,
  generateCaptionsFromTranscript,
  normalizeCaptionStyle,
  validateCaptions
} from './captions.mjs';
import { existsSync } from 'node:fs';
import {
  atomicWriteJson,
  redactSensitiveText,
  resolveResourceLimits,
  runManagedProcess
} from './process-utils.mjs';
import { scanWorkspaceStorage } from './storage.mjs';
import { detectDuplicateMedia } from './media-duplicates.mjs';
import { createOperationRegistry } from './operations.mjs';
import { buildManagedLocalStorageMetadata } from './media-storage.mjs';
import {
  IMPORT_MODES,
  LocalImportError,
  importSingleLocalMedia,
  isLoopbackLocalRequest,
  pickLocalMediaFiles,
  validateLocalMediaCandidatePath
} from './local-import.mjs';
import {
  checkProjectMediaAvailability,
  relinkProjectMedia
} from './media-relink.mjs';
import {
  MediaUnlinkError,
  unlinkProjectMedia
} from './media-unlink.mjs';
import {
  DELETE_JOURNAL_DIRNAME,
  MediaDeleteError,
  createDeleteTokenSigner,
  createPhysicalDeletePreview,
  deletePhysicalMedia,
  reconcilePendingMediaDeletions
} from './media-delete.mjs';
import {
  PROJECT_DELETE_JOURNAL_DIRNAME,
  ProjectLifecycleError,
  archiveProject,
  createProjectDeletePreview,
  createProjectDeleteTokenSigner,
  deleteProject,
  reconcilePendingProjectDeletions,
  restoreProject
} from './project-lifecycle.mjs';

const LIMITS = resolveResourceLimits();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultWorkspace = path.join(root, 'workspace');
const isTestMode = process.env.FRAMEPILOT_TEST_MODE === '1';
const workspace = (() => {
  if (!isTestMode) return defaultWorkspace;
  const raw = process.env.FRAMEPILOT_WORKSPACE_DIR;
  if (!raw || !raw.trim()) {
    throw new Error('FRAMEPILOT_TEST_MODE=1 requires an explicit FRAMEPILOT_WORKSPACE_DIR outside the production workspace.');
  }
  const resolved = path.resolve(raw.trim());
  const relToDefault = path.relative(defaultWorkspace, resolved);
  if (relToDefault === '' || (!relToDefault.startsWith('..') && !path.isAbsolute(relToDefault))) {
    throw new Error(`Refusing to start in test mode: workspace "${resolved}" overlaps production workspace "${defaultWorkspace}".`);
  }
  return resolved;
})();
const projectsDir = path.join(workspace, 'projects');
const projectFile = path.join(workspace, 'project.json');
const port = Number(process.env.PORT ?? 4317);
const maxUploadBytes = (() => {
  const configured = Number(process.env.MAX_UPLOAD_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_UPLOAD_BYTES;
})();

await fs.mkdir(projectsDir, { recursive: true });
await cleanupStaleTempFiles(workspace);
// Reconcile pending project-deletion journals BEFORE loading active project or listing projects (never creates dir if absent)
if (existsSync(path.join(workspace, PROJECT_DELETE_JOURNAL_DIRNAME))) {
  await reconcilePendingProjectDeletions(workspace).catch(err => {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'startup.project_delete_recovery_failed',
        error: err?.message ?? String(err)
      })
    );
  });
}
const loadedActive = await loadActiveProject();
const existingSnapshotRaw = await fs
  .readFile(path.join(projectsDir, `${loadedActive.id}.json`), 'utf8')
  .catch(() => null);
let existingSnapshot = null;
if (existingSnapshotRaw) {
  try {
    existingSnapshot = normalizeProject(JSON.parse(existingSnapshotRaw));
  } catch {
    existingSnapshot = null;
  }
}
const reconciledStartup = reconcileActiveProjectWithSnapshot(loadedActive, existingSnapshot);
let project = reconciledStartup.project;
if (reconciledStartup.reconciledFromSnapshot) {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'startup.active_pointer_reconciled',
      projectId: project.id,
      pointerUpdatedAt: loadedActive.updatedAt ?? null,
      snapshotUpdatedAt: existingSnapshot?.updatedAt ?? null,
      recoveredDeliverableCount: Array.isArray(project.deliverables) ? project.deliverables.length : 0
    })
  );
  await persistActivePointer(project).catch(err => {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'startup.active_pointer_repair_failed',
        projectId: project.id,
        error: err?.message ?? String(err)
      })
    );
  });
} else if (reconciledStartup.shouldSaveSnapshot) {
  await saveProjectSnapshot(project);
}
// Safe startup recovery: only reconciles projects that actually have executions.json (never writes to untouched projects)
if (existsSync(path.join(workspace, project.id, 'executions.json'))) {
  await reconcileInterruptedExecutions(workspace, project.id, { source: 'startup-recovery' }).catch(() => {});
}
// Safe startup recovery for any interrupted two-phase physical media deletions (never creates dir if absent)
if (existsSync(path.join(workspace, DELETE_JOURNAL_DIRNAME))) {
  await reconcilePendingMediaDeletions(workspace).catch(() => {});
}

let activeRender = null;
let activeRenderAbort = null;
let executionStarting = false;
const isActiveExecution = job => Boolean(job && (job.status === 'queued' || job.status === 'running'));

let activeIntelJob = null;
let activeIntelAbort = null;

let activeUploads = 0;
let duplicateScanInFlight = false;
let activeProbes = 0;
const operationRegistry = createOperationRegistry();
const deleteTokenSigner = createDeleteTokenSigner();
const projectDeleteTokenSigner = createProjectDeleteTokenSigner();
let isShuttingDown = false;
let shutdownPromise = null;

const getPublicIntelState = () => (activeIntelJob ? { ...activeIntelJob } : null);
const getScopedIntelStatus = activeProjectId => {
  if (!activeIntelJob) {
    return { activeJob: null, busyOtherProject: false };
  }
  if (activeIntelJob.projectId === activeProjectId) {
    return { activeJob: { ...activeIntelJob }, busyOtherProject: false };
  }
  return {
    activeJob: null,
    busyOtherProject: activeIntelJob.status === 'running'
  };
};
const buildAudioWarningSummary = doc => {
  if (!doc || doc.status !== 'partial') return null;
  const parts = [];
  if (doc.silence?.status === 'failed') {
    parts.push(`silence-detection failed${doc.silence.error ? `: ${doc.silence.error}` : ''}`);
  }
  if (doc.transcription?.status === 'failed') {
    parts.push(`whisper-transcription failed${doc.transcription.error ? `: ${doc.transcription.error}` : ''}`);
  }
  return parts.length > 0 ? parts.join(' | ') : 'One or more audio intelligence components failed.';
};
const buildVisualWarningSummary = visualAnalysis => {
  if (!visualAnalysis || visualAnalysis.status !== 'partial') return null;
  return visualAnalysis.error || 'One or more visual analysis sources failed.';
};

const getPublicRenderState = () => {
  if (!activeRender) return null;
  return { ...activeRender };
};

const decorateDeliverable = d => {
  if (!d || typeof d !== 'object') return d;
  const hasOutput = Boolean(resolveSafeWorkspacePath(workspace, d.outputPath));
  const hasLog = Boolean(resolveSafeWorkspacePath(workspace, d.logPath));
  return {
    ...d,
    previewUrl: hasOutput ? `/api/deliverables/${encodeURIComponent(d.id)}/video` : (d.previewUrl ?? null),
    logUrl: hasLog ? `/api/deliverables/${encodeURIComponent(d.id)}/log` : (d.logUrl ?? null)
  };
};

const decorateProjectResponse = p => {
  const normalized = normalizeProject(p);
  return {
    ...normalized,
    deliverables: (normalized.deliverables ?? []).map(decorateDeliverable)
  };
};

const send = (res, status, data) => {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': 'http://127.0.0.1:5173'
  });
  res.end(JSON.stringify(data));
};

const server = http.createServer(async (req, res) => {
  const incomingReqId = typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
    ? req.headers['x-request-id'].trim().slice(0, 120)
    : randomUUID();
  res.setHeader('x-request-id', incomingReqId);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': 'http://127.0.0.1:5173',
      'access-control-allow-methods': 'GET,HEAD,POST,PATCH,OPTIONS',
      'access-control-allow-headers': 'content-type,x-file-name,x-file-size,range,x-request-id'
    });
    return res.end();
  }
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

    if (req.method === 'GET' && url.pathname === '/api/features') {
      const [ffprobe, ffmpeg] = await Promise.all([
        commandExists('ffprobe'),
        commandExists('ffmpeg')
      ]);
      const report = buildFeatureRegistryReport({
        project,
        ffmpegAvailable: ffmpeg,
        ffprobeAvailable: ffprobe
      });
      return send(res, 200, report);
    }

    const featurePatchMatch = url.pathname.match(/^\/api\/features\/([^/]+)$/);
    if (req.method === 'PATCH' && featurePatchMatch) {
      const featureId = decodeURIComponent(featurePatchMatch[1]);
      if (!PROJECT_TOGGLEABLE_FEATURE_IDS.includes(featureId)) {
        return send(res, 404, {
          error: `Feature "${featureId}" is unknown or does not support project-level toggling.`,
          code: 'FEATURE_NOT_TOGGLEABLE',
          featureId,
          requestId: incomingReqId
        });
      }
      const body = await readJson(req);
      if (typeof body?.enabled !== 'boolean') {
        return send(res, 400, {
          error: 'Field "enabled" must be a boolean.',
          code: 'INVALID_FEATURE_CONFIG',
          requestId: incomingReqId
        });
      }
      const nextFeatures = {
        ...(project.features && typeof project.features === 'object' && !Array.isArray(project.features) ? project.features : {}),
        [featureId]: body.enabled
      };
      project.features = nextFeatures;
      project.updatedAt = new Date().toISOString();
      await persistProject();

      const [ffprobe, ffmpeg] = await Promise.all([
        commandExists('ffprobe'),
        commandExists('ffmpeg')
      ]);
      const report = buildFeatureRegistryReport({
        project,
        ffmpegAvailable: ffmpeg,
        ffprobeAvailable: ffprobe
      });
      const feature = report.features.find(f => f.id === featureId) ?? null;
      return send(res, 200, { feature, ...report });
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      const [ffprobe, ffmpeg, freeDiskBytes] = await Promise.all([
        commandExists('ffprobe'),
        commandExists('ffmpeg'),
        getAvailableDiskBytes(workspace)
      ]);
      const ready = !isShuttingDown;
      return send(res, ready ? 200 : 503, {
        status: ready ? 'ok' : 'shutting_down',
        ready,
        shuttingDown: isShuttingDown,
        testMode: isTestMode,
        ffprobe,
        ffmpeg,
        version: '0.2.0',
        maxUploadBytes,
        freeDiskBytes,
        activeJobs: {
          render: isActiveExecution(activeRender),
          intelligence: activeIntelJob?.status === 'running',
          uploads: activeUploads,
          probes: activeProbes
        },
        limits: {
          maxUploadBytes,
          maxConcurrentUploads: LIMITS.maxConcurrentUploads,
          maxConcurrentProbes: LIMITS.maxConcurrentProbes,
          ffprobeTimeoutMs: LIMITS.ffprobeTimeoutMs,
          ffmpegRenderTimeoutMs: LIMITS.ffmpegRenderTimeoutMs,
          maxRenderLogBytes: LIMITS.maxRenderLogBytes
        }
      });
    }

    if (isShuttingDown && req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 503, {
        error: 'FramePilot API is shutting down and is not accepting new operations.',
        code: 'SERVICE_SHUTTING_DOWN',
        requestId: incomingReqId
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/projects') {
      const list = await listProjects(project.id);
      return send(res, 200, { projects: list, activeProjectId: project.id });
    }

    if (req.method === 'GET' && url.pathname === '/api/storage/summary') {
      // Strictly read-only: always scan configured server workspace root; never accept caller-supplied paths.
      const [report, freeDiskBytes] = await Promise.all([
        scanWorkspaceStorage({ workspaceRoot: workspace, activeProjectId: project?.id ?? null }),
        getAvailableDiskBytes(workspace)
      ]);
      return send(res, 200, {
        schemaVersion: report.schemaVersion,
        readOnly: true,
        freeDiskBytes,
        scan: report.scan,
        totals: report.totals,
        categories: report.categories,
        projects: report.projects,
        referenceSummary: report.referenceSummary,
        sidecarCoverage: report.sidecarCoverage
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/storage/media-references') {
      // Strictly read-only: always scan configured server workspace root; never accept caller-supplied paths.
      const report = await scanWorkspaceStorage({
        workspaceRoot: workspace,
        activeProjectId: project?.id ?? null
      });
      return send(res, 200, {
        schemaVersion: report.schemaVersion,
        readOnly: true,
        scan: report.scan,
        totals: report.totals,
        referenceSummary: report.referenceSummary,
        references: report.references,
        duplicateGroups: report.duplicateGroups,
        weakDuplicateCandidates: report.weakDuplicateCandidates,
        sidecarReferences: report.sidecarReferences,
        sidecarCoverage: report.sidecarCoverage
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/storage/duplicates') {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      if (duplicateScanInFlight) {
        return send(res, 409, {
          error: 'A duplicate-media scan is already running. Wait for it to finish before starting another.',
          code: 'DUPLICATE_SCAN_IN_PROGRESS'
        });
      }
      // Strictly read-only: always scan configured server workspace root; never accept caller-supplied paths.
      duplicateScanInFlight = true;
      try {
        const report = await detectDuplicateMedia({
          workspaceRoot: workspace,
          activeProjectId: project?.id ?? null,
          operationRegistry
        });
        return send(res, 200, report);
      } finally {
        duplicateScanInFlight = false;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/project') {
      return send(res, 200, decorateProjectResponse(project));
    }

    if (req.method === 'POST' && url.pathname === '/api/project') {
      const body = await readJson(req);
      const now = new Date().toISOString();
      project = normalizeProject({
        id: randomUUID(),
        name: String(body.name || 'Untitled video project').trim().slice(0, 120) || 'Untitled video project',
        description: String(body.description || '').trim().slice(0, 500),
        createdAt: now,
        updatedAt: now,
        media: [],
        deliverables: [],
        sync: createEmptySyncState(null),
        edl: null,
        agentState: { instruction: '', answers: {}, approvals: {}, planHistory: [], lastPlan: null }
      });
      await persistProject();
      return send(res, 201, project);
    }

    if (req.method === 'PATCH' && url.pathname === '/api/project') {
      const body = await readJson(req);
      if (typeof body.name === 'string') {
        const trimmed = body.name.trim().slice(0, 120);
        if (!trimmed) throw new Error('Project name cannot be empty.');
        project.name = trimmed;
      }
      if (typeof body.description === 'string') {
        project.description = body.description.trim().slice(0, 500);
      }
      if (body.agentState && typeof body.agentState === 'object') {
        const current = project.agentState ?? { instruction: '', answers: {}, approvals: {}, planHistory: [], lastPlan: null };
        const incoming = body.agentState;
        project.agentState = {
          instruction: typeof incoming.instruction === 'string' ? incoming.instruction.slice(0, 2000) : current.instruction,
          answers: incoming.answers && typeof incoming.answers === 'object' ? { ...current.answers, ...incoming.answers } : current.answers,
          approvals: incoming.approvals && typeof incoming.approvals === 'object' ? { ...current.approvals, ...incoming.approvals } : current.approvals,
          planHistory: Array.isArray(current.planHistory) ? current.planHistory : [],
          lastPlan: current.lastPlan ?? null
        };
        if ((incoming.answers && typeof incoming.answers === 'object') || (incoming.approvals && typeof incoming.approvals === 'object')) {
          const refreshed = createInitialPlan(project, { instruction: project.agentState.instruction });
          project.agentState.lastPlan = refreshed;
        }
        if (typeof incoming.instruction === 'string' || (incoming.answers && typeof incoming.answers === 'object')) {
          invalidateEdlIfChanged(project, 'Project instruction or preferences changed.');
        }
      }
      project.updatedAt = new Date().toISOString();
      await persistProject();
      return send(res, 200, normalizeProject(project));
    }

    const openProjectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/open$/);
    if (req.method === 'POST' && openProjectMatch) {
      const targetId = sanitizeProjectId(decodeURIComponent(openProjectMatch[1]));
      const blockingOps = operationRegistry.getBlockingForProject(project.id);
      if (executionStarting && activeRender?.projectId === project.id && !blockingOps.some(o => o.type === 'render')) {
        blockingOps.push({
          id: activeRender.id ?? 'render-starting',
          type: 'render',
          projectId: project.id,
          mediaIds: [],
          startedAt: activeRender.startedAt ?? new Date().toISOString(),
          label: 'render'
        });
      }
      if (blockingOps.length > 0 && targetId !== project.id) {
        return send(res, 409, operationRegistry.buildSwitchBlockedPayload(project.id, blockingOps));
      }
      const loaded = await loadProjectById(targetId);
      if (!loaded) return send(res, 404, { error: 'Project not found.' });
      if (loaded.archivedAt) {
        return send(res, 409, {
          error: 'This project is archived. Restore it before opening.',
          code: 'PROJECT_ARCHIVED',
          projectId: targetId
        });
      }
      await saveProjectSnapshot(project);
      project = normalizeProject(loaded);
      await persistActivePointer();
      return send(res, 200, decorateProjectResponse(project));
    }

    const archiveProjectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/archive$/);
    if (req.method === 'POST' && archiveProjectMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const targetId = sanitizeProjectId(decodeURIComponent(archiveProjectMatch[1]));
      let reason = null;
      try {
        const body = await readJson(req);
        if (typeof body?.reason === 'string') reason = body.reason;
      } catch {
        // Optional body
      }
      try {
        const result = await archiveProject({
          projectId: targetId,
          activeProjectId: project.id,
          reason,
          loadProject: loadProjectById,
          saveProject: saveProjectSnapshot,
          operationRegistry
        });
        return send(res, 200, {
          projectId: targetId,
          archived: result.archived,
          alreadyArchived: result.alreadyArchived,
          archivedAt: result.project.archivedAt ?? null
        });
      } catch (err) {
        const status = err instanceof ProjectLifecycleError ? err.statusCode : 500;
        return send(res, status, {
          error: err?.message ?? 'Failed to archive project.',
          code: err?.code ?? 'ARCHIVE_FAILED',
          ...(err?.details ?? {})
        });
      }
    }

    const restoreProjectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/restore$/);
    if (req.method === 'POST' && restoreProjectMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const targetId = sanitizeProjectId(decodeURIComponent(restoreProjectMatch[1]));
      try {
        const result = await restoreProject({
          projectId: targetId,
          loadProject: loadProjectById,
          saveProject: saveProjectSnapshot,
          operationRegistry
        });
        return send(res, 200, {
          projectId: targetId,
          archived: result.archived,
          alreadyActive: result.alreadyActive
        });
      } catch (err) {
        const status = err instanceof ProjectLifecycleError ? err.statusCode : 500;
        return send(res, status, {
          error: err?.message ?? 'Failed to restore project.',
          code: err?.code ?? 'RESTORE_FAILED',
          ...(err?.details ?? {})
        });
      }
    }

    const deleteProjectPreviewMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/delete-preview$/);
    if (req.method === 'POST' && deleteProjectPreviewMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const targetId = sanitizeProjectId(decodeURIComponent(deleteProjectPreviewMatch[1]));
      const preview = await createProjectDeletePreview({
        projectId: targetId,
        activeProjectId: project.id,
        workspaceRoot: workspace,
        loadProject: loadProjectById,
        operationRegistry,
        tokenSigner: projectDeleteTokenSigner
      });
      return send(res, 200, preview);
    }

    const deleteProjectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/delete$/);
    if (req.method === 'POST' && deleteProjectMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const targetId = sanitizeProjectId(decodeURIComponent(deleteProjectMatch[1]));
      const body = await readJson(req);
      // Never accept client-supplied filesystem paths or generic confirmed: true
      const confirmationToken = typeof body?.confirmationToken === 'string' ? body.confirmationToken : '';
      try {
        const result = await deleteProject({
          projectId: targetId,
          confirmationToken,
          tokenSigner: projectDeleteTokenSigner,
          activeProjectId: project.id,
          workspaceRoot: workspace,
          loadProject: loadProjectById,
          operationRegistry
        });
        return send(res, 200, result);
      } catch (err) {
        const status = err instanceof ProjectLifecycleError ? err.statusCode : 500;
        return send(res, status, {
          error: err?.message ?? 'Failed to delete project.',
          code: err?.code ?? 'PROJECT_DELETE_FAILED',
          ...(err?.details ?? {})
        });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/media/upload') {
      if (activeUploads >= LIMITS.maxConcurrentUploads) {
        return send(res, 429, {
          error: `Too many simultaneous uploads (limit: ${LIMITS.maxConcurrentUploads}). Wait for an active upload to finish.`,
          code: 'TOO_MANY_UPLOADS',
          requestId: incomingReqId
        });
      }
      activeUploads++;
      const name = sanitizeUploadFilename(req.headers['x-file-name']);
      const expectedSize =
        parseExpectedSize(req.headers['x-file-size']) ??
        parseExpectedSize(req.headers['content-length']);

      const id = randomUUID();
      const targetProjectId = project.id;
      const uploadOp = operationRegistry.start({
        type: 'upload',
        projectId: targetProjectId,
        mediaIds: [id],
        label: name
      });
      const targetDir = path.join(workspace, targetProjectId);
      const tempPath = path.join(targetDir, `${id}-${name}.part`);
      const storedPath = path.join(targetDir, `${id}-${name}`);

      const abortController = new AbortController();
      const handleDisconnect = () => {
        if (!req.complete && !abortController.signal.aborted) {
          abortController.abort();
        }
      };
      req.once('aborted', handleDisconnect);
      res.once('close', () => {
        if (!res.writableEnded && !req.complete && !abortController.signal.aborted) {
          abortController.abort();
        }
      });

      let savedPath = null;
      let probeSlotAcquired = false;
      let probeOp = null;
      try {
        const { sizeBytes } = await streamUploadToDisk({
          source: req,
          targetDir,
          tempPath,
          finalPath: storedPath,
          expectedSize,
          maxBytes: maxUploadBytes,
          checkComplete: () => req.complete,
          signal: abortController.signal
        });
        savedPath = storedPath;

        if (activeProbes >= LIMITS.maxConcurrentProbes) {
          throw new UploadError(
            `Too many simultaneous media probes (limit: ${LIMITS.maxConcurrentProbes}). Please retry shortly.`,
            429,
            'TOO_MANY_PROBES'
          );
        }
        activeProbes++;
        probeSlotAcquired = true;
        probeOp = operationRegistry.start({
          type: 'probe',
          projectId: targetProjectId,
          mediaIds: [id],
          label: name
        });

        // Only probe and register once the upload has completely finished on disk.
        const file = { id, name, path: storedPath, sizeBytes, importedAt: new Date().toISOString() };
        const media = {
          ...normalizeProbe(file, await runFfprobe(storedPath, { timeoutMs: LIMITS.ffprobeTimeoutMs, signal: abortController.signal })),
          storage: buildManagedLocalStorageMetadata({
            mediaPath: storedPath,
            projectId: targetProjectId,
            workspaceRoot: workspace,
            originPath: null,
            provenance: 'upload_copy'
          })
        };

        const targetProject = project.id === targetProjectId ? project : await loadProjectById(targetProjectId);
        if (!targetProject) {
          throw new UploadError('Target project no longer exists.', 404, 'PROJECT_NOT_FOUND');
        }
        const normalizedTarget = normalizeProject(targetProject);
        normalizedTarget.media.push(media);
        normalizedTarget.updatedAt = new Date().toISOString();
        if (normalizedTarget.agentState?.approvals?.['approve-inventory']) {
          delete normalizedTarget.agentState.approvals['approve-inventory'];
        }
        refreshSyncStaleness(normalizedTarget);
        invalidateEdlIfChanged(normalizedTarget, 'New media source imported.');
        if (project.id === targetProjectId) {
          project = normalizedTarget;
          await persistProject();
        } else {
          await saveProjectSnapshot(normalizedTarget);
        }
        return send(res, 201, media);
      } catch (error) {
        await fs.rm(tempPath, { force: true }).catch(() => {});
        if (savedPath) {
          await fs.rm(savedPath, { force: true }).catch(() => {});
        }
        throw error;
      } finally {
        if (probeOp) operationRegistry.finish(probeOp.id);
        operationRegistry.finish(uploadOp.id);
        if (probeSlotAcquired) activeProbes = Math.max(0, activeProbes - 1);
        activeUploads = Math.max(0, activeUploads - 1);
        req.removeListener('aborted', handleDisconnect);
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/media/availability') {
      const report = await checkProjectMediaAvailability(project, {
        workspaceRoot: workspace
      });
      return send(res, 200, report);
    }

    if (req.method === 'POST' && url.pathname === '/api/media/pick-local') {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      let multiselect = true;
      try {
        const body = await readJson(req);
        if (typeof body?.multiselect === 'boolean') multiselect = body.multiselect;
      } catch {
        // Optional empty body defaults to multiselect: true
      }
      const targetProjectId = project.id;
      const pickOp = operationRegistry.start({
        type: 'upload',
        projectId: targetProjectId,
        label: multiselect ? 'file-picker' : 'relink-picker'
      });
      try {
        const picked = await pickLocalMediaFiles({ multiselect });
        if (picked.cancelled || picked.filePaths.length === 0) {
          return send(res, 200, { targetProjectId, cancelled: true, files: [] });
        }
        const files = [];
        const skipped = [];
        for (const p of picked.filePaths) {
          try {
            const v = await validateLocalMediaCandidatePath(p);
            files.push({ path: v.normalizedPath, name: v.baseName, sizeBytes: v.sizeBytes });
          } catch (err) {
            skipped.push({
              name: path.basename(String(p)),
              code: err?.code ?? 'INVALID_LOCAL_PATH',
              error: err?.message ?? 'Invalid media file.'
            });
          }
        }
        return send(res, 200, {
          targetProjectId,
          cancelled: false,
          files,
          ...(skipped.length > 0 ? { skipped } : {})
        });
      } catch (err) {
        const status = err instanceof LocalImportError ? err.statusCode : 500;
        return send(res, status, {
          error: err?.message ?? 'Failed to open local file picker.',
          code: err?.code ?? 'PICKER_FAILED'
        });
      } finally {
        operationRegistry.finish(pickOp.id);
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/media/import-local') {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const body = await readJson(req);
      const mode = body?.mode === undefined ? 'reference' : String(body.mode);
      if (!IMPORT_MODES.includes(mode)) {
        return send(res, 400, {
          error: `Invalid import mode "${mode}". Expected "reference" or "copy".`,
          code: 'INVALID_IMPORT_MODE'
        });
      }
      const filePaths = Array.isArray(body?.filePaths)
        ? body.filePaths.filter(p => typeof p === 'string' && p.trim().length > 0)
        : [];
      if (filePaths.length === 0) {
        return send(res, 400, {
          error: 'At least one local file path is required.',
          code: 'NO_FILES_SELECTED'
        });
      }
      const targetProjectId =
        typeof body?.targetProjectId === 'string' && body.targetProjectId.trim()
          ? sanitizeProjectId(body.targetProjectId.trim())
          : project.id;

      if (activeUploads >= LIMITS.maxConcurrentUploads) {
        return send(res, 429, {
          error: `Too many simultaneous media imports (limit: ${LIMITS.maxConcurrentUploads}).`,
          code: 'TOO_MANY_UPLOADS'
        });
      }
      activeUploads++;
      const imported = [];
      const failures = [];
      try {
        for (const fp of filePaths) {
          try {
            const media = await importSingleLocalMedia({
              mode,
              filePath: fp,
              targetProjectId,
              workspaceRoot: workspace,
              loadTargetProject: id => (project.id === id ? project : loadProjectById(id)),
              saveTargetProject: async (id, latestTarget, nextMedia) => {
                const normalizedTarget = normalizeProject(latestTarget);
                normalizedTarget.media.push(nextMedia);
                normalizedTarget.updatedAt = new Date().toISOString();
                if (normalizedTarget.agentState?.approvals?.['approve-inventory']) {
                  delete normalizedTarget.agentState.approvals['approve-inventory'];
                }
                refreshSyncStaleness(normalizedTarget);
                invalidateEdlIfChanged(normalizedTarget, 'New media source imported.');
                if (project.id === id) {
                  project = normalizedTarget;
                  await persistProject();
                } else {
                  await saveProjectSnapshot(normalizedTarget);
                }
              },
              operationRegistry,
              maxBytes: maxUploadBytes
            });
            imported.push(media);
          } catch (err) {
            failures.push({
              name: path.basename(String(fp)),
              code: err?.code ?? 'LOCAL_IMPORT_FAILED',
              error: err?.message ?? 'Failed to import media file.'
            });
          }
        }
        const statusCode = imported.length > 0 ? 201 : failures[0]?.code === 'FILE_NOT_FOUND' ? 404 : 400;
        return send(res, statusCode, {
          mode,
          targetProjectId,
          imported,
          failures
        });
      } finally {
        activeUploads = Math.max(0, activeUploads - 1);
      }
    }

    const relinkMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/relink$/);
    if (req.method === 'POST' && relinkMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const mediaId = decodeURIComponent(relinkMatch[1]);
      const body = await readJson(req);
      const targetProjectId =
        typeof body?.targetProjectId === 'string' && body.targetProjectId.trim()
          ? sanitizeProjectId(body.targetProjectId.trim())
          : project.id;
      const targetPath = typeof body?.filePath === 'string' ? body.filePath : '';
      const confirmExternalTransition = body?.confirmExternalTransition === true;

      try {
        const result = await relinkProjectMedia({
          mediaId,
          targetPath,
          targetProjectId,
          workspaceRoot: workspace,
          loadTargetProject: id => (project.id === id ? project : loadProjectById(id)),
          saveTargetProject: async (id, latestTarget, updatedMedia) => {
            const nextProject = {
              ...latestTarget,
              media: (latestTarget.media ?? []).map(m => (m.id === updatedMedia.id ? updatedMedia : m)),
              updatedAt: new Date().toISOString()
            };
            if (project.id === id) {
              project = nextProject;
              await persistProject();
            } else {
              await saveProjectSnapshot(nextProject);
            }
          },
          operationRegistry,
          confirmExternalTransition
        });
        return send(res, 200, result);
      } catch (err) {
        const status = err instanceof LocalImportError ? err.statusCode : 500;
        return send(res, status, {
          error: err?.message ?? 'Failed to relink media file.',
          code: err?.code ?? 'RELINK_FAILED'
        });
      }
    }

    const unlinkMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/media\/([^/]+)\/unlink$/);
    if (req.method === 'POST' && unlinkMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const targetProjectId = sanitizeProjectId(decodeURIComponent(unlinkMatch[1]));
      const mediaId = decodeURIComponent(unlinkMatch[2]);
      try {
        const result = await unlinkProjectMedia({
          projectId: targetProjectId,
          mediaId,
          workspaceRoot: workspace,
          loadTargetProject: id => (project.id === id ? project : loadProjectById(id)),
          saveTargetProject: async (id, latestTarget, nextMediaList) => {
            const nextProject = {
              ...latestTarget,
              media: nextMediaList,
              updatedAt: new Date().toISOString()
            };
            if (project.id === id) {
              project = nextProject;
              await persistProject();
            } else {
              await saveProjectSnapshot(nextProject);
            }
          },
          operationRegistry
        });
        return send(res, 200, result);
      } catch (err) {
        const status = err instanceof MediaUnlinkError ? err.statusCode : 500;
        return send(res, status, {
          error: err?.message ?? 'Failed to remove media record from project.',
          code: err?.code ?? 'UNLINK_FAILED',
          ...(err?.details ?? {})
        });
      }
    }

    const deletePreviewMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/media\/([^/]+)\/delete-preview$/);
    if (req.method === 'POST' && deletePreviewMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const targetProjectId = sanitizeProjectId(decodeURIComponent(deletePreviewMatch[1]));
      const mediaId = decodeURIComponent(deletePreviewMatch[2]);
      const preview = await createPhysicalDeletePreview({
        projectId: targetProjectId,
        mediaId,
        workspaceRoot: workspace,
        loadTargetProject: id => (project.id === id ? project : loadProjectById(id)),
        operationRegistry,
        tokenSigner: deleteTokenSigner
      });
      return send(res, 200, preview);
    }

    const deleteMediaMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/media\/([^/]+)\/delete$/);
    if (req.method === 'POST' && deleteMediaMatch) {
      const localCheck = isLoopbackLocalRequest(req);
      if (!localCheck.ok) {
        return send(res, 403, { error: localCheck.reason, code: 'LOCAL_ACCESS_REQUIRED' });
      }
      const targetProjectId = sanitizeProjectId(decodeURIComponent(deleteMediaMatch[1]));
      const mediaId = decodeURIComponent(deleteMediaMatch[2]);
      const body = await readJson(req);
      // Never accept client-supplied filesystem paths or generic confirmed: true
      const confirmationToken = typeof body?.confirmationToken === 'string' ? body.confirmationToken : '';
      try {
        const result = await deletePhysicalMedia({
          projectId: targetProjectId,
          mediaId,
          confirmationToken,
          tokenSigner: deleteTokenSigner,
          workspaceRoot: workspace,
          loadTargetProject: id => (project.id === id ? project : loadProjectById(id)),
          saveTargetProject: async (id, latestTarget, nextMediaList) => {
            const nextProject = {
              ...latestTarget,
              media: nextMediaList,
              updatedAt: new Date().toISOString()
            };
            if (project.id === id) {
              project = nextProject;
              await persistProject();
            } else {
              await saveProjectSnapshot(nextProject);
            }
          },
          operationRegistry
        });
        return send(res, 200, result);
      } catch (err) {
        const status = err instanceof MediaDeleteError ? err.statusCode : 500;
        return send(res, status, {
          error: err?.message ?? 'Failed to delete physical media file.',
          code: err?.code ?? 'DELETE_FAILED',
          ...(err?.details ?? {})
        });
      }
    }

    const streamMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/streams\/([^/]+)$/);
    if (req.method === 'PATCH' && streamMatch) {
      const [, mediaId, streamId] = streamMatch.map(decodeURIComponent);
      const body = await readJson(req);
      const media = project.media.find(item => item.id === mediaId);
      const stream = media?.streams.find(item => item.id === streamId);
      if (!stream) return send(res, 404, { error: 'Media stream not found.' });

      const patch = {};
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (Object.prototype.hasOwnProperty.call(body, 'category')) patch.category = body.category;
      if (Object.prototype.hasOwnProperty.call(body, 'priority')) patch.priority = body.priority;
      if (Object.prototype.hasOwnProperty.call(body, 'syncReference')) patch.syncReference = body.syncReference;
      if (Object.prototype.hasOwnProperty.call(body, 'sourceLabel')) patch.sourceLabel = body.sourceLabel;

      // Backward compatibility if a legacy caller sends `{ role }`.
      if (
        typeof body.role === 'string' &&
        !Object.prototype.hasOwnProperty.call(patch, 'category') &&
        !Object.prototype.hasOwnProperty.call(patch, 'priority')
      ) {
        const mapped = migrateLegacyRole(body.role, stream.type);
        patch.category = mapped.category;
        if (mapped.category !== null) patch.priority = mapped.priority;
        if (mapped.syncReference) patch.syncReference = true;
        stream.legacyRole = body.role;
      }

      const { stream: updatedStream, changedStreams } = applyStreamClassificationPatch(project, stream, patch);
      project.updatedAt = new Date().toISOString();
      if (project.agentState?.approvals?.['approve-inventory']) {
        const summaryInfo = summarizeProductionSources(project);
        if (!summaryInfo.classificationReady) {
          delete project.agentState.approvals['approve-inventory'];
        }
      }
      refreshSyncStaleness(project);
      invalidateEdlIfChanged(project, 'Source stream configuration changed.');
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      await persistProject();
      return send(res, 200, { ...updatedStream, changedStreams });
    }

    if (req.method === 'GET' && url.pathname === '/api/sync') {
      refreshSyncStaleness(project);
      return send(res, 200, {
        sync: decorateSyncState(project.sync),
        effectiveReference: formatEffectiveRef(selectSyncReference(project))
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/sync/run') {
      const body = await readJson(req);
      const targetProjectId = project.id;
      const preserveManual = body.preserveManual !== false;
      const working = structuredClone(project);
      const syncResult = await operationRegistry.run(
        { type: 'sync', projectId: targetProjectId, label: 'sync' },
        () => runProjectSynchronization(working, { preserveManual })
      );
      if (project.id === targetProjectId) {
        project.sync = syncResult;
        project.updatedAt = new Date().toISOString();
        invalidateEdlIfChanged(project, 'Synchronization results updated.');
        if (project.agentState?.lastPlan) {
          project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
        }
        await persistProject();
      } else {
        working.sync = syncResult;
        working.updatedAt = new Date().toISOString();
        invalidateEdlIfChanged(working, 'Synchronization results updated.');
        await saveProjectSnapshot(working);
      }
      return send(res, 200, {
        sync: decorateSyncState(syncResult),
        effectiveReference: formatEffectiveRef(selectSyncReference(working))
      });
    }

    const syncStreamMatch = url.pathname.match(/^\/api\/sync\/streams\/([^/]+)$/);
    if (req.method === 'PATCH' && syncStreamMatch) {
      const streamId = decodeURIComponent(syncStreamMatch[1]);
      const body = await readJson(req);
      const syncResult = applyManualSyncOffset(project, streamId, {
        offsetSeconds: body.offsetSeconds,
        reset: Boolean(body.reset),
        note: body.note ?? null
      });
      project.updatedAt = new Date().toISOString();
      invalidateEdlIfChanged(project, 'Manual synchronization offset updated.');
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      await persistProject();
      return send(res, 200, {
        sync: decorateSyncState(syncResult),
        effectiveReference: formatEffectiveRef(selectSyncReference(project))
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/plan') {
      const body = await readJson(req);
      const instruction = typeof body.instruction === 'string' ? body.instruction.trim().slice(0, 2000) : undefined;
      project.agentState = project.agentState ?? { instruction: '', answers: {}, approvals: {}, planHistory: [], lastPlan: null };
      if (instruction !== undefined) {
        project.agentState.instruction = instruction;
        invalidateEdlIfChanged(project, 'Agent editing directive updated.');
      }
      const plan = createInitialPlan(project, { instruction: project.agentState.instruction });
      project.agentState.lastPlan = plan;
      project.agentState.planHistory = [
        {
          id: randomUUID(),
          createdAt: plan.generatedAt,
          instruction: plan.instruction,
          summary: plan.summary,
          nextAction: plan.nextAction,
          stats: plan.stats
        },
        ...(project.agentState.planHistory ?? [])
      ].slice(0, 12);
      project.updatedAt = new Date().toISOString();
      await persistProject();
      return send(res, 200, plan);
    }

    if (req.method === 'GET' && url.pathname === '/api/edl') {
      if (project.edl) invalidateEdlIfChanged(project, 'Project state changed since last EDL generation.');
      return send(res, 200, {
        edl: project.edl ?? null,
        options: {
          outputPresets: Object.values(OUTPUT_PRESETS).map(p => ({ id: p.id, label: p.label })),
          presenterModes: PRESENTER_MODES,
          pipPositions: PIP_POSITIONS,
          gapFallbackModes: GAP_FALLBACK_MODES,
          transitionStyles: TRANSITION_STYLES
        }
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/edl/plan') {
      const body = await readJson(req);
      if (typeof body.instruction === 'string') {
        project.agentState = project.agentState ?? { instruction: '', answers: {}, approvals: {}, planHistory: [], lastPlan: null };
        project.agentState.instruction = body.instruction.trim().slice(0, 2000);
      }
      const overrides = body.overrides && typeof body.overrides === 'object' ? body.overrides : {};
      const edl = await planProjectEdl(project, {
        instruction: typeof body.instruction === 'string' ? body.instruction : undefined,
        overrides: body.resetOverrides ? {} : overrides,
        previousEdl: body.resetOverrides ? { ...project.edl, overrides: {} } : project.edl
      });
      project.edl = edl;
      project.updatedAt = new Date().toISOString();
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      await persistProject();
      return send(res, 200, { edl });
    }

    if (req.method === 'PATCH' && url.pathname === '/api/edl') {
      const body = await readJson(req);
      if (!project.edl) {
        return send(res, 404, { error: 'Generate an EDL before editing decisions.' });
      }
      const incoming = body.overrides && typeof body.overrides === 'object' ? body.overrides : body;
      if (Object.prototype.hasOwnProperty.call(incoming, 'graphics')) {
        const check = validateGraphics(incoming.graphics, project.edl.totalDurationSeconds);
        if (!check.valid) {
          return send(res, 400, { error: `Invalid graphics: ${check.errors.join('; ')}` });
        }
        incoming.graphics = check.normalized;
      }
      if (Object.prototype.hasOwnProperty.call(incoming, 'captions')) {
        const capCheck = validateCaptions(incoming.captions, project.edl.totalDurationSeconds);
        if (!capCheck.valid) {
          return send(res, 400, { error: `Invalid captions: ${capCheck.errors.join('; ')}` });
        }
        incoming.captions = capCheck.normalized;
      }
      if (Object.prototype.hasOwnProperty.call(incoming, 'pipBorder')) {
        const borderCheck = validatePipBorder(incoming.pipBorder);
        if (!borderCheck.valid) {
          return send(res, 400, { error: `Invalid PiP border: ${borderCheck.errors.join('; ')}`, code: 'INVALID_PIP_BORDER' });
        }
        incoming.pipBorder = borderCheck.normalized ?? { enabled: false, color: '#FFFFFF', width: 4, opacity: 1 };
      }
      if (Object.prototype.hasOwnProperty.call(incoming, 'captionStyle') && incoming.captionStyle !== undefined) {
        incoming.captionStyle = normalizeCaptionStyle(incoming.captionStyle);
      }
      const mergedSegments = incoming.segments && typeof incoming.segments === 'object'
        ? { ...(project.edl.overrides?.segments ?? {}), ...incoming.segments }
        : (project.edl.overrides?.segments ?? {});
      const changeType = Object.prototype.hasOwnProperty.call(incoming, 'captions') || Object.prototype.hasOwnProperty.call(incoming, 'captionStyle')
        ? 'captions-update'
        : Object.prototype.hasOwnProperty.call(incoming, 'graphics')
          ? 'graphics-update'
          : 'composition-override';
      const edl = await planProjectEdl(project, {
        changeType,
        overrides: {
          ...(project.edl.overrides ?? {}),
          ...incoming,
          segments: mergedSegments
        }
      });
      project.edl = edl;
      project.updatedAt = new Date().toISOString();
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      await persistProject();
      return send(res, 200, { edl });
    }

    if (req.method === 'POST' && url.pathname === '/api/graphics/suggest') {
      if (!project.edl) {
        return send(res, 404, { error: 'Generate an EDL before drafting graphics.' });
      }
      const result = await suggestProjectGraphics(project, project.edl);
      return send(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/graphics/preview') {
      if (!project.edl) {
        return send(res, 404, { error: 'Generate an EDL before previewing graphics.' });
      }
      const body = await readJson(req);
      const rawGraphic = body.graphic;
      const fps = project.edl.output?.frameRate || 30;
      const totalDur = project.edl.totalDurationSeconds;
      const still = await renderGraphicPreviewStill({
        graphic: rawGraphic,
        fps,
        totalDurationSeconds: totalDur
      });
      const defaultPreviewTime =
        still.graphic.timelineIn + Math.min(0.6, (still.graphic.timelineOut - still.graphic.timelineIn) / 2);
      const requestedTime =
        typeof body.timelineSeconds === 'number' && Number.isFinite(body.timelineSeconds)
          ? body.timelineSeconds
          : defaultPreviewTime;
      const { pngBuffer: frameBuffer, frameInfo } = await extractRealTimelineFramePng({
        project,
        edl: project.edl,
        timelineSeconds: requestedTime
      });
      const coords = resolveGraphicPixelCoords(still.graphic, frameInfo.outputWidth, frameInfo.outputHeight);
      return send(res, 200, {
        graphic: still.graphic,
        frame: still.frame,
        durationInFrames: still.durationInFrames,
        timelineSeconds: frameInfo.timelineSeconds,
        outputWidth: frameInfo.outputWidth,
        outputHeight: frameInfo.outputHeight,
        coords,
        frameInfo: {
          segmentId: frameInfo.segmentId,
          segmentIndex: frameInfo.segmentIndex,
          layout: frameInfo.layout,
          baseMediaName: frameInfo.base?.mediaName ?? null,
          baseSourceTimeSeconds: frameInfo.base?.sourceTimeSeconds ?? null,
          presenterMediaName: frameInfo.presenter?.mediaName ?? null,
          presenterSourceTimeSeconds: frameInfo.presenter?.sourceTimeSeconds ?? null,
          transition: frameInfo.transition
            ? {
                type: frameInfo.transition.type,
                durationSeconds: frameInfo.transition.durationSeconds,
                progress: frameInfo.transition.progress,
                fromSegmentId: frameInfo.transition.fromSegmentId
              }
            : null
        },
        graphicPngDataUrl: `data:image/png;base64,${still.pngBuffer.toString('base64')}`,
        framePngDataUrl: `data:image/png;base64,${frameBuffer.toString('base64')}`
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/edl/approval') {
      const body = await readJson(req);
      if (!project.edl) {
        return send(res, 404, { error: 'No EDL exists for this project yet.' });
      }
      const prevEdlSnapshot = structuredClone(project.edl);
      const prevStatus = project.edl.approval?.status ?? 'pending';
      invalidateEdlIfChanged(project, 'Project state changed since last EDL generation.');
      if (prevStatus === 'approved' && project.edl.approval?.status === 'invalidated') {
        await appendAuditEvent(workspace, {
          eventType: 'edl.approval_invalidated',
          projectId: project.id,
          actor: { type: 'system', id: null },
          requestId: incomingReqId,
          source: 'POST /api/edl/approval',
          targetId: project.edl.planId,
          edlVersion: project.edl.version,
          edlHash: project.edl.edlHash,
          previousState: 'approved',
          newState: 'invalidated',
          outcome: 'invalidated',
          reason: project.edl.approval?.note ?? 'Project state changed since last EDL generation.'
        });
      }

      // Idempotent duplicate request handling (same version, hash, and decision already stored)
      if (
        (body.decision === 'approved' || body.decision === 'rejected') &&
        Number(body.version) === project.edl.version &&
        String(body.edlHash) === project.edl.edlHash &&
        project.edl.approval?.status === body.decision &&
        !project.edl.stale
      ) {
        await appendAuditEvent(workspace, {
          eventType: body.decision === 'approved' ? 'edl.approval_accepted' : 'edl.approval_rejected',
          projectId: project.id,
          actor: { type: 'human', id: null },
          requestId: incomingReqId,
          source: 'POST /api/edl/approval',
          targetId: project.edl.planId,
          edlVersion: project.edl.version,
          edlHash: project.edl.edlHash,
          previousState: project.edl.approval.status,
          newState: body.decision,
          outcome: body.decision === 'approved' ? 'accepted' : 'rejected',
          reason: 'Idempotent duplicate approval request.'
        });
        return send(res, 200, { edl: project.edl, idempotent: true });
      }

      // Phase 1: durably record requested event BEFORE mutating approval state
      await appendAuditEvent(workspace, {
        eventType: 'edl.approval_requested',
        projectId: project.id,
        actor: { type: 'human', id: null },
        requestId: incomingReqId,
        source: 'POST /api/edl/approval',
        targetId: project.edl.planId,
        edlVersion: body.version ?? project.edl.version,
        edlHash: body.edlHash ?? project.edl.edlHash,
        previousState: project.edl.approval?.status ?? 'pending',
        newState: body.decision ?? null,
        outcome: 'requested',
        reason: typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null
      });

      let edl;
      try {
        edl = applyEdlApproval(project.edl, {
          decision: body.decision,
          version: body.version,
          edlHash: body.edlHash,
          note: body.note ?? null
        });
      } catch (approvalErr) {
        await appendAuditEvent(workspace, {
          eventType: 'edl.approval_failed',
          projectId: project.id,
          actor: { type: 'human', id: null },
          requestId: incomingReqId,
          source: 'POST /api/edl/approval',
          targetId: project.edl.planId,
          edlVersion: body.version ?? project.edl.version,
          edlHash: body.edlHash ?? project.edl.edlHash,
          previousState: project.edl.approval?.status ?? 'pending',
          newState: project.edl.approval?.status ?? 'pending',
          outcome: 'rejected',
          errorCode: 'APPROVAL_REJECTED',
          reason: approvalErr.message
        }).catch(() => {});
        throw approvalErr;
      }

      project.edl = edl;
      project.updatedAt = new Date().toISOString();
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      try {
        await persistProject();
      } catch (persistErr) {
        // Roll back in-memory state if persistence fails so state and disk stay consistent
        project.edl = prevEdlSnapshot;
        await appendAuditEvent(workspace, {
          eventType: 'edl.approval_failed',
          projectId: project.id,
          actor: { type: 'system', id: null },
          requestId: incomingReqId,
          source: 'POST /api/edl/approval',
          targetId: prevEdlSnapshot.planId,
          edlVersion: edl.version,
          edlHash: edl.edlHash,
          previousState: prevEdlSnapshot.approval?.status ?? 'pending',
          newState: prevEdlSnapshot.approval?.status ?? 'pending',
          outcome: 'failed',
          errorCode: 'PERSIST_FAILED',
          reason: persistErr.message
        }).catch(() => {});
        throw persistErr;
      }

      await appendAuditEvent(workspace, {
        eventType: body.decision === 'approved' ? 'edl.approval_accepted' : 'edl.approval_rejected',
        projectId: project.id,
        actor: { type: 'human', id: null },
        requestId: incomingReqId,
        source: 'POST /api/edl/approval',
        targetId: edl.planId,
        edlVersion: edl.version,
        edlHash: edl.edlHash,
        previousState: prevEdlSnapshot.approval?.status ?? 'pending',
        newState: edl.approval.status,
        outcome: body.decision === 'approved' ? 'accepted' : 'rejected',
        reason: edl.approval.note
      });
      return send(res, 200, { edl });
    }

    if (req.method === 'GET' && url.pathname === '/api/edl/proposals') {
      const proposals = await loadProjectProposals(workspace, project.id);
      return send(res, 200, { proposals });
    }

    if (req.method === 'POST' && url.pathname === '/api/edl/propose') {
      if (!project.edl) {
        return send(res, 404, { error: 'No base EDL exists for this project yet.' });
      }
      const body = await readJson(req);
      const rawIntel = await loadProjectIntelligence(workspace, project);
      const intel = rawIntel?.visualAnalysis
        ? { ...rawIntel, visualAnalysis: projectVisualAnalysisToTimeline(rawIntel.visualAnalysis, project) }
        : rawIntel;
      const semFp = computeSemanticInputFingerprint({ project, intelligence: intel });
      const semanticAnalysis = await loadProjectSemanticAnalysis(workspace, project.id, { currentFingerprint: semFp });
      // Strictly read-only toward project.edl: stores proposal separately unless persist === false
      const proposal = buildProposedEdl({
        project,
        baseEdl: project.edl,
        recommendations: body.recommendations ?? [],
        approvedRecommendationIds: body.approvedRecommendationIds ?? [],
        intelligence: intel,
        semanticAnalysis
      });
      if (body.persist !== false) {
        const list = await loadProjectProposals(workspace, project.id);
        const existing = list.find(p => p.proposalKey && p.proposalKey === proposal.proposalKey && p.status !== 'applied');
        if (existing) {
          return send(res, 200, { proposal: existing, deduplicated: true });
        }
        await saveProjectProposals(workspace, project.id, [proposal, ...list].slice(0, 20));
      }
      return send(res, 200, { proposal, deduplicated: false });
    }

    const proposalApproveMatch = url.pathname.match(/^\/api\/edl\/proposals\/([^/]+)\/approve$/);
    if (req.method === 'POST' && proposalApproveMatch) {
      const proposalId = decodeURIComponent(proposalApproveMatch[1]);
      const body = await readJson(req);
      const list = await loadProjectProposals(workspace, project.id);
      const idx = list.findIndex(p => p.proposalId === proposalId);
      if (idx === -1) return send(res, 404, { error: 'Proposal not found.' });
      const updated = approveProposal(list[idx], {
        decision: body.decision,
        proposalId,
        baseEdlHash: body.baseEdlHash,
        baseEdlVersion: body.baseEdlVersion,
        currentEdl: project.edl,
        note: body.note ?? null
      });
      list[idx] = updated;
      await saveProjectProposals(workspace, project.id, list);
      await appendAuditEvent(workspace, {
        eventType: body.decision === 'approved' ? 'proposal.approved' : 'proposal.rejected',
        projectId: project.id,
        actor: { type: 'human', id: null },
        requestId: incomingReqId,
        source: 'POST /api/edl/proposals/:id/approve',
        targetId: proposalId,
        edlVersion: project.edl?.version ?? null,
        edlHash: body.baseEdlHash ?? null,
        previousState: 'pending_approval',
        newState: updated.status,
        outcome: body.decision === 'approved' ? 'accepted' : 'rejected',
        reason: typeof body.note === 'string' ? body.note : null
      }).catch(() => {});
      return send(res, 200, { proposal: updated });
    }

    const proposalApplyMatch = url.pathname.match(/^\/api\/edl\/proposals\/([^/]+)\/apply$/);
    if (req.method === 'POST' && proposalApplyMatch) {
      const proposalId = decodeURIComponent(proposalApplyMatch[1]);
      const list = await loadProjectProposals(workspace, project.id);
      const idx = list.findIndex(p => p.proposalId === proposalId);
      if (idx === -1) return send(res, 404, { error: 'Proposal not found.' });
      const rawIntel = await loadProjectIntelligence(workspace, project);
      const intel = rawIntel?.visualAnalysis
        ? { ...rawIntel, visualAnalysis: projectVisualAnalysisToTimeline(rawIntel.visualAnalysis, project) }
        : rawIntel;
      const semFp = computeSemanticInputFingerprint({ project, intelligence: intel });
      const semanticAnalysis = await loadProjectSemanticAnalysis(workspace, project.id, { currentFingerprint: semFp });
      const { newEdl, proposal: appliedProposal } = applyApprovedProposal({
        project,
        proposal: list[idx],
        semanticAnalysis
      });
      list[idx] = appliedProposal;
      await saveProjectProposals(workspace, project.id, list);
      project.edl = newEdl;
      project.updatedAt = new Date().toISOString();
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      await persistProject();
      await appendAuditEvent(workspace, {
        eventType: 'proposal.applied',
        projectId: project.id,
        actor: { type: 'human', id: null },
        requestId: incomingReqId,
        source: 'POST /api/edl/proposals/:id/apply',
        targetId: proposalId,
        edlVersion: newEdl.version,
        edlHash: newEdl.edlHash,
        previousState: 'approved',
        newState: 'pending',
        outcome: 'accepted',
        reason: `Applied proposal to create EDL v${newEdl.version} (approval remains pending).`
      }).catch(() => {});
      return send(res, 200, { edl: newEdl, proposal: appliedProposal });
    }

    if (req.method === 'GET' && url.pathname === '/api/render/status') {
      return send(res, 200, {
        activeRender: getPublicRenderState(),
        defaults: DEFAULT_RENDER_OPTIONS
      });
    }

    const startOrchestratedExecution = async body => {
      if (executionStarting || isActiveExecution(activeRender)) {
        await appendAuditEvent(workspace, {
          eventType: 'execution.duplicate_rejected',
          projectId: project.id,
          actor: { type: 'human', id: null },
          requestId: incomingReqId,
          source: url.pathname,
          targetId: activeRender?.id ?? null,
          edlVersion: project.edl?.version ?? null,
          edlHash: project.edl?.edlHash ?? null,
          previousState: activeRender?.status ?? 'running',
          newState: activeRender?.status ?? 'running',
          outcome: 'rejected',
          errorCode: 'JOB_ALREADY_RUNNING',
          reason: 'Rejected duplicate execution while another job is active.'
        }).catch(() => {});
        const conflict = new ExecutionError(
          `An execution job is already in progress (${activeRender?.stage ?? activeRender?.phase ?? 'starting'}, ${activeRender?.percent ?? 0}% complete). Cancel or wait for it to finish.`,
          409,
          'JOB_ALREADY_RUNNING',
          { activeRender: getPublicRenderState() }
        );
        throw conflict;
      }
      executionStarting = true;
      let jobStarted = false;
      try {
        const options = normalizeRenderOptions(body);
        const binding = {
          edlVersion: body?.edlVersion,
          edlHash: body?.edlHash
        };
        try {
          await validateExecutionRequest(project, binding, options);
        } catch (valErr) {
          await appendAuditEvent(workspace, {
            eventType: 'execution.rejected',
            projectId: project.id,
            actor: { type: 'human', id: null },
            requestId: incomingReqId,
            source: url.pathname,
            targetId: project.edl?.planId ?? null,
            edlVersion: project.edl?.version ?? null,
            edlHash: project.edl?.edlHash ?? null,
            previousState: project.edl?.approval?.status ?? null,
            newState: project.edl?.approval?.status ?? null,
            outcome: 'rejected',
            errorCode: valErr?.code ?? 'VALIDATION_FAILED',
            reason: valErr.message
          }).catch(() => {});
          throw valErr;
        }

        const jobId = randomUUID();
        const targetProjectId = project.id;
        const working = structuredClone(project);
        const abortController = new AbortController();
        activeRenderAbort = abortController;
        const renderOp = operationRegistry.start({
          type: 'render',
          projectId: targetProjectId,
          label: jobId
        });

        activeRender = {
          id: jobId,
          projectId: targetProjectId,
          edlVersion: working.edl.version,
          edlHash: working.edl.edlHash,
          status: 'queued',
          stage: 'queued',
          phase: 'queued',
          percent: 0,
          currentTimeSeconds: 0,
          totalDurationSeconds: working.edl.totalDurationSeconds,
          speed: null,
          frame: 0,
          elapsedSeconds: 0,
          error: null,
          errors: [],
          warnings: [],
          deliverableId: null,
          validation: null,
          planSummary: null,
          options,
          startedAt: new Date().toISOString(),
          finishedAt: null
        };
        jobStarted = true;

        const snapshotJob = getPublicRenderState();
        void executeOrchestratedRender({
          project: working,
          workspaceDir: workspace,
          rawOptions: options,
          binding,
          jobId,
          requestId: incomingReqId,
          source: url.pathname,
          signal: abortController.signal,
          persistDeliverable: decoratedDeliverable =>
            commitDeliverableSnapshot({
              targetProjectId,
              decoratedDeliverable,
              jobId,
              getActiveProject: () => project,
              loadProjectById,
              saveSnapshot: saveProjectSnapshot,
              persistActivePointer: nextSnapshot => persistActivePointer(nextSnapshot),
              pointerMaxAttempts: 2,
              onWarning: diag => {
                console.warn(
                  JSON.stringify({
                    level: 'warn',
                    event: 'deliverable.active_pointer_update_failed',
                    ...diag
                  })
                );
              }
            }),
          onUpdate: updatedJob => {
            if (!activeRender || activeRender.id !== jobId) return;
            activeRender = { ...updatedJob };
          }
        })
          .then(({ job }) => {
            if (activeRender && activeRender.id === jobId) {
              activeRender = { ...job };
            }
          })
          .catch(err => {
            if (!activeRender || activeRender.id !== jobId) return;
            const cancelled = err?.code !== 'DELIVERABLE_PERSIST_FAILED' && err?.code === 'ABORTED';
            activeRender = {
              ...activeRender,
              status: cancelled ? 'cancelled' : 'failed',
              stage: cancelled ? 'cancelled' : 'failed',
              phase: cancelled ? 'cancelled' : 'failed',
              error: err?.message ?? 'Execution failed.',
              errors: activeRender.errors?.length ? activeRender.errors : [err?.message ?? 'Execution failed.'],
              validation: err?.details?.validation ?? activeRender.validation ?? null,
              deliverableId: null,
              finishedAt: new Date().toISOString()
            };
          })
          .finally(() => {
            operationRegistry.finish(renderOp.id);
            if (activeRenderAbort === abortController) {
              activeRenderAbort = null;
            }
          });

        return snapshotJob;
      } finally {
        executionStarting = false;
        if (!jobStarted && activeRenderAbort && !isActiveExecution(activeRender)) {
          activeRenderAbort = null;
        }
      }
    };

    if (req.method === 'POST' && url.pathname === '/api/render') {
      const body = await readJson(req);
      const snapshotJob = await startOrchestratedExecution(body);
      return send(res, 202, { job: snapshotJob });
    }

    if (req.method === 'POST' && url.pathname === '/api/render/cancel') {
      if (!isActiveExecution(activeRender) || !activeRenderAbort) {
        return send(res, 409, { error: 'No render is currently running.' });
      }
      activeRenderAbort.abort();
      activeRender = {
        ...activeRender,
        phase: 'cancelling'
      };
      return send(res, 200, { activeRender: getPublicRenderState() });
    }

    if (req.method === 'POST' && url.pathname === '/api/executions/reconcile') {
      const result = await reconcileInterruptedExecutions(workspace, project.id, {
        activeJobId: activeRender && activeRender.projectId === project.id && isActiveExecution(activeRender)
          ? activeRender.id
          : null,
        requestId: incomingReqId,
        source: 'POST /api/executions/reconcile'
      });
      return send(res, 200, { projectId: project.id, ...result });
    }

    if (req.method === 'GET' && url.pathname === '/api/audit/verify') {
      const verification = await verifyAuditChain(workspace, project.id);
      return send(res, 200, verification);
    }

    if (req.method === 'GET' && url.pathname === '/api/audit/approvals') {
      const result = await readAuditEvents(workspace, project.id, {
        limit: Number(url.searchParams.get('limit')) || 100,
        eventTypes: [
          'edl.approval_requested',
          'edl.approval_accepted',
          'edl.approval_rejected',
          'edl.approval_invalidated',
          'edl.approval_failed',
          'proposal.approved',
          'proposal.rejected',
          'proposal.applied',
          'qa.approval_requested',
          'qa.approval_accepted',
          'qa.approval_rejected'
        ]
      });
      return send(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/audit') {
      const result = await readAuditEvents(workspace, project.id, {
        limit: Number(url.searchParams.get('limit')) || 100,
        eventType: url.searchParams.get('eventType'),
        targetId: url.searchParams.get('targetId'),
        outcome: url.searchParams.get('outcome')
      });
      return send(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/executions/plan') {
      const body = await readJson(req);
      const plan = buildExecutionPlan(project, body);
      return send(res, 200, { plan });
    }

    if (req.method === 'GET' && url.pathname === '/api/executions') {
      const history = await loadExecutionHistory(workspace, project.id);
      const activeForProject =
        activeRender && activeRender.projectId === project.id ? getPublicRenderState() : null;
      return send(res, 200, {
        projectId: project.id,
        activeJob: activeForProject,
        jobs: history.jobs
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/executions') {
      const body = await readJson(req);
      const snapshotJob = await startOrchestratedExecution(body);
      return send(res, 202, { job: snapshotJob });
    }

    const executionCancelMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && executionCancelMatch) {
      const execId = decodeURIComponent(executionCancelMatch[1]);
      if (!activeRender || activeRender.id !== execId || !isActiveExecution(activeRender) || !activeRenderAbort) {
        return send(res, 409, { error: 'Execution job is not currently running.' });
      }
      activeRenderAbort.abort();
      activeRender = {
        ...activeRender,
        phase: 'cancelling'
      };
      return send(res, 200, { activeJob: getPublicRenderState() });
    }

    const executionLogMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/log$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && executionLogMatch) {
      const execId = decodeURIComponent(executionLogMatch[1]);
      const history = await loadExecutionHistory(workspace, project.id);
      const jobRecord = history.jobs.find(j => j.id === execId);
      if (!jobRecord) return send(res, 404, { error: 'Execution job not found.' });
      const safePath = resolveSafeWorkspacePath(path.join(workspace, project.id), jobRecord.logPath);
      if (!safePath) return send(res, 404, { error: 'Execution log path is unavailable.' });
      try {
        await streamLocalFileWithRange(req, res, safePath, 'text/plain; charset=utf-8');
      } catch (streamErr) {
        if (streamErr?.code === 'ENOENT') return send(res, 404, { error: 'Execution log file is missing on disk.' });
        throw streamErr;
      }
      return;
    }

    const executionValidationMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/validation$/);
    if (req.method === 'GET' && executionValidationMatch) {
      const execId = decodeURIComponent(executionValidationMatch[1]);
      const liveMatch = activeRender && activeRender.projectId === project.id && activeRender.id === execId ? activeRender : null;
      const history = await loadExecutionHistory(workspace, project.id);
      const jobRecord = liveMatch ?? history.jobs.find(j => j.id === execId);
      if (!jobRecord) return send(res, 404, { error: 'Execution job not found.' });
      return send(res, 200, {
        jobId: jobRecord.id,
        status: jobRecord.status,
        stage: jobRecord.stage ?? jobRecord.phase,
        validation: jobRecord.validation ?? null
      });
    }

    const executionDetailMatch = url.pathname.match(/^\/api\/executions\/([^/]+)$/);
    if (req.method === 'GET' && executionDetailMatch) {
      const execId = decodeURIComponent(executionDetailMatch[1]);
      if (activeRender && activeRender.projectId === project.id && activeRender.id === execId) {
        return send(res, 200, { job: getPublicRenderState() });
      }
      const history = await loadExecutionHistory(workspace, project.id);
      const jobRecord = history.jobs.find(j => j.id === execId);
      if (!jobRecord) return send(res, 404, { error: 'Execution job not found.' });
      return send(res, 200, { job: jobRecord });
    }

    const executionQaMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/qa$/);
    if (req.method === 'GET' && executionQaMatch) {
      const execId = decodeURIComponent(executionQaMatch[1]);
      const qaStore = await loadQaReports(workspace, project.id);
      const matching = qaStore.reports.filter(r => r.executionId === execId);
      return send(res, 200, {
        executionId: execId,
        latest: matching[0] ?? null,
        reports: matching
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/qa') {
      const qaStore = await loadQaReports(workspace, project.id);
      return send(res, 200, {
        projectId: project.id,
        reports: qaStore.reports
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/captions/generate') {
      if (!project.edl) {
        return send(res, 404, { error: 'Generate an EDL before generating captions.' });
      }
      const body = await readJson(req);
      let transcriptSegments = Array.isArray(body?.transcriptSegments) ? body.transcriptSegments : null;
      let sourceMeta = null;
      if (!transcriptSegments) {
        const intel = await loadProjectIntelligence(workspace, project);
        transcriptSegments = intel?.transcription?.segments ?? [];
        if (intel?.audioSource) {
          sourceMeta = {
            mediaId: intel.audioSource.mediaId,
            streamId: intel.audioSource.streamId,
            language: intel.model?.language ?? null,
            engine: intel.model?.engine ?? 'whisper'
          };
        }
      }
      const result = generateCaptionsFromTranscript({
        transcriptSegments,
        edl: project.edl,
        style: body?.style ?? project.edl.overrides?.captionStyle,
        language: typeof body?.language === 'string' ? body.language : null,
        sourceMeta
      });
      const collisions = detectCaptionCollisions(result.captions, project.edl, body?.style ?? project.edl.overrides?.captionStyle);
      return send(res, 200, {
        ...result,
        collisions,
        presets: CAPTION_STYLE_PRESETS
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/captions/validate') {
      if (!project.edl) {
        return send(res, 404, { error: 'Generate an EDL before validating captions.' });
      }
      const body = await readJson(req);
      const cues = Array.isArray(body?.captions) ? body.captions : (project.edl.captions ?? []);
      const style = body?.style ?? project.edl.overrides?.captionStyle;
      const validation = validateCaptions(cues, project.edl.totalDurationSeconds);
      const collisions = validation.valid ? detectCaptionCollisions(validation.normalized, project.edl, style) : [];
      return send(res, 200, { ...validation, collisions });
    }

    if (req.method === 'POST' && url.pathname === '/api/captions/export') {
      const body = await readJson(req);
      const format = body?.format === 'vtt' ? 'vtt' : 'srt';
      const cues = Array.isArray(body?.captions) ? body.captions : (project.edl?.captions ?? []);
      const validation = validateCaptions(cues, project.edl?.totalDurationSeconds ?? null);
      if (!validation.valid) {
        return send(res, 400, { error: `Invalid captions: ${validation.errors.join('; ')}` });
      }
      const content = format === 'vtt' ? exportCaptionsVtt(validation.normalized) : exportCaptionsSrt(validation.normalized);
      return send(res, 200, { format, cueCount: validation.normalized.length, content });
    }

    if (req.method === 'POST' && url.pathname === '/api/qa/run') {
      const body = await readJson(req);
      const execId = typeof body?.executionId === 'string' ? body.executionId.trim() : '';
      if (!execId) return send(res, 400, { error: 'executionId is required to run QA.' });
      const history = await loadExecutionHistory(workspace, project.id);
      const execRecord = history.jobs.find(j => j.id === execId);
      if (!execRecord) return send(res, 404, { error: 'Execution record not found in active project.' });
      if (execRecord.status !== 'completed' && !execRecord.outputPath) {
        return send(res, 409, { error: `Cannot run QA on execution in status "${execRecord.status}" with no output file.` });
      }
      const deliv = execRecord.deliverableId
        ? (project.deliverables ?? []).find(d => d.id === execRecord.deliverableId)
        : null;
      const targetOutput = execRecord.outputPath || deliv?.outputPath;
      const safeOut = resolveSafeWorkspacePath(path.join(workspace, project.id), targetOutput);
      if (!safeOut) return send(res, 404, { error: 'Execution output file path is unavailable.' });
      await appendAuditEvent(workspace, {
        eventType: 'qa.run_requested',
        projectId: project.id,
        actor: { type: 'human', id: null },
        requestId: incomingReqId,
        source: 'POST /api/qa/run',
        targetId: execId,
        edlVersion: execRecord.edlVersion ?? project.edl?.version ?? null,
        edlHash: execRecord.edlHash ?? project.edl?.edlHash ?? null,
        outcome: 'requested',
        reason: 'Independent QA run requested.'
      }).catch(() => {});
      let report;
      try {
        report = await operationRegistry.run(
          { type: 'qa', projectId: project.id, label: execId },
          () => runQualityAssurance({
            project,
            execution: {
              ...execRecord,
              compositionMetadata: execRecord.compositionMetadata ?? deliv?.compositionMetadata ?? null
            },
            outputPath: safeOut,
            workspaceDir: workspace,
            samplingOptions: body?.samplingOptions && typeof body.samplingOptions === 'object' ? body.samplingOptions : {}
          })
        );
      } catch (qaErr) {
        await appendAuditEvent(workspace, {
          eventType: 'qa.failed',
          projectId: project.id,
          actor: { type: 'system', id: null },
          requestId: incomingReqId,
          source: 'POST /api/qa/run',
          targetId: execId,
          edlVersion: execRecord.edlVersion ?? null,
          edlHash: execRecord.edlHash ?? null,
          outcome: 'failed',
          errorCode: qaErr?.code ?? 'QA_FAILED',
          reason: qaErr.message
        }).catch(() => {});
        throw qaErr;
      }
      await appendAuditEvent(workspace, {
        eventType: 'qa.completed',
        projectId: project.id,
        actor: { type: 'system', id: null },
        requestId: incomingReqId,
        source: 'POST /api/qa/run',
        targetId: report.qaId,
        edlVersion: report.edlVersion,
        edlHash: report.edlHash,
        newState: report.overallStatus,
        outcome: 'completed',
        reason: `QA classification: ${report.classification} (qualityApproved: false).`
      }).catch(() => {});
      return send(res, 201, { report });
    }

    const qaApproveMatch = url.pathname.match(/^\/api\/qa\/([^/]+)\/approve$/);
    if (req.method === 'POST' && qaApproveMatch) {
      const qaId = decodeURIComponent(qaApproveMatch[1]);
      const body = await readJson(req);
      const report = await decideQaApproval(workspace, project.id, qaId, {
        decision: body?.decision,
        note: body?.note ?? null,
        requestId: incomingReqId,
        source: 'POST /api/qa/:id/approve'
      });
      return send(res, 200, { report });
    }

    const qaEvidenceMatch = url.pathname.match(/^\/api\/qa\/([^/]+)\/evidence\/([^/]+)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && qaEvidenceMatch) {
      const qaId = decodeURIComponent(qaEvidenceMatch[1]);
      const frameId = decodeURIComponent(qaEvidenceMatch[2]);
      const qaStore = await loadQaReports(workspace, project.id);
      const report = qaStore.reports.find(r => r.qaId === qaId);
      if (!report) return send(res, 404, { error: 'QA report not found.' });
      const frame = (report.sampledFrames ?? []).find(f => f.frameId === frameId);
      if (!frame || !frame.evidencePath) return send(res, 404, { error: 'Evidence frame not found.' });
      const safePath = resolveSafeWorkspacePath(path.join(workspace, project.id), frame.evidencePath);
      if (!safePath) return send(res, 404, { error: 'Evidence frame path is unavailable.' });
      try {
        await streamLocalFileWithRange(req, res, safePath, 'image/jpeg');
      } catch (streamErr) {
        if (streamErr?.code === 'ENOENT') return send(res, 404, { error: 'Evidence frame file missing on disk.' });
        throw streamErr;
      }
      return;
    }

    const qaFindingsMatch = url.pathname.match(/^\/api\/qa\/([^/]+)\/findings$/);
    if (req.method === 'GET' && qaFindingsMatch) {
      const qaId = decodeURIComponent(qaFindingsMatch[1]);
      const qaStore = await loadQaReports(workspace, project.id);
      const report = qaStore.reports.find(r => r.qaId === qaId);
      if (!report) return send(res, 404, { error: 'QA report not found.' });
      const severity = url.searchParams.get('severity');
      const status = url.searchParams.get('status');
      const category = url.searchParams.get('category');
      const filtered = (report.findings ?? []).filter(f => {
        if (severity && f.severity !== severity) return false;
        if (status && f.status !== status) return false;
        if (category && f.category !== category) return false;
        return true;
      });
      return send(res, 200, { qaId, findings: filtered });
    }

    const qaDetailMatch = url.pathname.match(/^\/api\/qa\/([^/]+)$/);
    if (req.method === 'GET' && qaDetailMatch) {
      const qaId = decodeURIComponent(qaDetailMatch[1]);
      const qaStore = await loadQaReports(workspace, project.id);
      const report = qaStore.reports.find(r => r.qaId === qaId);
      if (!report) return send(res, 404, { error: 'QA report not found.' });
      return send(res, 200, { report });
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence') {
      const rawIntel = await loadProjectIntelligence(workspace, project);
      const intelligence = rawIntel?.visualAnalysis
        ? { ...rawIntel, visualAnalysis: projectVisualAnalysisToTimeline(rawIntel.visualAnalysis, project) }
        : rawIntel;
      return send(res, 200, { intelligence });
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence/status') {
      const modelPath = resolveWhisperModelPath();
      const { activeJob, busyOtherProject } = getScopedIntelStatus(project.id);
      return send(res, 200, {
        activeJob,
        busyOtherProject,
        modelsDir: resolveDefaultModelsDir(),
        defaultModelFile: DEFAULT_WHISPER_MODEL_FILE,
        defaultModelPath: modelPath,
        modelAvailable: existsSync(modelPath)
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence/visual/status') {
      const { activeJob, busyOtherProject } = getScopedIntelStatus(project.id);
      return send(res, 200, {
        activeJob,
        busyOtherProject,
        defaults: DEFAULT_VISUAL_PARAMS
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/visual/run') {
      if (!isVisualAnalysisEnabled(project)) {
        return send(res, 403, {
          error: 'Visual analysis is disabled for this project.',
          code: 'FEATURE_DISABLED',
          featureId: VISUAL_ANALYSIS_FEATURE_ID,
          requestId: incomingReqId
        });
      }
      if (activeIntelJob && activeIntelJob.status === 'running') {
        if (activeIntelJob.projectId === project.id) {
          return send(res, 409, {
            error: `An intelligence job (${activeIntelJob.kind ?? 'audio'}) is already running for this project. Wait or cancel it first.`,
            activeJob: getPublicIntelState(),
            busyOtherProject: false
          });
        }
        return send(res, 409, {
          error: 'Another intelligence job is currently running. Wait or cancel it first.',
          activeJob: null,
          busyOtherProject: true
        });
      }
      const body = await readJson(req);
      const jobId = randomUUID();
      const targetProjectId = project.id;
      const working = structuredClone(project);
      const abortController = new AbortController();
      activeIntelAbort = abortController;
      const visualIntelOp = operationRegistry.start({
        type: 'intelligence',
        projectId: targetProjectId,
        label: 'visual'
      });

      activeIntelJob = {
        id: jobId,
        kind: 'visual',
        projectId: targetProjectId,
        status: 'running',
        phase: 'preparing',
        progressMode: 'indeterminate',
        percent: null,
        currentTimeSeconds: 0,
        totalDurationSeconds: null,
        sourceName: null,
        activeComponents: [VISUAL_ANALYSIS_FEATURE_ID],
        error: null,
        warningSummary: null,
        intelligenceStatus: null,
        startedAt: new Date().toISOString(),
        finishedAt: null
      };

      const snapshotJob = getPublicIntelState();
      void runVisualIntelligence({
        project: working,
        workspaceDir: workspace,
        includeSecondary: body.includeSecondary === true,
        extractKeyframes: body.extractKeyframes !== false,
        rawParams: body.params ?? body,
        signal: abortController.signal,
        onProgress: progress => {
          if (!activeIntelJob || activeIntelJob.id !== jobId) return;
          const nextMode =
            progress.progressMode === 'determinate' && typeof progress.percent === 'number' && Number.isFinite(progress.percent)
              ? 'determinate'
              : 'indeterminate';
          activeIntelJob = {
            ...activeIntelJob,
            phase: progress.phase,
            progressMode: nextMode,
            percent: nextMode === 'determinate' ? progress.percent : null,
            currentTimeSeconds: progress.currentTimeSeconds,
            totalDurationSeconds: progress.totalDurationSeconds,
            sourceName: progress.sourceName !== undefined ? progress.sourceName : activeIntelJob.sourceName
          };
        }
      })
        .then(doc => {
          if (!activeIntelJob || activeIntelJob.id !== jobId) return;
          const vStatus = doc.visualAnalysis?.status ?? 'complete';
          const failed = vStatus === 'failed';
          const warningSummary = buildVisualWarningSummary(doc.visualAnalysis);
          activeIntelJob = {
            ...activeIntelJob,
            status: failed ? 'failed' : 'completed',
            phase: failed ? 'failed' : 'complete',
            progressMode: failed
              ? activeIntelJob.percent !== null
                ? 'determinate'
                : 'indeterminate'
              : 'determinate',
            percent: failed ? activeIntelJob.percent : 100,
            intelligenceStatus: vStatus,
            error: failed ? (doc.visualAnalysis?.error ?? 'Visual intelligence failed.') : null,
            warningSummary,
            finishedAt: new Date().toISOString()
          };
        })
        .catch(err => {
          if (!activeIntelJob || activeIntelJob.id !== jobId) return;
          const cancelled = err?.code === 'ABORTED';
          activeIntelJob = {
            ...activeIntelJob,
            status: cancelled ? 'cancelled' : 'failed',
            phase: cancelled ? 'cancelled' : 'failed',
            progressMode: cancelled
              ? 'indeterminate'
              : activeIntelJob.percent !== null
                ? 'determinate'
                : 'indeterminate',
            percent: cancelled ? null : activeIntelJob.percent,
            error: err?.message ?? 'Visual intelligence failed.',
            warningSummary: null,
            finishedAt: new Date().toISOString()
          };
        })
        .finally(() => {
          operationRegistry.finish(visualIntelOp.id);
          if (activeIntelAbort === abortController) {
            activeIntelAbort = null;
          }
        });

      return send(res, 202, { job: snapshotJob });
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/audio/run') {
      if (activeIntelJob && activeIntelJob.status === 'running' && activeIntelJob.projectId === project.id) {
        return send(res, 409, {
          error: 'An intelligence job is already running for this project. Wait or cancel it first.',
          activeJob: getPublicIntelState(),
          busyOtherProject: false
        });
      }
      if (activeIntelJob && activeIntelJob.status === 'running') {
        return send(res, 409, {
          error: 'Another intelligence job is currently running. Wait or cancel it first.',
          activeJob: null,
          busyOtherProject: true
        });
      }

      const body = await readJson(req);
      const silenceEnabled = isSilenceDetectionEnabled(project);
      const whisperEnabled = isWhisperTranscriptionEnabled(project);
      const explicitSkipTranscription = body.skipTranscription === true;
      const explicitSkipSilence = body.skipSilence === true;
      const skipTranscription = explicitSkipTranscription || !whisperEnabled;
      const skipSilence = explicitSkipSilence || !silenceEnabled;

      if (!silenceEnabled && !whisperEnabled) {
        return send(res, 403, {
          error: 'Both silence detection and Whisper transcription are disabled for this project.',
          code: 'FEATURE_DISABLED',
          featureId: null,
          featureIds: [SILENCE_DETECTION_FEATURE_ID, WHISPER_TRANSCRIPTION_FEATURE_ID],
          requestId: incomingReqId
        });
      }
      if (!silenceEnabled && explicitSkipTranscription) {
        return send(res, 403, {
          error: 'Silence detection is disabled for this project.',
          code: 'FEATURE_DISABLED',
          featureId: SILENCE_DETECTION_FEATURE_ID,
          requestId: incomingReqId
        });
      }
      if (!whisperEnabled && explicitSkipSilence) {
        return send(res, 403, {
          error: 'Whisper transcription is disabled for this project.',
          code: 'FEATURE_DISABLED',
          featureId: WHISPER_TRANSCRIPTION_FEATURE_ID,
          requestId: incomingReqId
        });
      }

      const jobId = randomUUID();
      const targetProjectId = project.id;
      const working = structuredClone(project);
      const abortController = new AbortController();
      activeIntelAbort = abortController;
      const audioIntelOp = operationRegistry.start({
        type: 'intelligence',
        projectId: targetProjectId,
        label: 'audio'
      });

      const activeComponents = [];
      if (!skipSilence) activeComponents.push(SILENCE_DETECTION_FEATURE_ID);
      if (!skipTranscription) activeComponents.push(WHISPER_TRANSCRIPTION_FEATURE_ID);

      activeIntelJob = {
        id: jobId,
        kind: 'audio',
        projectId: targetProjectId,
        status: 'running',
        phase: 'preparing',
        progressMode: 'indeterminate',
        percent: null,
        currentTimeSeconds: 0,
        totalDurationSeconds: null,
        sourceName: null,
        activeComponents,
        error: null,
        warningSummary: null,
        intelligenceStatus: null,
        startedAt: new Date().toISOString(),
        finishedAt: null
      };

      const snapshotJob = getPublicIntelState();
      void runAudioIntelligence({
        project: working,
        workspaceDir: workspace,
        modelPath: body.modelPath ?? null,
        language: typeof body.language === 'string' && body.language.trim() ? body.language.trim() : 'en',
        useGpu: body.useGpu === true,
        queueSeconds: body.queueSeconds,
        maxLen: body.maxLen != null ? Number(body.maxLen) : 0,
        silenceNoiseDb: body.silenceNoiseDb != null ? Number(body.silenceNoiseDb) : -35,
        silenceMinDuration: body.silenceMinDuration != null ? Number(body.silenceMinDuration) : 0.35,
        skipTranscription,
        skipSilence,
        signal: abortController.signal,
        onProgress: progress => {
          if (!activeIntelJob || activeIntelJob.id !== jobId) return;
          const nextMode =
            progress.progressMode === 'determinate' && typeof progress.percent === 'number' && Number.isFinite(progress.percent)
              ? 'determinate'
              : 'indeterminate';
          activeIntelJob = {
            ...activeIntelJob,
            phase: progress.phase,
            progressMode: nextMode,
            percent: nextMode === 'determinate' ? progress.percent : null,
            currentTimeSeconds: progress.currentTimeSeconds,
            totalDurationSeconds: progress.totalDurationSeconds,
            sourceName: progress.sourceName !== undefined ? progress.sourceName : activeIntelJob.sourceName
          };
        }
      })
        .then(doc => {
          if (!activeIntelJob || activeIntelJob.id !== jobId) return;
          const activeComps = activeIntelJob.activeComponents ?? [];
          const allActiveFailed =
            activeComps.length > 0 &&
            activeComps.every(comp =>
              comp === SILENCE_DETECTION_FEATURE_ID
                ? doc.silence?.status === 'failed'
                : comp === WHISPER_TRANSCRIPTION_FEATURE_ID
                  ? doc.transcription?.status === 'failed'
                  : false
            );
          const failed = doc.status === 'failed' || allActiveFailed;
          const warningSummary = failed ? null : buildAudioWarningSummary(doc);
          const sourceName = doc.audioSource?.mediaName ?? activeIntelJob.sourceName;
          activeIntelJob = {
            ...activeIntelJob,
            status: failed ? 'failed' : 'completed',
            phase: failed ? 'failed' : 'complete',
            progressMode: failed
              ? activeIntelJob.percent !== null
                ? 'determinate'
                : 'indeterminate'
              : 'determinate',
            percent: failed ? activeIntelJob.percent : 100,
            sourceName,
            intelligenceStatus: doc.status,
            error: failed
              ? [doc.transcription?.error, doc.silence?.error].filter(Boolean).join(' | ') || 'Audio intelligence failed.'
              : null,
            warningSummary,
            finishedAt: new Date().toISOString()
          };
        })
        .catch(err => {
          if (!activeIntelJob || activeIntelJob.id !== jobId) return;
          const cancelled = err?.code === 'ABORTED';
          activeIntelJob = {
            ...activeIntelJob,
            status: cancelled ? 'cancelled' : 'failed',
            phase: cancelled ? 'cancelled' : 'failed',
            progressMode: cancelled
              ? 'indeterminate'
              : activeIntelJob.percent !== null
                ? 'determinate'
                : 'indeterminate',
            percent: cancelled ? null : activeIntelJob.percent,
            error: err?.message ?? 'Audio intelligence failed.',
            warningSummary: null,
            finishedAt: new Date().toISOString()
          };
        })
        .finally(() => {
          operationRegistry.finish(audioIntelOp.id);
          if (activeIntelAbort === abortController) {
            activeIntelAbort = null;
          }
        });

      return send(res, 202, { job: snapshotJob });
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/cancel') {
      if (!activeIntelJob || activeIntelJob.status !== 'running' || !activeIntelAbort) {
        return send(res, 409, { error: 'No intelligence job is currently running.' });
      }
      activeIntelAbort.abort();
      activeIntelJob = {
        ...activeIntelJob,
        phase: 'cancelling',
        progressMode: 'indeterminate',
        percent: null
      };
      return send(res, 200, { activeJob: getPublicIntelState() });
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence/understand/status') {
      return send(res, 200, {
        enabled: isContentUnderstandingEnabled(),
        flagEnv: CONTENT_UNDERSTANDING_FLAG_ENV,
        schemaVersion: UNDERSTAND_SCHEMA_VERSION,
        semanticSchemaVersion: SEMANTIC_SCHEMA_VERSION,
        semanticPersistence: `workspace/<projectId>/${SEMANTIC_SIDECAR_FILENAME}`,
        defaultProvider: 'mock',
        providers: listContentProviders()
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence/semantic') {
      const intelligence = await loadProjectIntelligence(workspace, project);
      const currentFingerprint = computeSemanticInputFingerprint({ project, intelligence });
      const semantic = await loadProjectSemanticAnalysis(workspace, project.id, { currentFingerprint });
      return send(res, 200, {
        schemaVersion: SEMANTIC_SCHEMA_VERSION,
        state: semantic.state,
        currentStatus: semantic.currentStatus ?? null,
        lastValidStatus: semantic.lastValidStatus ?? null,
        stale: semantic.stale,
        staleReason: semantic.staleReason,
        changedComponents: semantic.changedComponents ?? [],
        current: semantic.current,
        lastValid: semantic.lastValid,
        errors: semantic.errors
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence/semantic/status') {
      const intelligence = await loadProjectIntelligence(workspace, project);
      const currentFingerprint = computeSemanticInputFingerprint({ project, intelligence });
      const semantic = await loadProjectSemanticAnalysis(workspace, project.id, { currentFingerprint });
      return send(res, 200, {
        schemaVersion: SEMANTIC_SCHEMA_VERSION,
        configuredProviderId: resolveConfiguredProviderId(),
        providers: listSemanticProviders(),
        activeJob: getActiveSemanticJob(project.id),
        semanticState: {
          state: semantic.state,
          currentStatus: semantic.currentStatus ?? null,
          lastValidStatus: semantic.lastValidStatus ?? null,
          stale: semantic.stale,
          staleReason: semantic.staleReason,
          changedComponents: semantic.changedComponents ?? []
        },
        guarantees: {
          noAutoApply: true,
          readOnlyOnEdl: true,
          requiresExplicitRun: true
        }
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/semantic/run') {
      let body = {};
      try {
        body = (await readJson(req)) ?? {};
      } catch {
        body = {};
      }
      const targetProject = project;
      const intelligence = await loadProjectIntelligence(workspace, targetProject);
      const providerId =
        typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : null;
      const timeoutMs =
        typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : null;
      const analysisConfig =
        body.analysisConfig && typeof body.analysisConfig === 'object' ? body.analysisConfig : null;
      const result = await operationRegistry.run(
        { type: 'intelligence', projectId: targetProject.id, label: 'semantic' },
        () => runSemanticAnalysis({
          project: targetProject,
          intelligence,
          workspaceDir: workspace,
          providerId,
          timeoutMs,
          analysisConfig,
          getLiveInputFingerprint: async () => {
            const latestProject = (await loadProjectById(targetProject.id)) ?? targetProject;
            const latestIntel = await loadProjectIntelligence(workspace, latestProject);
            return computeSemanticInputFingerprint({
              project: latestProject,
              intelligence: latestIntel,
              analysisConfig
            });
          }
        })
      );
      return send(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/semantic/cancel') {
      const cancelled = cancelActiveSemanticJob(project.id);
      return send(res, 200, { cancelled, projectId: project.id });
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/understand') {
      if (!isContentUnderstandingEnabled()) {
        return send(res, 403, {
          error: `Content understanding is disabled. Set ${CONTENT_UNDERSTANDING_FLAG_ENV}=1 to enable it.`,
          enabled: false
        });
      }
      const body = await readJson(req);
      const intelligence = await loadProjectIntelligence(workspace, project);
      const result = await understandProjectContent({
        project,
        intelligence,
        providerId: typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : 'mock',
        options: body.options && typeof body.options === 'object' ? body.options : {}
      });
      return send(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence/recommend/status') {
      const saved = await loadProjectRecommendations(workspace, project.id);
      return send(res, 200, {
        enabled: isRecommendationsEnabled(),
        flagEnv: RECOMMENDATIONS_FLAG_ENV,
        schemaVersion: RECOMMENDATIONS_SCHEMA_VERSION,
        engineSchemaVersion: RECOMMENDATION_ENGINE_SCHEMA_VERSION,
        defaultRecommender: 'mock',
        recommenders: listRecommenders(),
        engineProviders: listRecommendationProviders(),
        persistence: 'workspace/<projectId>/recommendations.json',
        savedCount: saved?.recommendations?.length ?? 0,
        guarantees: {
          noAutoApply: true,
          readOnly: true,
          requiresUserApproval: true
        }
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/intelligence/recommendations') {
      if (!isRecommendationsEnabled()) {
        return send(res, 403, {
          error: `Recommendations are disabled. Set ${RECOMMENDATIONS_FLAG_ENV}=1 to enable them.`,
          enabled: false
        });
      }
      const saved = await loadProjectRecommendations(workspace, project.id);
      return send(res, 200, {
        projectId: project.id,
        recommendations: saved?.recommendations ?? [],
        stats: saved?.stats ?? { total: 0, generatedThisRun: 0, addedThisRun: 0, duplicatesSkipped: 0, requiresReviewCount: 0, conflictCount: 0 },
        noRecommendationReasons: saved?.noRecommendationReasons ?? [],
        upstreamStatus: saved?.upstreamStatus ?? null,
        qualityModel: saved?.qualityModel ?? null,
        updatedAt: saved?.updatedAt ?? null,
        provider: saved?.provider ?? null,
        guarantees: saved?.guarantees ?? { noAutoApply: true, readOnlyOnEdl: true, requiresExplicitApproval: true }
      });
    }

    const recDetailMatch = url.pathname.match(/^\/api\/intelligence\/recommendations\/([^/]+)$/);
    if (req.method === 'GET' && recDetailMatch) {
      if (!isRecommendationsEnabled()) {
        return send(res, 403, {
          error: `Recommendations are disabled. Set ${RECOMMENDATIONS_FLAG_ENV}=1 to enable them.`,
          enabled: false
        });
      }
      const recId = decodeURIComponent(recDetailMatch[1]);
      const saved = await loadProjectRecommendations(workspace, project.id);
      const item = (saved?.recommendations ?? []).find(r => r.id === recId);
      if (!item) return send(res, 404, { error: 'Recommendation not found.' });
      return send(res, 200, { recommendation: item });
    }

    if (req.method === 'PATCH' && recDetailMatch) {
      if (!isRecommendationsEnabled()) {
        return send(res, 403, {
          error: `Recommendations are disabled. Set ${RECOMMENDATIONS_FLAG_ENV}=1 to enable them.`,
          enabled: false
        });
      }
      const recId = decodeURIComponent(recDetailMatch[1]);
      const body = await readJson(req);
      const { recommendation, document } = await updateRecommendationStatus(workspace, project.id, recId, {
        status: body?.status,
        note: body?.note
      });
      return send(res, 200, {
        projectId: project.id,
        recommendation,
        updatedAt: document.updatedAt
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/recommendations/propose') {
      if (!isRecommendationsEnabled()) {
        return send(res, 403, {
          error: `Recommendations are disabled. Set ${RECOMMENDATIONS_FLAG_ENV}=1 to enable them.`,
          enabled: false
        });
      }
      if (!project.edl) {
        return send(res, 404, { error: 'No base EDL exists for this project yet.' });
      }
      const body = await readJson(req);
      const saved = await loadProjectRecommendations(workspace, project.id);
      const rawIntel = await loadProjectIntelligence(workspace, project);
      const intel = rawIntel?.visualAnalysis
        ? { ...rawIntel, visualAnalysis: projectVisualAnalysisToTimeline(rawIntel.visualAnalysis, project) }
        : rawIntel;
      const sourceRecs = Array.isArray(body.recommendations) ? body.recommendations : (saved?.recommendations ?? []);
      const semFp = computeSemanticInputFingerprint({ project, intelligence: intel });
      const semanticAnalysis = await loadProjectSemanticAnalysis(workspace, project.id, { currentFingerprint: semFp });
      const proposal = convertRecommendationsToProposedEdl({
        project,
        baseEdl: project.edl,
        recommendations: sourceRecs,
        approvedRecommendationIds: body.approvedRecommendationIds ?? [],
        intelligence: intel,
        semanticAnalysis,
        upstreamStatus: saved?.upstreamStatus ?? null
      });
      if (body.persist !== false) {
        const list = await loadProjectProposals(workspace, project.id);
        const existing = list.find(p => p.proposalKey && p.proposalKey === proposal.proposalKey && p.status !== 'applied');
        if (existing) {
          return send(res, 200, { proposal: existing, deduplicated: true });
        }
        await saveProjectProposals(workspace, project.id, [proposal, ...list].slice(0, 20));
      }
      return send(res, 200, { proposal, deduplicated: false });
    }

    if (req.method === 'POST' && url.pathname === '/api/intelligence/recommend') {
      if (!isRecommendationsEnabled()) {
        return send(res, 403, {
          error: `Recommendations are disabled. Set ${RECOMMENDATIONS_FLAG_ENV}=1 to enable them.`,
          enabled: false
        });
      }
      const body = await readJson(req);
      const rawIntelligence = await loadProjectIntelligence(workspace, project);
      const intelligence = rawIntelligence?.visualAnalysis
        ? { ...rawIntelligence, visualAnalysis: projectVisualAnalysisToTimeline(rawIntelligence.visualAnalysis, project) }
        : rawIntelligence;
      const useEngine =
        body.useEngine === true ||
        body.mode === 'engine' ||
        body.providerId === 'deterministic';

      if (useEngine) {
        const result = await runRecommendationEngine({
          project,
          understanding: body.understanding && typeof body.understanding === 'object' ? body.understanding : null,
          intelligence,
          workspaceDir: workspace,
          providerId: typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : 'deterministic',
          persist: body.persist !== false
        });
        return send(res, 200, result);
      }

      let understanding = body.understanding && typeof body.understanding === 'object' ? body.understanding : null;
      if (!understanding && body.useMockUnderstanding === true) {
        understanding = await understandProjectContent({
          project,
          intelligence,
          providerId: 'mock',
          options: body.understandingOptions && typeof body.understandingOptions === 'object' ? body.understandingOptions : {}
        });
      }
      const result = await generateRecommendations({
        project,
        understanding,
        intelligence,
        recommenderId: typeof body.recommenderId === 'string' && body.recommenderId.trim() ? body.recommenderId.trim() : 'mock'
      });
      return send(res, 200, result);
    }

    const deliverableVideoMatch = url.pathname.match(/^\/api\/deliverables\/([^/]+)\/(video|media)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && deliverableVideoMatch) {
      const deliverableId = decodeURIComponent(deliverableVideoMatch[1]);
      const deliverable = (project.deliverables ?? []).find(d => d.id === deliverableId);
      if (!deliverable) return send(res, 404, { error: 'Deliverable not found.' });
      const safePath = resolveSafeWorkspacePath(workspace, deliverable.outputPath);
      if (!safePath) return send(res, 404, { error: 'Deliverable path is unavailable.' });
      const ext = path.extname(safePath).toLowerCase();
      const mimeType =
        deliverable.mimeType ||
        (ext === '.wav' ? 'audio/wav' : ext === '.m4a' ? 'audio/mp4' : 'video/mp4');
      try {
        await streamLocalFileWithRange(req, res, safePath, mimeType);
      } catch (streamErr) {
        if (streamErr?.code === 'ENOENT') return send(res, 404, { error: 'Deliverable file is missing on disk.' });
        throw streamErr;
      }
      return;
    }

    const deliverableLogMatch = url.pathname.match(/^\/api\/deliverables\/([^/]+)\/log$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && deliverableLogMatch) {
      const deliverableId = decodeURIComponent(deliverableLogMatch[1]);
      const deliverable = (project.deliverables ?? []).find(d => d.id === deliverableId);
      if (!deliverable) return send(res, 404, { error: 'Deliverable not found.' });
      const safePath = resolveSafeWorkspacePath(workspace, deliverable.logPath);
      if (!safePath) return send(res, 404, { error: 'Deliverable log path is unavailable.' });
      try {
        await streamLocalFileWithRange(req, res, safePath, 'text/plain; charset=utf-8');
      } catch (streamErr) {
        if (streamErr?.code === 'ENOENT') return send(res, 404, { error: 'Deliverable log file is missing on disk.' });
        throw streamErr;
      }
      return;
    }

    return send(res, 404, { error: 'Not found', code: 'NOT_FOUND', requestId: incomingReqId });
  } catch (error) {
    const isKnownDomainError =
      error instanceof UploadError || error instanceof RenderError || error instanceof ExecutionError || error instanceof QaError || error instanceof AuditError || error instanceof CaptionError || error instanceof GraphicError || error instanceof AudioIntelError || error instanceof VisualIntelError || error instanceof ContentIntelError || error instanceof SemanticProviderError || error instanceof RecommendationError || error instanceof RecommendationEngineError || error instanceof ProposedEdlError;
    const hasExplicitStatus = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600;
    const status = isKnownDomainError ? error.statusCode : hasExplicitStatus ? error.statusCode : 500;
    if (status === 499) {
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    const code = error?.code || (status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR');
    const safeMsg =
      status >= 500 && !isKnownDomainError
        ? 'Internal server error.'
        : redactSensitiveText(error?.message ?? 'Request failed', 500);
    if (status >= 500) {
      console.error(JSON.stringify({
        level: 'error',
        requestId: incomingReqId,
        projectId: project?.id ?? null,
        method: req.method,
        path: req.url?.split('?')[0] ?? '/',
        code,
        message: redactSensitiveText(error?.message ?? 'Internal error', 400)
      }));
    }
    return send(res, status, { error: safeMsg, code, requestId: incomingReqId });
  }
});

// Disable default 5-minute request timeout so 10 GB+ streaming uploads never abort mid-transfer.
server.requestTimeout = 0;
server.timeout = 0;
server.headersTimeout = 60_000;

async function gracefulShutdown(signalName) {
  if (shutdownPromise) return shutdownPromise;
  isShuttingDown = true;
  shutdownPromise = (async () => {
    console.log(JSON.stringify({ level: 'info', event: 'server.shutdown_started', signal: signalName, projectId: project?.id ?? null }));
    if (activeRenderAbort && !activeRenderAbort.signal.aborted) {
      activeRenderAbort.abort();
    }
    if (activeIntelAbort && !activeIntelAbort.signal.aborted) {
      activeIntelAbort.abort();
    }

    const closePromise = new Promise(resolve => server.close(() => resolve()));
    const grace = new Promise(resolve => {
      const t = setTimeout(resolve, LIMITS.shutdownGraceMs);
      if (typeof t.unref === 'function') t.unref();
    });
    await Promise.race([closePromise, grace]);
    console.log(JSON.stringify({ level: 'info', event: 'server.shutdown_complete', signal: signalName }));
    process.exit(0);
  })();
  return shutdownPromise;
}

process.once('SIGINT', () => { void gracefulShutdown('SIGINT'); });
process.once('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });

server.listen(port, '127.0.0.1', () => {
  console.log(`FramePilot local API listening on http://127.0.0.1:${port} (max upload: ${Math.round(maxUploadBytes / (1024 ** 3))} GB)`);
});

function normalizeProject(raw) {
  const now = new Date().toISOString();
  const normalized = {
    id: raw.id || 'project-default',
    name: raw.name || 'Untitled video project',
    description: typeof raw.description === 'string' ? raw.description : '',
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
    ...(typeof raw.archivedAt === 'string' && raw.archivedAt.trim() ? { archivedAt: raw.archivedAt.trim() } : raw.archivedAt === null ? { archivedAt: null } : {}),
    ...(typeof raw.archivedReason === 'string' && raw.archivedReason.trim() ? { archivedReason: raw.archivedReason.trim() } : {}),
    media: Array.isArray(raw.media) ? raw.media : [],
    deliverables: Array.isArray(raw.deliverables) ? raw.deliverables : [],
    ...(raw.features && typeof raw.features === 'object' && !Array.isArray(raw.features) ? { features: raw.features } : {}),
    sync: raw.sync && typeof raw.sync === 'object' ? raw.sync : createEmptySyncState(null),
    edl: raw.edl && typeof raw.edl === 'object' ? raw.edl : null,
    agentState: {
      instruction: raw.agentState?.instruction ?? '',
      answers: raw.agentState?.answers ?? {},
      approvals: raw.agentState?.approvals ?? {},
      planHistory: Array.isArray(raw.agentState?.planHistory) ? raw.agentState.planHistory : [],
      lastPlan: raw.agentState?.lastPlan ?? null
    }
  };
  migrateProjectClassification(normalized);
  refreshSyncStaleness(normalized);
  if (normalized.edl) invalidateEdlIfChanged(normalized, 'Project inputs changed.');
  return normalized;
}

function refreshSyncStaleness(p) {
  if (!p.sync) {
    p.sync = createEmptySyncState(selectSyncReference(p));
    return;
  }
  const { stale, reason } = evaluateSyncStaleness(p);
  p.sync.stale = stale;
  p.sync.staleReason = reason;
}

function formatEffectiveRef(ref) {
  if (!ref) return null;
  return {
    streamId: ref.stream.id,
    mediaId: ref.media.id,
    mediaName: ref.media.name,
    streamIndex: ref.stream.streamIndex,
    type: ref.stream.type,
    category: ref.stream.category ?? null,
    priority: ref.stream.priority ?? null,
    sourceLabel: ref.stream.sourceLabel ?? null,
    mode: ref.mode
  };
}

function summarizeProject(p, activeId) {
  const streams = (p.media ?? []).flatMap(m => m.streams ?? []);
  const enabled = streams.filter(s => s.enabled !== false);
  const prod = summarizeProductionSources(p);
  return {
    id: p.id,
    name: p.name,
    description: p.description ?? '',
    createdAt: p.createdAt,
    updatedAt: p.updatedAt ?? p.createdAt,
    active: p.id === activeId,
    archived: Boolean(p.archivedAt),
    archivedAt: typeof p.archivedAt === 'string' ? p.archivedAt : null,
    mediaCount: (p.media ?? []).length,
    streamCount: streams.length,
    enabledStreamCount: enabled.length,
    videoStreamCount: streams.filter(s => s.type === 'video').length,
    audioStreamCount: streams.filter(s => s.type === 'audio').length,
    audioCategoryCount: prod.categories.audio.enabled,
    screenCategoryCount: prod.categories.screen.enabled,
    presenterCategoryCount: prod.categories.presenter.enabled,
    unclassifiedStreamCount: prod.unclassifiedEnabled,
    hasSyncRef: Boolean(prod.syncReference),
    classificationReady: prod.classificationReady,
    deliverableCount: (p.deliverables ?? []).length,
    hasPlan: Boolean(p.agentState?.lastPlan)
  };
}

async function listProjects(activeId) {
  const map = new Map();
  map.set(project.id, summarizeProject(project, activeId));
  try {
    const entries = await fs.readdir(projectsDir);
    for (const entry of entries) {
      if (!entry.endsWith('.json') || entry.includes('.edl-')) continue;
      try {
        const parsed = normalizeProject(JSON.parse(await fs.readFile(path.join(projectsDir, entry), 'utf8')));
        if (!map.has(parsed.id)) map.set(parsed.id, summarizeProject(parsed, activeId));
      } catch {
        // Ignore unreadable snapshot files
      }
    }
  } catch {
    // Directory may be empty
  }
  return Array.from(map.values()).sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));
}

async function loadActiveProject() {
  try {
    return normalizeProject(JSON.parse(await fs.readFile(projectFile, 'utf8')));
  } catch {
    const now = new Date().toISOString();
    return normalizeProject({
      id: 'project-default',
      name: 'Untitled video project',
      description: '',
      createdAt: now,
      updatedAt: now,
      media: [],
      deliverables: []
    });
  }
}

function sanitizeProjectId(id) {
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error('Invalid project identifier.');
  return id;
}

async function loadProjectById(id) {
  if (id === project.id) return project;
  const target = path.join(projectsDir, `${id}.json`);
  try {
    return JSON.parse(await fs.readFile(target, 'utf8'));
  } catch {
    return null;
  }
}

async function saveProjectSnapshot(p) {
  const snapshotPath = path.join(projectsDir, `${p.id}.json`);
  await atomicWriteJson(snapshotPath, p);
}

async function persistActivePointer(snapshot = project) {
  await atomicWriteJson(projectFile, snapshot);
}

async function persistProject() {
  await Promise.all([persistActivePointer(), saveProjectSnapshot(project)]);
}

async function cleanupStaleTempFiles(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.tmp') && entry.name.startsWith('project.json')) {
        await fs.rm(path.join(dir, entry.name), { force: true }).catch(() => {});
        continue;
      }
      if (entry.name === 'projects' && entry.isDirectory()) {
        const pEntries = await fs.readdir(path.join(dir, 'projects'), { withFileTypes: true }).catch(() => []);
        for (const pe of pEntries) {
          if (pe.isFile() && pe.name.endsWith('.tmp')) {
            await fs.rm(path.join(dir, 'projects', pe.name), { force: true }).catch(() => {});
          }
        }
        continue;
      }
      if (entry.isDirectory()) {
        const subDir = path.join(dir, entry.name);
        const subEntries = await fs.readdir(subDir, { withFileTypes: true });
        for (const sub of subEntries) {
          if (
            sub.isFile() &&
            (sub.name.endsWith('.part') ||
              sub.name.endsWith('.whisper.json') ||
              sub.name.endsWith('.tmp'))
          ) {
            await fs.rm(path.join(subDir, sub.name), { force: true }).catch(() => {});
          } else if (sub.isDirectory() && sub.name === 'intelligence-frames') {
            const kfDir = path.join(subDir, 'intelligence-frames');
            const kfEntries = await fs.readdir(kfDir, { withFileTypes: true }).catch(() => []);
            for (const item of kfEntries) {
              if (item.isDirectory() && item.name.startsWith('.tmp-')) {
                await fs.rm(path.join(kfDir, item.name), { recursive: true, force: true }).catch(() => {});
              }
            }
          } else if (sub.isDirectory() && sub.name === 'deliverables') {
            const delivDir = path.join(subDir, 'deliverables');
            const delivEntries = await fs.readdir(delivDir, { withFileTypes: true }).catch(() => []);
            for (const item of delivEntries) {
              if (item.isFile() && (item.name.endsWith('.part') || item.name.endsWith('.pip-mask.png') || item.name.endsWith('.captions.ass'))) {
                await fs.rm(path.join(delivDir, item.name), { force: true }).catch(() => {});
              } else if (item.isDirectory() && item.name.endsWith('.gfx')) {
                await fs.rm(path.join(delivDir, item.name), { recursive: true, force: true }).catch(() => {});
              }
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal startup sweep
  }
}

async function readJson(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > LIMITS.maxJsonBodyBytes) {
      const err = new Error(`Request body exceeds ${Math.round(LIMITS.maxJsonBodyBytes / 1024)} KB limit.`);
      err.statusCode = 413;
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  if (totalBytes === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('Malformed JSON request body.');
    err.statusCode = 400;
    err.code = 'INVALID_JSON';
    throw err;
  }
}

async function commandExists(command) {
  try {
    const res = await runManagedProcess(command, ['-version'], {
      timeoutMs: LIMITS.toolCheckTimeoutMs,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 64 * 1024
    });
    return res.code === 0;
  } catch {
    return false;
  }
}
