import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runFfprobe, normalizeProbe } from './media.mjs';
import { createInitialPlan } from './agent.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.join(root, 'workspace');
const projectFile = path.join(workspace, 'project.json');
const port = Number(process.env.PORT ?? 4317);
await fs.mkdir(workspace, { recursive: true });
let project = await loadProject();
const send = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': 'http://127.0.0.1:5173' }); res.end(JSON.stringify(data)); };
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': 'http://127.0.0.1:5173', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS', 'access-control-allow-headers': 'content-type,x-file-name' }); return res.end(); }
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { status: 'ok', ffprobe: await commandExists('ffprobe') });
    if (req.method === 'GET' && url.pathname === '/api/project') return send(res, 200, project);
    if (req.method === 'POST' && url.pathname === '/api/project') {
      const body = await readJson(req);
      project = { id: randomUUID(), name: String(body.name || 'Untitled video project').slice(0, 120), createdAt: new Date().toISOString(), media: [] };
      await persistProject(); return send(res, 201, project);
    }
    if (req.method === 'POST' && url.pathname === '/api/media/upload') {
      const rawName = decodeURIComponent(req.headers['x-file-name'] ?? 'media.bin');
      const name = path.basename(rawName.replace(/[\\/]/g, '_')).replace(/[\0-\x1f]/g, '_').slice(0, 180) || 'media.bin';
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 2 * 1024 * 1024 * 1024) throw new Error('File exceeds the 2 GB first-cut upload limit.'); chunks.push(chunk); }
      if (!size) throw new Error('Uploaded file is empty.');
      const id = randomUUID(); const filePath = path.join(workspace, project.id); await fs.mkdir(filePath, { recursive: true });
      const storedPath = path.join(filePath, `${id}-${name}`); await fs.writeFile(storedPath, Buffer.concat(chunks), { flag: 'wx' });
      try {
        const file = { id, name, path: storedPath, sizeBytes: size, importedAt: new Date().toISOString() };
        const media = normalizeProbe(file, await runFfprobe(storedPath));
        project.media.push(media); await persistProject(); return send(res, 201, media);
      } catch (error) { await fs.rm(storedPath, { force: true }); throw error; }
    }
    const streamMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/streams\/([^/]+)$/);
    if (req.method === 'PATCH' && streamMatch) {
      const [, mediaId, streamId] = streamMatch.map(decodeURIComponent);
      const body = await readJson(req);
      const media = project.media.find(item => item.id === mediaId);
      const stream = media?.streams.find(item => item.id === streamId);
      if (!stream) return send(res, 404, { error: 'Media stream not found.' });
      if (typeof body.enabled === 'boolean') stream.enabled = body.enabled;
      if (typeof body.role === 'string') {
        const allowed = stream.type === 'video'
          ? ['unassigned-video', 'presenter-camera', 'screen-recording', 'b-roll', 'other-video']
          : stream.type === 'audio'
            ? ['unassigned-audio', 'primary-audio', 'presenter-mic', 'backup-audio', 'sync-reference', 'other-audio']
            : ['unassigned', 'subtitle', 'data', 'other'];
        if (!allowed.includes(body.role)) throw new Error('Role is not valid for this stream type.');
        stream.role = body.role;
      }
      await persistProject(); return send(res, 200, stream);
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/plan') return send(res, 200, createInitialPlan(project));
    return send(res, 404, { error: 'Not found' });
  } catch (error) { return send(res, 400, { error: error.message ?? 'Request failed' }); }
});
server.listen(port, '127.0.0.1', () => console.log(`FramePilot local API listening on http://127.0.0.1:${port}`));

async function loadProject() {
  try { return JSON.parse(await fs.readFile(projectFile, 'utf8')); }
  catch { return { id: 'project-default', name: 'Untitled video project', createdAt: new Date().toISOString(), media: [] }; }
}
async function persistProject() {
  const temp = `${projectFile}.tmp`;
  await fs.writeFile(temp, JSON.stringify(project, null, 2), 'utf8');
  await fs.rename(temp, projectFile);
}
async function readJson(req) { let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw new Error('Request body is too large.'); } return raw ? JSON.parse(raw) : {}; }
function commandExists(command) { return new Promise(resolve => { const child = spawn(command, ['-version'], { stdio: 'ignore', windowsHide: true }); child.on('error', () => resolve(false)); child.on('close', code => resolve(code === 0)); }); }
