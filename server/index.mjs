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
const port = Number(process.env.PORT ?? 4317);
await fs.mkdir(workspace, { recursive: true });
let project = { id: 'project-default', name: 'Untitled video project', createdAt: new Date().toISOString(), media: [] };
const send = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': 'http://127.0.0.1:5173' }); res.end(JSON.stringify(data)); };
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': 'http://127.0.0.1:5173', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' }); return res.end(); }
  try {
    if (req.method === 'GET' && req.url === '/api/health') return send(res, 200, { status: 'ok', ffprobe: await commandExists('ffprobe') });
    if (req.method === 'GET' && req.url === '/api/project') return send(res, 200, project);
    if (req.method === 'POST' && req.url === '/api/project') {
      const body = await readJson(req); project = { id: randomUUID(), name: String(body.name || 'Untitled video project').slice(0, 120), createdAt: new Date().toISOString(), media: [] }; return send(res, 201, project);
    }
    if (req.method === 'POST' && req.url === '/api/media/upload') {
      const name = decodeURIComponent(req.headers['x-file-name'] ?? 'media.bin').replace(/[\\/]/g, '_').slice(0, 180);
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 2 * 1024 * 1024 * 1024) throw new Error('File exceeds the 2 GB first-cut upload limit.'); chunks.push(chunk); }
      if (!size) throw new Error('Uploaded file is empty.');
      const id = randomUUID(); const filePath = path.join(workspace, project.id); await fs.mkdir(filePath, { recursive: true });
      const storedPath = path.join(filePath, `${id}-${name}`); await fs.writeFile(storedPath, Buffer.concat(chunks));
      const file = { id, name, path: storedPath, sizeBytes: size, importedAt: new Date().toISOString() };
      const probe = await runFfprobe(storedPath); const media = normalizeProbe(file, probe); project.media.push(media); return send(res, 201, media);
    }
    if (req.method === 'POST' && req.url === '/api/agent/plan') return send(res, 200, createInitialPlan(project));
    return send(res, 404, { error: 'Not found' });
  } catch (error) { return send(res, 400, { error: error.message ?? 'Request failed' }); }
});
server.listen(port, '127.0.0.1', () => console.log(`Local editor API listening on http://127.0.0.1:${port}`));
async function readJson(req) { let raw = ''; for await (const chunk of req) raw += chunk; return raw ? JSON.parse(raw) : {}; }
function commandExists(command) { return new Promise(resolve => { const child = spawn(command, ['-version'], { stdio: 'ignore', windowsHide: true }); child.on('error', () => resolve(false)); child.on('close', code => resolve(code === 0)); }); }
