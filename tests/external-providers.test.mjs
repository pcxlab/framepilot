import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  FEATURE_DEFINITIONS,
  PROJECT_TOGGLEABLE_FEATURE_IDS,
  buildFeatureRegistryReport
} from '../server/features.mjs';
import { listContentProviders } from '../server/content-intel.mjs';
import { listRecommenders } from '../server/recommendations.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(rootDir, 'server');

async function waitForServer(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // keep waiting
    }
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error(`Test server did not start within ${timeoutMs}ms`);
}

test('no placeholder external AI provider is registered as enabled, available, or toggleable', () => {
  const externalIdPattern = /openai|anthropic|gemini|claude|vertex|bedrock|cohere|mistral|groq|ollama|deepgram|assemblyai|elevenlabs|cloud-ai/i;

  for (const def of FEATURE_DEFINITIONS) {
    assert.equal(
      externalIdPattern.test(def.id),
      false,
      `Unexpected external provider feature registered: ${def.id}`
    );
    assert.equal(
      def.costTier,
      'none-local',
      `Feature ${def.id} must remain none-local until a real external provider is integrated`
    );
  }

  assert.deepEqual(
    PROJECT_TOGGLEABLE_FEATURE_IDS,
    ['silence-detection', 'whisper-transcription', 'visual-analysis', 'localized-activity']
  );

  // Content-understanding and recommendation registries contain only local mock entries by default
  const contentProviders = listContentProviders();
  assert.deepEqual(contentProviders.map(p => ({ id: p.id, kind: p.kind })), [{ id: 'mock', kind: 'mock' }]);

  const recommenders = listRecommenders();
  assert.deepEqual(recommenders.map(r => ({ id: r.id, kind: r.kind })), [{ id: 'mock', kind: 'mock' }]);

  // Local feature states remain unaffected in default report
  const report = buildFeatureRegistryReport({
    project: { id: 'local-only', name: 'Local Only' },
    env: {},
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': false, 'browser-executable': true }
  });
  assert.equal(report.features.find(f => f.id === 'silence-detection').ready, true);
  assert.equal(report.features.find(f => f.id === 'visual-analysis').ready, true);
  assert.equal(report.features.find(f => f.id === 'whisper-transcription').enabled, true);
  assert.equal(report.features.find(f => f.id === 'whisper-transcription').available, false);
  assert.equal(report.features.find(f => f.id === 'whisper-transcription').ready, false);
});

test('server modules contain no outbound HTTP clients, external AI SDK imports, or credential env reads', async () => {
  const files = (await fs.readdir(serverDir)).filter(f => f.endsWith('.mjs'));
  const forbiddenOutbound = /\bfetch\s*\(|node:https|\bhttps\.request\b|\bhttp\.request\b/;
  const forbiddenSdks = /from\s+['"](?:openai|@anthropic-ai|@google\/generative-ai|@google-cloud|@aws-sdk|cohere-ai|mistral|groq-sdk|langchain|@deepgram|assemblyai)/;
  const forbiddenSecretEnv = /process\.env\.(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|AZURE_OPENAI_API_KEY|DEEPGRAM_API_KEY|ASSEMBLYAI_API_KEY)\b/;

  for (const file of files) {
    const src = await fs.readFile(path.join(serverDir, file), 'utf8');
    assert.equal(forbiddenOutbound.test(src), false, `${file} contains unexpected outbound HTTP client usage`);
    assert.equal(forbiddenSdks.test(src), false, `${file} imports unexpected external AI SDK`);
    assert.equal(forbiddenSecretEnv.test(src), false, `${file} reads unexpected external provider secret env var`);
  }
});

test('HTTP API rejects external provider toggles and never leaks synthetic provider API keys', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-ext-prov-'));
  const port = 4498;
  const baseUrl = `http://127.0.0.1:${port}`;
  const fakeSecrets = {
    OPENAI_API_KEY: 'sk-test-redact-openai-0001',
    ANTHROPIC_API_KEY: 'sk-ant-test-redact-0002',
    GEMINI_API_KEY: 'AIzaTestRedact0003'
  };
  let srv = null;

  try {
    await fs.writeFile(
      path.join(tmpWs, 'project.json'),
      JSON.stringify({ id: 'ext-check', name: 'No External Providers', media: [], deliverables: [] }, null, 2),
      'utf8'
    );

    srv = spawn(process.execPath, [path.join(serverDir, 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPILOT_TEST_MODE: '1',
        FRAMEPILOT_WORKSPACE_DIR: tmpWs,
        PORT: String(port),
        ...fakeSecrets
      },
      stdio: 'ignore'
    });
    await waitForServer(baseUrl);

    const featRes = await fetch(`${baseUrl}/api/features`);
    assert.equal(featRes.status, 200);
    const featText = await featRes.text();
    for (const secret of Object.values(fakeSecrets)) {
      assert.equal(featText.includes(secret), false, 'GET /api/features leaked a provider secret');
    }

    for (const fakeProvider of ['openai', 'anthropic', 'gemini']) {
      const patchRes = await fetch(`${baseUrl}/api/features/${fakeProvider}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true })
      });
      assert.equal(patchRes.status, 404);
      const body = await patchRes.json();
      assert.equal(body.code, 'FEATURE_NOT_TOGGLEABLE');
    }
  } finally {
    if (srv && !srv.killed) srv.kill();
    await new Promise(r => setTimeout(r, 200));
    await fs.rm(tmpWs, { recursive: true, force: true }).catch(() => {});
  }
});
