import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from '../server/intelligence-store.mjs';
import * as audioIntel from '../server/audio-intel.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, '..', 'server');

function extractLocalImports(sourceText) {
  const specs = [];
  const re = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(sourceText)) !== null) {
    specs.push(m[1]);
  }
  return specs;
}

async function walkLocalGraph(entryPath, cache = new Map()) {
  const resolved = path.resolve(entryPath);
  if (cache.has(resolved)) return cache.get(resolved);
  const src = await fs.readFile(resolved, 'utf8');
  const imports = extractLocalImports(src).map(spec => path.resolve(path.dirname(resolved), spec));
  cache.set(resolved, imports);
  for (const dep of imports) {
    await walkLocalGraph(dep, cache);
  }
  return imports;
}

function findCycles(entryPath, graph, stack = [], visited = new Set(), cycles = []) {
  const node = path.resolve(entryPath);
  const idx = stack.indexOf(node);
  if (idx !== -1) {
    cycles.push([...stack.slice(idx), node]);
    return cycles;
  }
  if (visited.has(node)) return cycles;
  visited.add(node);
  stack.push(node);
  for (const dep of graph.get(node) ?? []) {
    findCycles(dep, graph, stack, visited, cycles);
  }
  stack.pop();
  return cycles;
}

test('intelligence-store helpers preserve schema, path, sync mapping, and atomic persistence contracts', async () => {
  assert.equal(store.INTELLIGENCE_SCHEMA_VERSION, '1.0.0');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-intel-store-'));
  try {
    const projectId = 'proj-store-test';
    const expectedPath = path.join(tmpDir, projectId, 'intelligence.json');
    assert.equal(store.intelligenceFilePath(tmpDir, projectId), expectedPath);

    // Unaligned/missing sync mapping
    const unaligned = store.extractStreamSyncMapping({ sync: { referenceStreamId: 'ref-1', results: {} } }, 'missing-stream');
    assert.equal(unaligned.aligned, false);
    assert.equal(unaligned.offsetSeconds, null);
    assert.equal(unaligned.status, 'missing');
    assert.equal(unaligned.referenceStreamId, 'ref-1');
    assert.match(unaligned.note, /No verified synchronization offset/);

    // Manual unverified sync mapping must not mutate input project
    const project = {
      id: projectId,
      sync: {
        referenceStreamId: 'ref-1',
        results: {
          'cam-1': { status: 'synchronized', offsetSeconds: 1.5, manual: true, method: 'manual', confidence: 1.0, referenceStreamId: 'ref-1' },
          'cam-2': { status: 'needs_review', offsetSeconds: 0.75, manual: true, method: 'manual', confidence: 0.5, referenceStreamId: 'ref-1' },
          'mic-1': { status: 'synchronized', offsetSeconds: 2.25, manual: false, confidence: 0.94, method: 'audio-waveform', referenceStreamId: 'ref-1' }
        }
      }
    };
    const syncSnapshot = JSON.stringify(project.sync);

    const manualMap = store.extractStreamSyncMapping(project, 'cam-1');
    assert.equal(manualMap.aligned, true);
    assert.equal(manualMap.offsetSeconds, 1.5);
    assert.equal(manualMap.verificationState, 'manual_unverified');
    assert.match(manualMap.note, /manually entered, unverified/);

    const reviewMap = store.extractStreamSyncMapping(project, 'cam-2');
    assert.equal(reviewMap.aligned, true);
    assert.equal(reviewMap.offsetSeconds, 0.75);
    assert.equal(reviewMap.verificationState, 'needs_review');

    const verifiedMap = store.extractStreamSyncMapping(project, 'mic-1');
    assert.equal(verifiedMap.aligned, true);
    assert.equal(verifiedMap.offsetSeconds, 2.25);
    assert.equal(verifiedMap.manual, false);
    assert.equal(verifiedMap.note, null);

    assert.equal(JSON.stringify(project.sync), syncSnapshot);

    // Save with visualAnalysis, then overwrite without visualAnalysis key -> preserves visualAnalysis
    const initialDoc = {
      schemaVersion: store.INTELLIGENCE_SCHEMA_VERSION,
      projectId,
      status: 'complete',
      visualAnalysis: { status: 'complete', events: [{ id: 'vis-0001' }], keyframes: [] }
    };
    await store.saveProjectIntelligence(tmpDir, projectId, initialDoc);

    const audioOnlyUpdate = {
      schemaVersion: store.INTELLIGENCE_SCHEMA_VERSION,
      projectId,
      status: 'complete',
      silence: { status: 'ok', pauses: [{ id: 'pause-0001', sourceStartSeconds: 1, sourceEndSeconds: 2, durationSeconds: 1 }] }
    };
    const saved = await store.saveProjectIntelligence(tmpDir, projectId, audioOnlyUpdate);
    assert.deepEqual(saved.visualAnalysis, initialDoc.visualAnalysis);
    assert.deepEqual(saved.silence, audioOnlyUpdate.silence);

    const diskDoc = JSON.parse(await fs.readFile(expectedPath, 'utf8'));
    assert.deepEqual(diskDoc.visualAnalysis, initialDoc.visualAnalysis);
    assert.deepEqual(diskDoc.silence, audioOnlyUpdate.silence);

    // Atomic write leaves no leftover temp files
    const entries = await fs.readdir(path.join(tmpDir, projectId));
    assert.deepEqual(entries, ['intelligence.json']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('audio-intel re-exports shared intelligence-store symbols identically for backward compatibility', () => {
  assert.equal(audioIntel.INTELLIGENCE_SCHEMA_VERSION, store.INTELLIGENCE_SCHEMA_VERSION);
  assert.equal(audioIntel.intelligenceFilePath, store.intelligenceFilePath);
  assert.equal(audioIntel.extractStreamSyncMapping, store.extractStreamSyncMapping);
  assert.equal(audioIntel.saveProjectIntelligence, store.saveProjectIntelligence);
});

test('visual-intel is decoupled from audio-intel and intelligence-store has zero circular dependencies', async () => {
  const storePath = path.join(serverDir, 'intelligence-store.mjs');
  const audioPath = path.join(serverDir, 'audio-intel.mjs');
  const visualPath = path.join(serverDir, 'visual-intel.mjs');
  const featuresPath = path.join(serverDir, 'features.mjs');

  const visualSrc = await fs.readFile(visualPath, 'utf8');
  const visualImports = extractLocalImports(visualSrc);
  assert.ok(visualImports.includes('./intelligence-store.mjs'), 'visual-intel.mjs must import ./intelligence-store.mjs');
  assert.ok(!visualImports.includes('./audio-intel.mjs'), 'visual-intel.mjs must not import ./audio-intel.mjs');

  const visualTestPath = path.resolve(__dirname, 'visual-intel.test.mjs');
  const visualTestSrc = await fs.readFile(visualTestPath, 'utf8');
  const visualTestImports = extractLocalImports(visualTestSrc);
  assert.ok(visualTestImports.includes('../server/intelligence-store.mjs'));
  assert.ok(!visualTestImports.includes('../server/audio-intel.mjs'));

  const graph = new Map();
  await walkLocalGraph(storePath, graph);
  await walkLocalGraph(audioPath, graph);
  await walkLocalGraph(visualPath, graph);
  await walkLocalGraph(featuresPath, graph);

  // intelligence-store must not depend (directly or transitively) on audio-intel or visual-intel
  const seenFromStore = new Set();
  const visit = node => {
    for (const dep of graph.get(node) ?? []) {
      if (!seenFromStore.has(dep)) {
        seenFromStore.add(dep);
        visit(dep);
      }
    }
  };
  visit(path.resolve(storePath));
  assert.ok(!seenFromStore.has(path.resolve(audioPath)), 'intelligence-store must not depend on audio-intel');
  assert.ok(!seenFromStore.has(path.resolve(visualPath)), 'intelligence-store must not depend on visual-intel');

  // Verify no circular dependencies exist in the intelligence modules
  for (const entry of [storePath, audioPath, visualPath]) {
    const cycles = findCycles(entry, graph);
    assert.deepEqual(cycles, [], `Unexpected circular dependency from ${path.basename(entry)}`);
  }

  // Verify none of the intelligence or features modules participates in any cycle reached via features.mjs
  // (features.mjs transitively imports unrelated edl/captions/render modules).
  const intelligenceModules = new Set([storePath, audioPath, visualPath, featuresPath].map(p => path.resolve(p)));
  const cyclesFromFeatures = findCycles(featuresPath, graph);
  for (const cycle of cyclesFromFeatures) {
    assert.ok(
      cycle.every(mod => !intelligenceModules.has(mod)),
      `Unexpected cycle involving intelligence/features modules: ${cycle.map(p => path.basename(p)).join(' -> ')}`
    );
  }
});
