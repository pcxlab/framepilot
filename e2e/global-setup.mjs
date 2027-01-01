import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  E2E_API_PORT,
  E2E_API_URL,
  E2E_FIXTURES_DIR,
  E2E_STATE_FILE,
  E2E_TEMP_ROOT,
  E2E_UI_PORT,
  E2E_UI_URL,
  E2E_WORKSPACE,
  PROD_PROJECT_ID,
  REPO_ROOT,
  assertSafeTempPath
} from './env.mjs';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function waitForHttp(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

export default async function globalSetup() {
  assertSafeTempPath(E2E_WORKSPACE);
  assertSafeTempPath(E2E_FIXTURES_DIR);

  // Clean previous temp run only after verifying it sits inside E2E_TEMP_ROOT
  await fs.rm(E2E_TEMP_ROOT, { recursive: true, force: true });
  await fs.mkdir(E2E_WORKSPACE, { recursive: true });
  await fs.mkdir(E2E_FIXTURES_DIR, { recursive: true });

  // Generate deterministic tiny synthetic media fixtures (zero personal/production media!)
  const avClip = path.join(E2E_FIXTURES_DIR, 'synthetic-av.mp4');
  await runFfmpeg([
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=3',
    '-f', 'lavfi', '-i', 'aevalsrc=0.35*sin(2*PI*300*t)*(0.5+0.5*sin(2*PI*3*t)):s=48000:d=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-ac', '1',
    '-t', '3', avClip
  ]);

  const audioClip = path.join(E2E_FIXTURES_DIR, 'synthetic-audio.wav');
  await runFfmpeg([
    '-y',
    '-f', 'lavfi', '-i', 'aevalsrc=0.35*sin(2*PI*440*t)*(0.5+0.5*sin(2*PI*2*t)):s=48000:d=3',
    '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '1',
    audioClip
  ]);

  // Spawn isolated backend server in explicit test mode
  const serverProc = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.mjs')], {
    cwd: REPO_ROOT,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      PORT: String(E2E_API_PORT),
      FRAMEPILOT_TEST_MODE: '1',
      FRAMEPILOT_WORKSPACE_DIR: E2E_WORKSPACE
    }
  });

  // Spawn isolated Vite dev server proxying /api -> isolated backend
  const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const uiProc = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(E2E_UI_PORT), '--strictPort'], {
    cwd: REPO_ROOT,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      VITE_API_TARGET: E2E_API_URL
    }
  });

  await fs.writeFile(
    E2E_STATE_FILE,
    JSON.stringify({ serverPid: serverProc.pid, uiPid: uiProc.pid, workspace: E2E_WORKSPACE }, null, 2),
    'utf8'
  );

  try {
    await waitForHttp(`${E2E_API_URL}/api/health`);
    await waitForHttp(E2E_UI_URL);

    // Double-check the active project in test mode is NOT Prod Ready Trial
    const activeResp = await fetch(`${E2E_API_URL}/api/project`);
    const activeProj = await activeResp.json();
    if (activeProj?.id === PROD_PROJECT_ID) {
      throw new Error('SAFETY ABORT: isolated backend somehow exposed the production project ID!');
    }
  } catch (err) {
    try { serverProc.kill('SIGKILL'); } catch {}
    try { uiProc.kill('SIGKILL'); } catch {}
    throw err;
  }
}
