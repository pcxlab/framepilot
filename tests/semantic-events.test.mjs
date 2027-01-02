import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  MAX_EXCERPT_LENGTH,
  SEMANTIC_EVENT_TYPES,
  SEMANTIC_SCHEMA_VERSION,
  SemanticEventsError,
  computeSemanticInputFingerprint,
  createSyntheticSemanticFixtures,
  evaluateSemanticStaleness,
  loadProjectSemanticAnalysis,
  saveProjectSemanticAnalysis,
  semanticFilePath,
  validateSemanticEnvelope,
  validateSemanticEvent
} from '../server/semantic-events.mjs';

test('synthetic fixture envelope covers all 10 semantic event types, mock provenance, and passes strict validation', () => {
  const env = createSyntheticSemanticFixtures({ projectId: 'proj-syn-1' });
  assert.equal(env.provider.kind, 'mock');
  assert.equal(env.provider.isMock, true);
  assert.equal(env.schemaVersion, SEMANTIC_SCHEMA_VERSION);
  const check = validateSemanticEnvelope(env, { expectedSourceIds: ['syn-media-1'] });
  assert.equal(check.valid, true, JSON.stringify(check.errors));
  assert.equal(check.summary.eventCount, 10);

  const presentTypes = new Set(env.semanticEvents.map(e => e.eventType));
  for (const t of SEMANTIC_EVENT_TYPES) {
    assert.ok(presentTypes.has(t), `missing eventType ${t}`);
  }

  // Verify unmapped source-only event keeps null timeline timestamps
  const unmapped = env.semanticEvents.find(e => e.timeMappingStatus === 'source_only_unmapped');
  assert.ok(unmapped);
  assert.equal(unmapped.timelineStartSeconds, null);
  assert.equal(unmapped.timelineEndSeconds, null);

  // Verify competing hypotheses on repeated_explanation
  const repeat = env.semanticEvents.find(e => e.eventType === 'repeated_explanation');
  assert.ok(repeat.hypotheses.length >= 2);
});

test('validateSemanticEvent and validateSemanticEnvelope reject every required invalid category with stable codes', () => {
  const baseEnv = createSyntheticSemanticFixtures();
  const baseEv = baseEnv.semanticEvents[0];
  const expectErr = (mut, expectedCode, envLevel = false) => {
    const ev = structuredClone(baseEv);
    mut(ev);
    if (envLevel) {
      const env = structuredClone(baseEnv);
      env.semanticEvents = [ev];
      const res = validateSemanticEnvelope(env, { expectedSourceIds: ['syn-media-1'] });
      assert.equal(res.valid, false, expectedCode);
      assert.ok(res.errors.some(e => e.code === expectedCode), `expected ${expectedCode}, got ${JSON.stringify(res.errors)}`);
    } else {
      const res = validateSemanticEvent(ev, { expectedAnalysisRunId: baseEnv.analysisRunId, expectedSourceIds: new Set(['syn-media-1']) });
      assert.equal(res.valid, false, expectedCode);
      assert.ok(res.errors.some(e => e.code === expectedCode), `expected ${expectedCode}, got ${JSON.stringify(res.errors)}`);
    }
  };

  expectErr(e => { e.schemaVersion = '9.9.9'; }, 'UNSUPPORTED_SCHEMA_VERSION');
  expectErr(e => { e.id = 'bad id with spaces'; }, 'INVALID_ID');
  expectErr(e => { e.eventType = 'invented_type'; }, 'UNKNOWN_EVENT_TYPE');
  expectErr(e => { e.classification = 'auto_cut'; }, 'INVALID_CLASSIFICATION');
  expectErr(e => { e.sourceStartSeconds = -1; }, 'INVALID_TIME_RANGE');
  expectErr(e => { e.sourceEndSeconds = NaN; }, 'INVALID_TIME_RANGE');
  expectErr(e => { e.sourceStartSeconds = 10; e.sourceEndSeconds = 5; }, 'REVERSED_TIME_RANGE');
  expectErr(e => { e.timeMappingStatus = 'source_only_unmapped'; e.timelineStartSeconds = 1; }, 'FABRICATED_TIMELINE_TIME');
  expectErr(e => { e.timeMappingStatus = 'mapped'; e.timelineStartSeconds = null; }, 'INVALID_TIMELINE_MAPPING');
  expectErr(e => { e.transcriptRefs = [{ segmentId: '', excerpt: 'x' }]; }, 'INVALID_TRANSCRIPT_REF_ID');
  expectErr(e => { e.transcriptRefs = [{ segmentId: 'tr-1', excerpt: 'a'.repeat(MAX_EXCERPT_LENGTH + 1) }]; }, 'INVALID_EXCERPT');
  expectErr(e => { e.relatedEvents = [{ eventId: 'sem-02', relation: 'made_up' }]; }, 'UNKNOWN_RELATION_TYPE');
  expectErr(e => { e.hypotheses = []; }, 'INVALID_HYPOTHESES');
  expectErr(e => { e.hypotheses = [{ label: '', explanation: 'x' }]; }, 'INVALID_HYPOTHESIS');
  expectErr(e => { e.confidence = { level: 'high', score: 1.5, basis: 'test' }; }, 'INVALID_CONFIDENCE_SCORE');
  expectErr(e => { e.confidence = { level: 'high', score: -0.1, basis: 'test' }; }, 'INVALID_CONFIDENCE_SCORE');
  expectErr(e => { e.suggestedAction = { actionType: 'trim_pause', autoApply: true }; }, 'AUTO_APPLY_FORBIDDEN');
  expectErr(e => { e.suggestedAction = { actionType: 'delete_all', autoApply: false }; }, 'UNKNOWN_SUGGESTED_ACTION');
  expectErr(e => { e.provenance.providerKind = 'magic'; }, 'INVALID_PROVIDER_KIND');
  expectErr(e => { e.provenance.analysisRunId = 'other-run'; }, 'ANALYSIS_RUN_MISMATCH');
  expectErr(e => { e.provenance.transcriptLanguageCompatibility = 'hindi_ok'; }, 'INVALID_LANGUAGE_COMPAT');
  expectErr(e => { e.sourceId = 'wrong-media'; }, 'SOURCE_MISMATCH');
  expectErr(e => { e.relatedEvents = [{ eventId: e.id, relation: 'repeats' }]; }, 'SELF_REFERENCE', true);

  // Duplicate event IDs rejected
  const dupEnv = structuredClone(baseEnv);
  dupEnv.semanticEvents.push(structuredClone(baseEv));
  const dupRes = validateSemanticEnvelope(dupEnv);
  assert.equal(dupRes.valid, false);
  assert.ok(dupRes.errors.some(e => e.code === 'DUPLICATE_EVENT_ID'));

  // Unsupported envelope version rejected
  const badVer = structuredClone(baseEnv);
  badVer.envelopeVersion = '2.0.0';
  assert.ok(validateSemanticEnvelope(badVer).errors.some(e => e.code === 'UNSUPPORTED_ENVELOPE_VERSION'));
});

