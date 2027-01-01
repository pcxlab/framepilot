import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..');
export const PROD_WORKSPACE = path.join(REPO_ROOT, 'workspace');
export const PROD_PROJECT_ID = '7f13a011-09e8-4a0a-afda-044bbf8b7a39';

export const E2E_API_PORT = Number(process.env.E2E_API_PORT ?? 4399);
export const E2E_UI_PORT = Number(process.env.E2E_UI_PORT ?? 5199);
export const E2E_API_URL = `http://127.0.0.1:${E2E_API_PORT}`;
export const E2E_UI_URL = `http://127.0.0.1:${E2E_UI_PORT}`;

// Deterministic dedicated temp directory strictly outside the production workspace
export const E2E_TEMP_ROOT = path.resolve(
  process.env.E2E_TEMP_ROOT || path.join(os.tmpdir(), 'framepilot-e2e-run')
);
export const E2E_WORKSPACE = path.join(E2E_TEMP_ROOT, 'workspace');
export const E2E_FIXTURES_DIR = path.join(E2E_TEMP_ROOT, 'fixtures');
export const E2E_STATE_FILE = path.join(E2E_TEMP_ROOT, 'processes.json');

/**
 * Hard safety guard: refuses to run E2E setup or cleanup if target overlaps production workspace.
 */
export function assertSafeTempPath(candidatePath) {
  const resolved = path.resolve(candidatePath);
  const relToProd = path.relative(PROD_WORKSPACE, resolved);
  if (relToProd === '' || (!relToProd.startsWith('..') && !path.isAbsolute(relToProd))) {
    throw new Error(`SAFETY ABORT: path "${resolved}" overlaps production workspace "${PROD_WORKSPACE}".`);
  }
  const relToRoot = path.relative(E2E_TEMP_ROOT, resolved);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new Error(`SAFETY ABORT: path "${resolved}" is outside E2E temp root "${E2E_TEMP_ROOT}".`);
  }
  return resolved;
}
