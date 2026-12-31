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
  evaluateSyncStaleness,
  runProjectSynchronization,
  selectSyncReference
} from './sync.mjs';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  UploadError,
  getAvailableDiskBytes,
  parseExpectedSize,
  sanitizeUploadFilename,
  streamUploadToDisk
} from './upload.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.join(root, 'workspace');
const projectsDir = path.join(workspace, 'projects');
const projectFile = path.join(workspace, 'project.json');
const port = Number(process.env.PORT ?? 4317);
const maxUploadBytes = (() => {
  const configured = Number(process.env.MAX_UPLOAD_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_UPLOAD_BYTES;
})();

await fs.mkdir(projectsDir, { recursive: true });
await cleanupStaleTempFiles(workspace);
let project = await loadActiveProject();
await saveProjectSnapshot(project);

const send = (res, status, data) => {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': 'http://127.0.0.1:5173'
  });
  res.end(JSON.stringify(data));
};

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': 'http://127.0.0.1:5173',
      'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
      'access-control-allow-headers': 'content-type,x-file-name,x-file-size'
    });
    return res.end();
  }
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

    if (req.method === 'GET' && url.pathname === '/api/health') {
      const [ffprobe, ffmpeg, freeDiskBytes] = await Promise.all([
        commandExists('ffprobe'),
        commandExists('ffmpeg'),
        getAvailableDiskBytes(workspace)
      ]);
      return send(res, 200, {
        status: 'ok',
        ffprobe,
        ffmpeg,
        version: '0.2.0',
        maxUploadBytes,
        freeDiskBytes
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/projects') {
      const list = await listProjects(project.id);
      return send(res, 200, { projects: list, activeProjectId: project.id });
    }

    if (req.method === 'GET' && url.pathname === '/api/project') {
      return send(res, 200, normalizeProject(project));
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
      }
      project.updatedAt = new Date().toISOString();
      await persistProject();
      return send(res, 200, normalizeProject(project));
    }

    const openProjectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/open$/);
    if (req.method === 'POST' && openProjectMatch) {
      const targetId = sanitizeProjectId(decodeURIComponent(openProjectMatch[1]));
      const loaded = await loadProjectById(targetId);
      if (!loaded) return send(res, 404, { error: 'Project not found.' });
      await saveProjectSnapshot(project);
      project = normalizeProject(loaded);
      await persistActivePointer();
      return send(res, 200, project);
    }

    if (req.method === 'POST' && url.pathname === '/api/media/upload') {
      const name = sanitizeUploadFilename(req.headers['x-file-name']);
      const expectedSize =
        parseExpectedSize(req.headers['x-file-size']) ??
        parseExpectedSize(req.headers['content-length']);

      const id = randomUUID();
      const targetProjectId = project.id;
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

        // Only probe and register once the upload has completely finished on disk.
        const file = { id, name, path: storedPath, sizeBytes, importedAt: new Date().toISOString() };
        const media = normalizeProbe(file, await runFfprobe(storedPath));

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
        req.removeListener('aborted', handleDisconnect);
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
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      await persistProject();
      return send(res, 200, { ...updatedStream, changedStreams });
    }

    if (req.method === 'GET' && url.pathname === '/api/sync') {
      refreshSyncStaleness(project);
      return send(res, 200, {
        sync: project.sync,
        effectiveReference: formatEffectiveRef(selectSyncReference(project))
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/sync/run') {
      const body = await readJson(req);
      const targetProjectId = project.id;
      const preserveManual = body.preserveManual !== false;
      const working = structuredClone(project);
      const syncResult = await runProjectSynchronization(working, { preserveManual });
      if (project.id === targetProjectId) {
        project.sync = syncResult;
        project.updatedAt = new Date().toISOString();
        if (project.agentState?.lastPlan) {
          project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
        }
        await persistProject();
      } else {
        working.sync = syncResult;
        working.updatedAt = new Date().toISOString();
        await saveProjectSnapshot(working);
      }
      return send(res, 200, {
        sync: syncResult,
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
      if (project.agentState?.lastPlan) {
        project.agentState.lastPlan = createInitialPlan(project, { instruction: project.agentState.instruction });
      }
      await persistProject();
      return send(res, 200, {
        sync: syncResult,
        effectiveReference: formatEffectiveRef(selectSyncReference(project))
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/plan') {
      const body = await readJson(req);
      const instruction = typeof body.instruction === 'string' ? body.instruction.trim().slice(0, 2000) : undefined;
      project.agentState = project.agentState ?? { instruction: '', answers: {}, approvals: {}, planHistory: [], lastPlan: null };
      if (instruction !== undefined) {
        project.agentState.instruction = instruction;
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

    return send(res, 404, { error: 'Not found' });
  } catch (error) {
    const status = error instanceof UploadError ? error.statusCode : 400;
    if (status === 499) {
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    return send(res, status, { error: error.message ?? 'Request failed' });
  }
});

// Disable default 5-minute request timeout so 10 GB+ streaming uploads never abort mid-transfer.
server.requestTimeout = 0;
server.timeout = 0;
server.headersTimeout = 60_000;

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
    media: Array.isArray(raw.media) ? raw.media : [],
    deliverables: Array.isArray(raw.deliverables) ? raw.deliverables : [],
    sync: raw.sync && typeof raw.sync === 'object' ? raw.sync : createEmptySyncState(null),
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
      if (!entry.endsWith('.json')) continue;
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
  const temp = `${snapshotPath}.tmp`;
  await fs.writeFile(temp, JSON.stringify(p, null, 2), 'utf8');
  await fs.rename(temp, snapshotPath);
}

async function persistActivePointer() {
  const temp = `${projectFile}.tmp`;
  await fs.writeFile(temp, JSON.stringify(project, null, 2), 'utf8');
  await fs.rename(temp, projectFile);
}

async function persistProject() {
  await Promise.all([persistActivePointer(), saveProjectSnapshot(project)]);
}

async function cleanupStaleTempFiles(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'projects') continue;
      if (entry.isDirectory()) {
        const subDir = path.join(dir, entry.name);
        const subEntries = await fs.readdir(subDir, { withFileTypes: true });
        for (const sub of subEntries) {
          if (sub.isFile() && sub.name.endsWith('.part')) {
            await fs.rm(path.join(subDir, sub.name), { force: true }).catch(() => {});
          }
        }
      }
    }
  } catch {
    // Non-fatal startup sweep
  }
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error('Request body is too large.');
  }
  return raw ? JSON.parse(raw) : {};
}

function commandExists(command) {
  return new Promise(resolve => {
    const child = spawn(command, ['-version'], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
}