test('computeSemanticInputFingerprint is deterministic and detects transcript, sync, source, and intelligence staleness', () => {
  const baseInput = {
    project: {
      media: [{ id: 'm1', sizeBytes: 1234, durationSeconds: 10, streams: [{ id: 'a1', streamIndex: 0, type: 'audio', enabled: true }] }],
      sync: { results: { a1: { offsetSeconds: 0, status: 'reference', verificationState: 'reference', manual: false } } },
      edl: { version: 1, edlHash: 'base-edl-hash' }
    },
    intelligence: {
      analyzedAt: '2027-01-01T00:00:00.000Z',
      status: 'complete',
      audioSource: { fingerprint: 'fp1', streamId: 'a1' },
      model: { file: 'ggml-base.en.bin', language: 'en' },
      transcription: { status: 'ok', segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 0, sourceEndSeconds: 2, text: 'Hello' }] },
      silence: { status: 'ok', pauses: [] },
      visualAnalysis: { status: 'complete', analyzedAt: '2027-01-01T00:00:00.000Z', events: [], localizedActivity: { status: 'complete', intervals: [] } }
    },
    analysisConfig: { mode: 'mock' }
  };

  const fp1 = computeSemanticInputFingerprint(baseInput);
  const fp2 = computeSemanticInputFingerprint(structuredClone(baseInput));
  assert.equal(fp1.fingerprint, fp2.fingerprint);
  assert.deepEqual(fp1.components, fp2.components);

  const env = createSyntheticSemanticFixtures({ inputFingerprint: fp1 });
  assert.equal(evaluateSemanticStaleness(env, fp2).stale, false);

  // Transcript change -> stale
  const trChanged = structuredClone(baseInput);
  trChanged.intelligence.transcription.segments[0].text = 'Hello updated';
  const sTr = evaluateSemanticStaleness(env, computeSemanticInputFingerprint(trChanged));
  assert.equal(sTr.stale, true);
  assert.ok(sTr.changedComponents.includes('transcript'));

  // Sync change -> stale
  const syncChanged = structuredClone(baseInput);
  syncChanged.project.sync.results.a1.offsetSeconds = 2.5;
  const sSync = evaluateSemanticStaleness(env, computeSemanticInputFingerprint(syncChanged));
  assert.equal(sSync.stale, true);
  assert.ok(sSync.changedComponents.includes('sync'));

  // Intelligence snapshot change -> stale
  const intelChanged = structuredClone(baseInput);
  intelChanged.intelligence.visualAnalysis.localizedActivity.preservedFromPriorRun = true;
  const sIntel = evaluateSemanticStaleness(env, computeSemanticInputFingerprint(intelChanged));
  assert.equal(sIntel.stale, true);
  assert.ok(sIntel.changedComponents.includes('intelligence'));

  // Missing fingerprint fails conservatively as stale
  assert.equal(evaluateSemanticStaleness({}, fp1).stale, true);
});

