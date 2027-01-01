import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  FEATURE_DEFINITIONS,
  FEATURE_REGISTRY_SCHEMA_VERSION,
  buildFeatureRegistryReport
} from '../server/features.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('registry entries have unique stable IDs and required metadata', () => {
  const seen = new Set();
  assert.ok(FEATURE_DEFINITIONS.length >= 10);

  for (const def of FEATURE_DEFINITIONS) {
    assert.match(def.id, /^[a-z][a-z0-9-]+$/);
    assert.equal(seen.has(def.id), false, `duplicate feature id: ${def.id}`);
    seen.add(def.id);
    assert.ok(typeof def.name === 'string' && def.name.trim().length > 0);
    assert.ok(typeof def.description === 'string' && def.description.trim().length > 0);
    assert.ok(['core', 'editorial', 'intelligence'].includes(def.category));
    assert.equal(typeof def.core, 'boolean');
    assert.equal(typeof def.defaultEnabled, 'boolean');
    assert.equal(typeof def.removable, 'boolean');
    assert.ok(Array.isArray(def.dependencies));
    if (def.core) {
      assert.equal(def.defaultEnabled, true);
      assert.equal(def.removable, false);
    }
  }
});

test('availability, enabled state, and readiness are independent and never mark features enabled due to installed deps', () => {
  const allDeps = { ffmpeg: true, ffprobe: true, 'whisper-model': true, 'browser-executable': true };

  // Default env: env-flagged features stay disabled even when all deps exist
  const defReport = buildFeatureRegistryReport({ project: null, env: {}, deps: allDeps });
  const cuDef = defReport.features.find(f => f.id === 'content-understanding');
  const recDef = defReport.features.find(f => f.id === 'recommendations');
  const borderDef = defReport.features.find(f => f.id === 'circular-presenter-border');

  assert.equal(cuDef.available, true);
  assert.equal(cuDef.enabled, false);
  assert.equal(cuDef.ready, false);
  assert.equal(cuDef.status, 'disabled');
  assert.equal(cuDef.enabledSource, 'default');

  assert.equal(recDef.available, true);
  assert.equal(recDef.enabled, false);
  assert.equal(recDef.ready, false);
  assert.equal(recDef.status, 'disabled');

  assert.equal(borderDef.available, true);
  assert.equal(borderDef.enabled, false);
  assert.equal(borderDef.ready, false);

  // Explicit env flags enable only the flagged features
  const envReport = buildFeatureRegistryReport({
    project: null,
    env: { FRAMEPILOT_CONTENT_UNDERSTANDING: '1', FRAMEPILOT_RECOMMENDATIONS: 'true' },
    deps: allDeps
  });
  assert.equal(envReport.features.find(f => f.id === 'content-understanding').ready, true);
  assert.equal(envReport.features.find(f => f.id === 'content-understanding').enabledSource, 'env');
  assert.equal(envReport.features.find(f => f.id === 'recommendations').ready, true);
  assert.equal(envReport.features.find(f => f.id === 'recommendations').enabledSource, 'env');
  assert.equal(envReport.features.find(f => f.id === 'circular-presenter-border').enabled, false);
});

test('missing optional dependencies mark only affected optional features unavailable without impacting core features', () => {
  const report = buildFeatureRegistryReport({
    project: { id: 'legacy-proj', name: 'Old Project' },
    env: {},
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': false, 'browser-executable': false }
  });

  // Core features stay 100% ready
  for (const coreFeature of report.features.filter(f => f.core)) {
    assert.equal(coreFeature.available, true, `${coreFeature.id} should remain available`);
    assert.equal(coreFeature.enabled, true, `${coreFeature.id} should remain enabled`);
    assert.equal(coreFeature.ready, true, `${coreFeature.id} should remain ready`);
  }

  // Optional features with missing deps report unavailable clearly
  const whisper = report.features.find(f => f.id === 'whisper-transcription');
  assert.equal(whisper.enabled, true);
  assert.equal(whisper.available, false);
  assert.equal(whisper.ready, false);
  assert.equal(whisper.status, 'unavailable');
  assert.match(whisper.reason, /Whisper model/i);

  const gfx = report.features.find(f => f.id === 'graphics-overlays');
  assert.equal(gfx.enabled, true);
  assert.equal(gfx.available, false);
  assert.equal(gfx.ready, false);
  assert.match(gfx.reason, /browser/i);

  // Silence detection needs NO Whisper model -> stays ready!
  const silence = report.features.find(f => f.id === 'silence-detection');
  assert.equal(silence.ready, true);
});

