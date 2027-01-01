import fs from 'node:fs/promises';
import { E2E_STATE_FILE, E2E_TEMP_ROOT, assertSafeTempPath } from './env.mjs';

function killPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {}
}

export default async function globalTeardown() {
  try {
    const raw = await fs.readFile(E2E_STATE_FILE, 'utf8');
    const state = JSON.parse(raw);
    killPid(state.uiPid);
    killPid(state.serverPid);
  } catch {}

  // Allow owned processes a brief moment to release Windows file handles
  await new Promise(r => setTimeout(r, 400));

  try {
    const safeRoot = assertSafeTempPath(E2E_TEMP_ROOT);
    await fs.rm(safeRoot, { recursive: true, force: true });
  } catch {
    // Leave directory untouched if safety guard cannot verify ownership
  }
}