test('sidecar persistence handles missing, corrupt, unsupported version, atomic writes, and preserves lastValid on failed/invalid runs', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-semantic-test-'));
  try {
    const pid = 'disp-sem-1';
    const fp = semanticFilePath(tmp, pid);

    // 1. Missing sidecar -> read-only, does NOT create file
    const missing = await loadProjectSemanticAnalysis(tmp, pid);
    assert.equal(missing.state, 'missing');
    assert.equal(missing.current, null);
    assert.equal(existsSync(fp), false);

    // 2. Save valid envelope -> readable as current and lastValid
    const validFp = computeSemanticInputFingerprint({ project: { edl: { version: 1, edlHash: 'h-valid' } }, analysisConfig: { v: 1 } });
    const validEnv = createSyntheticSemanticFixtures({ projectId: pid, inputFingerprint: validFp });
    await saveProjectSemanticAnalysis(tmp, pid, validEnv);
    const loaded = await loadProjectSemanticAnalysis(tmp, pid, { currentFingerprint: validFp });
    assert.equal(loaded.state, 'current');
    assert.equal(loaded.current.semanticEvents.length, 10);
    assert.equal(loaded.lastValid.semanticEvents.length, 10);

    // 3. Stale check when fingerprint differs
    const otherFp = computeSemanticInputFingerprint({ project: { edl: { version: 1, edlHash: 'h-valid' } }, analysisConfig: { v: 2 } });
    const staleLoaded = await loadProjectSemanticAnalysis(tmp, pid, { currentFingerprint: otherFp });
    assert.equal(staleLoaded.state, 'stale');
    assert.equal(staleLoaded.stale, true);
    assert.ok(staleLoaded.changedComponents.includes('schema'));

    // 4. Failed envelope preserves lastValid
    const failedEnv = {
      ...validEnv,
      analysisRunId: 'run-fail-1',
      status: 'failed',
      semanticEvents: [],
      error: 'Simulated timeout'
    };
    await saveProjectSemanticAnalysis(tmp, pid, failedEnv);
    const afterFail = await loadProjectSemanticAnalysis(tmp, pid);
    assert.equal(afterFail.state, 'failed');
    assert.equal(afterFail.lastValid.analysisRunId, validEnv.analysisRunId);
    assert.equal(afterFail.lastValid.semanticEvents.length, 10);

    // 5. Invalid envelope throws SemanticEventsError AND preserves lastValid
    const invalidEnv = structuredClone(validEnv);
    invalidEnv.analysisRunId = 'run-invalid-2';
    invalidEnv.semanticEvents[0].suggestedAction.autoApply = true;
    await assert.rejects(
      () => saveProjectSemanticAnalysis(tmp, pid, invalidEnv),
      err => err instanceof SemanticEventsError && err.code === 'INVALID_SEMANTIC_ENVELOPE'
    );
    const afterInvalid = await loadProjectSemanticAnalysis(tmp, pid);
    assert.equal(afterInvalid.lastValid.analysisRunId, validEnv.analysisRunId);

    // 6. Corrupt JSON & unsupported envelopeVersion handled safely
    await fs.writeFile(fp, '{not-json', 'utf8');
    const corrupt = await loadProjectSemanticAnalysis(tmp, pid);
    assert.equal(corrupt.state, 'corrupt');
    assert.equal(corrupt.current, null);

    await fs.writeFile(fp, JSON.stringify({ current: { envelopeVersion: '9.9.9', schemaVersion: '1.0.0' }, lastValid: validEnv }), 'utf8');
    const unsup = await loadProjectSemanticAnalysis(tmp, pid);
    assert.equal(unsup.state, 'unsupported_version');
    assert.equal(unsup.current, null);
    assert.equal(unsup.lastValid.analysisRunId, validEnv.analysisRunId);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('HTTP API: /api/intelligence/semantic is read-only and /api/intelligence/understand/status stays backward-compatible', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-sem-api-'));
  const port = 43991;
  const server = spawn(process.execPath, ['server/index.mjs'], {
    env: { ...process.env, PORT: String(port), FRAMEPILOT_WORKSPACE: tmp },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  try {
    // Wait for health endpoint
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise(res => setTimeout(res, 150));
    }
    assert.equal(ready, true, 'test server did not start');

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/understand/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.schemaVersion, '1.0.0');
    assert.equal(statusJson.defaultProvider, 'mock');
    assert.equal(statusJson.semanticSchemaVersion, SEMANTIC_SCHEMA_VERSION);
    assert.equal(statusJson.semanticPersistence, 'workspace/<projectId>/semantic.json');

    const semRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/semantic`);
    assert.equal(semRes.status, 200);
    const semJson = await semRes.json();
    assert.equal(semJson.state, 'missing');
    assert.equal(semJson.current, null);
    assert.equal(semJson.currentStatus, null);
    assert.equal(semJson.lastValidStatus, null);
  } finally {
    server.kill('SIGTERM');
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('EDL mapping fingerprint invalidates timeline-dependent events on version/hash change or absence, but spares source-only unmapped events', () => {
  const baseInput = {
    project: {
      media: [{ id: 'm1', sizeBytes: 1234, durationSeconds: 10, streams: [{ id: 'a1', streamIndex: 0, type: 'audio', enabled: true }] }],
      sync: { results: { a1: { offsetSeconds: 0, status: 'reference', verificationState: 'reference', manual: false } } },
      edl: { version: 5, edlHash: 'aaa111bbb222' }
    },
    intelligence: {
      analyzedAt: '2027-01-01T00:00:00.000Z',
      status: 'complete',
      audioSource: { fingerprint: 'fp1', streamId: 'a1' },
      model: { file: 'ggml-base.en.bin', language: 'en' },
      transcription: { status: 'ok', segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 0, sourceEndSeconds: 2, text: 'Hello' }] },
      silence: { status: 'ok', pauses: [] },
      visualAnalysis: { status: 'complete', analyzedAt: '2027-01-01T00:00:00.000Z', events: [], localizedActivity: { status: 'complete', intervals: [] } }
    }
  };

  const fpEdl5 = computeSemanticInputFingerprint(baseInput);
  assert.equal(fpEdl5.edlIdentityAvailable, true);
  const mappedEnv = createSyntheticSemanticFixtures({ inputFingerprint: fpEdl5 });

  // Unchanged EDL remains current
  assert.equal(evaluateSemanticStaleness(mappedEnv, computeSemanticInputFingerprint(structuredClone(baseInput))).stale, false);

  // Version-only change -> stale with edl_mapping_changed
  const verChanged = structuredClone(baseInput);
  verChanged.project.edl.version = 6;
  const sVer = evaluateSemanticStaleness(mappedEnv, computeSemanticInputFingerprint(verChanged));
  assert.equal(sVer.stale, true);
  assert.ok(sVer.changedComponents.includes('edl_mapping_changed'));

  // Hash-only change -> stale with edl_mapping_changed
  const hashChanged = structuredClone(baseInput);
  hashChanged.project.edl.edlHash = 'ccc333ddd444';
  const sHash = evaluateSemanticStaleness(mappedEnv, computeSemanticInputFingerprint(hashChanged));
  assert.equal(sHash.stale, true);
  assert.ok(sHash.changedComponents.includes('edl_mapping_changed'));

  // Missing EDL -> timeline-dependent envelope fails conservatively as stale
  const noEdl = structuredClone(baseInput);
  delete noEdl.project.edl;
  const fpNoEdl = computeSemanticInputFingerprint(noEdl);
  assert.equal(fpNoEdl.edlIdentityAvailable, false);
  assert.ok(fpNoEdl.limitations.some(l => /EDL identity/i.test(l)));
  const sNoEdl = evaluateSemanticStaleness(mappedEnv, fpNoEdl);
  assert.equal(sNoEdl.stale, true);
  assert.ok(sNoEdl.changedComponents.includes('edl_mapping_changed'));

  // Pure source-only unmapped envelope is NOT falsely marked stale solely due to EDL absence or change
  const unmappedOnly = structuredClone(mappedEnv);
  unmappedOnly.semanticEvents = [mappedEnv.semanticEvents.find(e => e.timeMappingStatus === 'source_only_unmapped')];
  assert.equal(evaluateSemanticStaleness(unmappedOnly, fpNoEdl).stale, false);
  assert.equal(evaluateSemanticStaleness(unmappedOnly, computeSemanticInputFingerprint(verChanged)).stale, false);
});

test('lastValid promotion policy: only complete validated runs promote lastValid; partial/failed preserve prior complete or stay null', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-sem-lastvalid-'));
  try {
    const pid = 'disp-lv';
    const fp1 = computeSemanticInputFingerprint({ project: { edl: { version: 1, edlHash: 'h1' } }, analysisConfig: { run: 1 } });
    const fp2 = computeSemanticInputFingerprint({ project: { edl: { version: 1, edlHash: 'h1' } }, analysisConfig: { run: 2 } });

    // 1. No prior complete -> partial does NOT populate lastValid
    const partialFirst = createSyntheticSemanticFixtures({ projectId: pid, analysisRunId: 'run-p1', inputFingerprint: fp1, analyzedAt: '2027-01-01T01:00:00.000Z' });
    partialFirst.status = 'partial';
    partialFirst.semanticEvents = partialFirst.semanticEvents.slice(0, 2);
    await saveProjectSemanticAnalysis(tmp, pid, partialFirst);
    const l1 = await loadProjectSemanticAnalysis(tmp, pid, { currentFingerprint: fp1 });
    assert.equal(l1.state, 'partial');
    assert.equal(l1.currentStatus, 'partial');
    assert.equal(l1.lastValid, null);
    assert.equal(l1.lastValidStatus, null);

    // 2. First complete promotes lastValid
    const comp1 = createSyntheticSemanticFixtures({ projectId: pid, analysisRunId: 'run-c1', inputFingerprint: fp1, analyzedAt: '2027-01-01T02:00:00.000Z' });
    await saveProjectSemanticAnalysis(tmp, pid, comp1);
    const l2 = await loadProjectSemanticAnalysis(tmp, pid, { currentFingerprint: fp1 });
    assert.equal(l2.state, 'current');
    assert.equal(l2.currentStatus, 'complete');
    assert.equal(l2.lastValid.analysisRunId, 'run-c1');
    assert.equal(l2.lastValidStatus, 'complete');

    // 3. complete -> partial preserves complete lastValid intact (original fingerprint, runId, timestamp)
    const partialSecond = createSyntheticSemanticFixtures({ projectId: pid, analysisRunId: 'run-p2', inputFingerprint: fp2, analyzedAt: '2027-01-01T03:00:00.000Z' });
    partialSecond.status = 'partial';
    partialSecond.semanticEvents = partialSecond.semanticEvents.slice(0, 1);
    await saveProjectSemanticAnalysis(tmp, pid, partialSecond);
    const l3 = await loadProjectSemanticAnalysis(tmp, pid, { currentFingerprint: fp2 });
    assert.equal(l3.state, 'partial');
    assert.equal(l3.currentStatus, 'partial');
    assert.equal(l3.current.analysisRunId, 'run-p2');
    assert.equal(l3.lastValid.analysisRunId, 'run-c1');
    assert.equal(l3.lastValid.createdAt, '2027-01-01T02:00:00.000Z');
    assert.equal(l3.lastValid.inputFingerprint.fingerprint, fp1.fingerprint);
    assert.equal(l3.lastValid.semanticEvents.length, 10);

    // 4. complete -> failed preserves complete lastValid
    const failedEnv = { ...partialSecond, analysisRunId: 'run-f1', status: 'failed', semanticEvents: [], error: 'timeout' };
    await saveProjectSemanticAnalysis(tmp, pid, failedEnv);
    const l4 = await loadProjectSemanticAnalysis(tmp, pid, { currentFingerprint: fp2 });
    assert.equal(l4.state, 'failed');
    assert.equal(l4.currentStatus, 'failed');
    assert.equal(l4.lastValid.analysisRunId, 'run-c1');

    // 5. complete -> complete promotes newer complete run
    const comp2 = createSyntheticSemanticFixtures({ projectId: pid, analysisRunId: 'run-c2', inputFingerprint: fp2, analyzedAt: '2027-01-01T04:00:00.000Z' });
    await saveProjectSemanticAnalysis(tmp, pid, comp2);
    const l5 = await loadProjectSemanticAnalysis(tmp, pid, { currentFingerprint: fp2 });
    assert.equal(l5.state, 'current');
    assert.equal(l5.currentStatus, 'complete');
    assert.equal(l5.lastValid.analysisRunId, 'run-c2');
    assert.equal(l5.lastValid.createdAt, '2027-01-01T04:00:00.000Z');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