test('missing optional project configuration is backward compatible and never mutates project', () => {
  const oldProject = { id: 'old-1', name: 'Legacy', media: [], deliverables: [] };
  const snap = JSON.stringify(oldProject);
  const report = buildFeatureRegistryReport({
    project: oldProject,
    env: {},
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': true, 'browser-executable': true }
  });
  assert.equal(report.projectId, 'old-1');
  assert.equal(report.readOnly, true);
  assert.equal(JSON.stringify(oldProject), snap);

  // Unsupported project.features entries (all except Milestones B & D project-toggleable intelligence features)
  // MUST NOT cause the registry to falsely report disabled while runtime does not read them.
  const unsupportedProject = {
    id: 'legacy-with-unused-features',
    name: 'Ignored project.features',
    features: {
      captions: false,
      'graphics-overlays': false,
      'content-understanding': true,
      recommendations: true
    }
  };
  const unsupportedReport = buildFeatureRegistryReport({
    project: unsupportedProject,
    env: {},
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': true, 'browser-executable': true }
  });
  assert.equal(unsupportedReport.features.find(f => f.id === 'silence-detection').enabled, true);
  assert.equal(unsupportedReport.features.find(f => f.id === 'silence-detection').enabledSource, 'default');
  assert.equal(unsupportedReport.features.find(f => f.id === 'whisper-transcription').enabled, true);
  assert.equal(unsupportedReport.features.find(f => f.id === 'whisper-transcription').enabledSource, 'default');
  assert.equal(unsupportedReport.features.find(f => f.id === 'visual-analysis').enabled, true);
  assert.equal(unsupportedReport.features.find(f => f.id === 'visual-analysis').enabledSource, 'default');
  assert.equal(unsupportedReport.features.find(f => f.id === 'captions').enabled, true);
  assert.equal(unsupportedReport.features.find(f => f.id === 'graphics-overlays').enabled, true);
  assert.equal(unsupportedReport.features.find(f => f.id === 'content-understanding').enabled, false);
  assert.equal(unsupportedReport.features.find(f => f.id === 'recommendations').enabled, false);

  // Circular presenter border matches canonical renderer source (`seg.presenter.placement.border` on circle shape)
  const segBorderProj = {
    id: 'border-seg',
    edl: {
      output: { width: 1920, height: 1080 },
      overrides: { pipBorder: {} }, // empty/partial override MUST NOT shadow active segment border!
      segments: [
        {
          id: 'seg-1',
          presenter: {
            visible: true,
            placement: {
              position: 'bottom-right',
              widthRatio: 0.2,
              marginPx: 28,
              shape: 'circle',
              borderRadiusPx: 999,
              border: { enabled: true, color: '#FFFFFF', width: 4, opacity: 1 }
            }
          }
        }
      ]
    }
  };
  const segBorderEntry = buildFeatureRegistryReport({
    project: segBorderProj,
    env: {},
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': true, 'browser-executable': true }
  }).features.find(f => f.id === 'circular-presenter-border');
  assert.equal(segBorderEntry.enabled, true);
  assert.equal(segBorderEntry.enabledSource, 'project');
  assert.equal(segBorderEntry.ready, true);

  // Non-circular PiP segment with leftover overrides.pipBorder MUST report disabled (renderer ignores it!)
  const rectBorderProj = {
    id: 'border-rect',
    edl: {
      output: { width: 1920, height: 1080 },
      overrides: { pipBorder: { enabled: true, color: '#FFFFFF', width: 4, opacity: 1 } },
      segments: [
        {
          id: 'seg-1',
          presenter: {
            visible: true,
            placement: { position: 'bottom-right', widthRatio: 0.25, marginPx: 28, borderRadiusPx: 12 }
          }
        }
      ]
    }
  };
  const rectBorderEntry = buildFeatureRegistryReport({
    project: rectBorderProj,
    env: {},
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': true, 'browser-executable': true }
  }).features.find(f => f.id === 'circular-presenter-border');
  assert.equal(rectBorderEntry.enabled, false);
  assert.equal(rectBorderEntry.enabledSource, 'project');

  // Empty/partial override MUST NOT shadow enabled strategy.pipBorder when no visible segment exists
  const stratFallbackProj = {
    id: 'border-strat',
    edl: {
      output: { width: 1920, height: 1080 },
      overrides: { pipBorder: {} },
      strategy: { pipShape: 'circle', pipBorder: { enabled: true, color: '#A9EC66', width: 6, opacity: 1 } },
      segments: []
    }
  };
  const stratEntry = buildFeatureRegistryReport({
    project: stratFallbackProj,
    env: {},
    deps: { ffmpeg: true, ffprobe: true, 'whisper-model': true, 'browser-executable': true }
  }).features.find(f => f.id === 'circular-presenter-border');
  assert.equal(stratEntry.enabled, true);
  assert.equal(stratEntry.enabledSource, 'project');
});

test('GET /api/features is strictly read-only, leaks no paths/secrets, and never mutates active project', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-features-api-'));
  const port = 4493;
  const baseUrl = `http://127.0.0.1:${port}`;
  let srv = null;
  const fakeSecret = 'sk-super-secret-value-12345';
  const fakeModelPath = path.join(tmpWs, 'secret-model-dir', 'ggml-base.en.bin');

  try {
    const projectFile = path.join(tmpWs, 'project.json');
    const seed = { id: 'feat-proj', name: 'Feature API Test', media: [], deliverables: [] };
    await fs.writeFile(projectFile, JSON.stringify(seed, null, 2), 'utf8');
    const hashBefore = createHash('sha256').update(await fs.readFile(projectFile)).digest('hex');

    srv = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPILOT_TEST_MODE: '1',
        FRAMEPILOT_WORKSPACE_DIR: tmpWs,
        FRAMEPILOT_CONTENT_UNDERSTANDING: '1',
        FRAMEPILOT_RECOMMENDATIONS: '0',
        WHISPER_MODEL_PATH: fakeModelPath,
        OPENAI_API_KEY: fakeSecret,
        PORT: String(port)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    for (let i = 0; i < 40; i++) {
      try {
        const h = await fetch(`${baseUrl}/api/health`);
        if (h.ok) break;
      } catch { /* waiting */ }
      await new Promise(r => setTimeout(r, 150));
    }

    const res = await fetch(`${baseUrl}/api/features`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const body = JSON.parse(text);

    assert.equal(body.schemaVersion, FEATURE_REGISTRY_SCHEMA_VERSION);
    assert.equal(body.readOnly, true);
    assert.equal(body.projectId, 'feat-proj');
    assert.equal(body.summary.total, body.features.length);

    // Env flags reflected accurately
    assert.equal(body.features.find(f => f.id === 'content-understanding').enabled, true);
    assert.equal(body.features.find(f => f.id === 'recommendations').enabled, false);
    // Missing model reported cleanly without crashing
    assert.equal(body.features.find(f => f.id === 'whisper-transcription').available, false);
    assert.equal(body.features.find(f => f.id === 'silence-detection').available, true);

    // Zero secrets or full filesystem paths leaked
    assert.ok(!text.includes(fakeSecret), 'must not leak API key/secret');
    assert.ok(!text.includes(tmpWs), 'must not leak workspace path');
    assert.ok(!text.includes('secret-model-dir'), 'must not leak model path');

    // Strictly read-only: write verbs not supported
    const postRes = await fetch(`${baseUrl}/api/features`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(postRes.status, 404);
    const patchRes = await fetch(`${baseUrl}/api/features`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(patchRes.status, 404);

    // Active project file untouched byte-for-byte
    const hashAfter = createHash('sha256').update(await fs.readFile(projectFile)).digest('hex');
    assert.equal(hashAfter, hashBefore);
  } finally {
    if (srv && srv.exitCode === null) {
      const done = new Promise(r => srv.once('close', r));
      srv.kill('SIGTERM');
      await Promise.race([done, new Promise(r => setTimeout(r, 4000))]);
      if (srv.exitCode === null) srv.kill('SIGKILL');
    }
    await fs.rm(tmpWs, { recursive: true, force: true });
  }
});
