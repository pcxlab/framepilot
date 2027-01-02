import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canTriggerSemanticRun,
  filterSemanticEvents,
  formatSemanticClassification,
  formatSemanticConfidenceLabel,
  formatSemanticErrorGuidance,
  formatSemanticEventTimes,
  formatSemanticEventTypeLabel,
  formatSemanticLifecycleStatus,
  formatSemanticProviderStatus,
  summarizeSemanticRecommendationBadges,
  summarizeUpstreamSemanticStatus
} from '../app/src/semanticPresentation.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function makeStatus(overrides = {}) {
  return {
    schemaVersion: '1.0.0',
    configuredProviderId: 'openai-compatible',
    providers: [
      {
        id: 'openai-compatible',
        kind: 'local-llm',
        label: 'OpenAI-Compatible Local LLM',
        configured: true,
        ready: true,
        externalDataTransfer: false,
        externalConsentGranted: false,
        hasApiKey: false,
        baseUrlHost: '127.0.0.1:11434',
        model: 'local-json-model',
        supportedLanguages: ['en', 'multilingual-model-dependent'],
        capabilities: { semanticEvents: true, hypotheses: true, calibratedConfidence: false },
        missingPrerequisites: []
      }
    ],
    activeJob: null,
    semanticState: {
      state: 'missing',
      currentStatus: null,
      lastValidStatus: null,
      stale: false,
      staleReason: null,
      changedComponents: []
    },
    guarantees: { noAutoApply: true, readOnlyOnEdl: true, requiresExplicitRun: true },
    ...overrides
  };
}

function makeIntel(overrides = {}) {
  return {
    schemaVersion: '1.0.0',
    projectId: 'p-disp',
    status: 'complete',
    stale: false,
    transcription: {
      status: 'ok',
      error: null,
      wordTimestampsSupported: false,
      timestampPrecision: 'ms',
      languageCompatibility: {
        status: 'english_only_unverified',
        englishOnlyModel: true,
        configuredLanguage: 'en',
        modelFile: 'ggml-base.en.bin',
        autoLanguageDetectionSupported: false,
        reliableForSemanticEvidence: false,
        warning: null
      },
      segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'm1:1', text: 'Hello', sourceStartSeconds: 0, sourceEndSeconds: 2, durationSeconds: 2, timelineStartSeconds: 0, timelineEndSeconds: 2 }]
    },
    ...overrides
  };
}

function makeEvent(overrides = {}) {
  return {
    schemaVersion: '1.0.0',
    id: 'sem-1',
    eventType: 'meaningful_pause',
    classification: 'preserve',
    sourceId: 'm1',
    streamId: 'm1:1',
    sourceStartSeconds: 10,
    sourceEndSeconds: 12.5,
    timelineStartSeconds: 10,
    timelineEndSeconds: 12.5,
    timeMappingStatus: 'mapped',
    transcriptRefs: [{ segmentId: 'tr-1', excerpt: 'Hold here' }],
    relatedEvents: [],
    hypotheses: [{ label: 'deliberate', explanation: 'Intentional emphasis pause' }],
    confidence: { level: 'uncalibrated', score: null, basis: 'openai-compatible-uncalibrated' },
    uncertaintyReasons: ['Single-model heuristic'],
    explanation: 'Intentional pause before key takeaway',
    suggestedAction: { actionType: 'preserve', autoApply: false },
    provenance: {
      providerId: 'openai-compatible',
      providerKind: 'local-llm',
      model: 'local-json-model',
      analysisRunId: 'run-12345678',
      analyzedAt: '2027-01-02T00:00:00.000Z',
      inputFingerprint: 'fp-1',
      transcriptLanguageCompatibility: 'english_only_unverified'
    },
    ...overrides
  };
}

test('formatSemanticProviderStatus distinguishes unconfigured, local, cloud consent-required, cloud ready, unavailable, and mock', () => {
  // Unconfigured
  const unconf = formatSemanticProviderStatus(makeStatus({ configuredProviderId: null, providers: [{ ...makeStatus().providers[0], configured: false, ready: false }] }));
  assert.equal(unconf.state, 'not_configured');
  assert.equal(unconf.ready, false);
  assert.equal(unconf.externalDataTransfer, false);
  assert.match(unconf.verificationNotice, /not been verified/i);

  // Ready local
  const local = formatSemanticProviderStatus(makeStatus());
  assert.equal(local.state, 'ready_local');
  assert.equal(local.kindLabel, 'Local LLM');
  assert.equal(local.externalDataTransfer, false);
  assert.match(local.privacyNotice, /no transcript text leaves/i);

  // External cloud without consent -> blocked
  const cloudBlocked = formatSemanticProviderStatus(makeStatus({
    providers: [{
      ...makeStatus().providers[0],
      kind: 'cloud-llm',
      ready: false,
      externalDataTransfer: true,
      externalConsentGranted: false,
      hasApiKey: false,
      missingPrerequisites: ['FRAMEPILOT_SEMANTIC_ALLOW_EXTERNAL=1']
    }]
  }));
  assert.equal(cloudBlocked.state, 'external_consent_required');
  assert.equal(cloudBlocked.requiresExternalConsent, true);
  assert.match(cloudBlocked.privacyNotice, /requires explicit backend consent/i);

  // External cloud with consent -> ready_cloud, still warns transcript leaves machine
  const cloudReady = formatSemanticProviderStatus(makeStatus({
    providers: [{
      ...makeStatus().providers[0],
      kind: 'cloud-llm',
      ready: true,
      externalDataTransfer: true,
      externalConsentGranted: true,
      hasApiKey: true
    }]
  }));
  assert.equal(cloudReady.state, 'ready_cloud');
  assert.equal(cloudReady.externalDataTransfer, true);
  assert.match(cloudReady.privacyNotice, /may leave this machine/i);

  // Mock provider clearly labeled mock/test only
  const mock = formatSemanticProviderStatus(makeStatus({
    configuredProviderId: 'mock',
    providers: [{ ...makeStatus().providers[0], id: 'mock', kind: 'mock', ready: true }]
  }));
  assert.equal(mock.state, 'mock_only');
  assert.equal(mock.isMock, true);
  assert.match(mock.badgeLabel, /Mock/i);
});

test('formatSemanticLifecycleStatus accurately maps all lifecycle states and preserves mock vs real trust', () => {
  const st = makeStatus();

  // Running -> cancel allowed, no fabricated percentage
  const running = formatSemanticLifecycleStatus(st, null, {
    analysisRunId: 'run-abcdef12', projectId: 'p1', providerId: 'openai-compatible', status: 'running', startedAt: 't'
  });
  assert.equal(running.state, 'running');
  assert.equal(running.canCancel, true);
  assert.equal(running.isTrustedRealEvidence, false);
  assert.match(running.actionHint, /no progress percentage/i);

  // Complete real non-mock
  const realEnv = {
    envelopeVersion: '1.0.0', schemaVersion: '1.0.0', projectId: 'p1', analysisRunId: 'run-1',
    status: 'complete', provider: { id: 'openai-compatible', kind: 'local-llm', model: 'm' },
    createdAt: 't', updatedAt: 't', semanticEvents: [makeEvent()]
  };
  const complete = formatSemanticLifecycleStatus(st, {
    schemaVersion: '1.0.0', state: 'current', currentStatus: 'complete', lastValidStatus: 'complete',
    stale: false, staleReason: null, changedComponents: [], current: realEnv, lastValid: realEnv, errors: []
  }, null);
  assert.equal(complete.state, 'complete');
  assert.equal(complete.isTrustedRealEvidence, true);
  assert.equal(complete.isMockEvidence, false);

  // Complete mock -> NOT trusted real evidence
  const mockEnv = { ...realEnv, provider: { id: 'mock', kind: 'mock', model: null, isMock: true } };
  const mockDone = formatSemanticLifecycleStatus(st, {
    schemaVersion: '1.0.0', state: 'current', currentStatus: 'complete', lastValidStatus: null,
    stale: false, staleReason: null, changedComponents: [], current: mockEnv, lastValid: null, errors: []
  }, null);
  assert.equal(mockDone.isTrustedRealEvidence, false);
  assert.equal(mockDone.isMockEvidence, true);
  assert.match(mockDone.label, /Mock/i);

  // Partial preserves lastValid summary
  const partial = formatSemanticLifecycleStatus(st, {
    schemaVersion: '1.0.0', state: 'partial', currentStatus: 'partial', lastValidStatus: 'complete',
    stale: false, staleReason: null, changedComponents: [],
    current: { ...realEnv, status: 'partial', rejectedEvents: [{ index: 1, code: 'BAD', reason: 'invalid' }] },
    lastValid: realEnv, errors: []
  }, null);
  assert.equal(partial.state, 'partial');
  assert.equal(partial.hasLastValid, true);
  assert.equal(partial.isTrustedRealEvidence, false);

  // Stale, failed, corrupt, unsupported_version, invalid
  const stale = formatSemanticLifecycleStatus(st, {
    schemaVersion: '1.0.0', state: 'stale', currentStatus: 'complete', lastValidStatus: 'complete',
    stale: true, staleReason: 'EDL changed', changedComponents: ['edl_mapping_changed'],
    current: realEnv, lastValid: realEnv, errors: []
  }, null);
  assert.equal(stale.state, 'stale');
  assert.equal(stale.isTrustedRealEvidence, false);
  assert.deepEqual(stale.changedComponents, ['edl_mapping_changed']);

  assert.equal(formatSemanticLifecycleStatus(st, { schemaVersion: '1.0.0', state: 'failed', currentStatus: 'failed', lastValidStatus: null, stale: false, staleReason: null, changedComponents: [], current: { ...realEnv, status: 'failed', error: 'timeout' }, lastValid: null, errors: [] }, null).state, 'failed');
  assert.equal(formatSemanticLifecycleStatus(st, { schemaVersion: '1.0.0', state: 'corrupt', currentStatus: null, lastValidStatus: null, stale: false, staleReason: null, changedComponents: [], current: null, lastValid: null, errors: ['bad json'] }, null).state, 'corrupt');
  assert.equal(formatSemanticLifecycleStatus(st, { schemaVersion: '1.0.0', state: 'unsupported_version', currentStatus: null, lastValidStatus: null, stale: false, staleReason: null, changedComponents: [], current: null, lastValid: null, errors: [] }, null).state, 'unsupported');
  assert.equal(formatSemanticLifecycleStatus(st, { schemaVersion: '1.0.0', state: 'invalid', currentStatus: null, lastValidStatus: null, stale: false, staleReason: null, changedComponents: [], current: null, lastValid: null, errors: [] }, null).state, 'invalid');
});

test('canTriggerSemanticRun blocks duplicate runs, unconfigured, consent-blocked, missing/stale transcript, and language mismatch', () => {
  const ready = makeStatus();
  const intel = makeIntel();
  assert.equal(canTriggerSemanticRun(ready, null, intel, false).canRun, true);
  assert.equal(canTriggerSemanticRun(ready, null, intel, true).canRun, false);
  assert.equal(canTriggerSemanticRun(ready, { analysisRunId: 'r', projectId: 'p', providerId: 'x', status: 'running', startedAt: 't' }, intel, false).canRun, false);
  assert.equal(canTriggerSemanticRun(makeStatus({ configuredProviderId: null }), null, intel, false).canRun, false);
  assert.equal(canTriggerSemanticRun(ready, null, null, false).canRun, false);
  assert.equal(canTriggerSemanticRun(ready, null, makeIntel({ stale: true }), false).canRun, false);
  assert.equal(canTriggerSemanticRun(ready, null, makeIntel({
    transcription: { ...intel.transcription, languageCompatibility: { ...intel.transcription.languageCompatibility, status: 'mismatch', warning: 'Hindi on .en model' } }
  }), false).canRun, false);
});

test('formatSemanticEventTimes never fabricates timeline coordinates and formatSemanticConfidenceLabel avoids fake percentages', () => {
  const mapped = formatSemanticEventTimes(makeEvent());
  assert.equal(mapped.hasValidTimelineJump, true);
  assert.equal(mapped.jumpSeconds, 10);
  assert.equal(mapped.sourceLabel, 'src 00:10.00→00:12.50');
  assert.equal(mapped.timelineLabel, 'tl 00:10.00→00:12.50');

  const unmapped = formatSemanticEventTimes(makeEvent({
    timeMappingStatus: 'source_only_unmapped',
    timelineStartSeconds: 99, // even if dirty, must NOT trust when status is source_only_unmapped
    timelineEndSeconds: 100
  }));
  assert.equal(unmapped.hasValidTimelineJump, false);
  assert.equal(unmapped.jumpSeconds, null);
  assert.match(unmapped.timelineLabel, /source only/i);

  const trimmed = formatSemanticEventTimes(makeEvent({
    timeMappingStatus: 'outside_edl_trim',
    timelineStartSeconds: null,
    timelineEndSeconds: null
  }));
  assert.equal(trimmed.hasValidTimelineJump, false);
  assert.match(trimmed.timelineLabel, /outside EDL trim/i);

  // Confidence
  assert.equal(formatSemanticConfidenceLabel({ level: 'uncalibrated', score: null, basis: 'x' }), 'uncalibrated');
  assert.equal(formatSemanticConfidenceLabel({ level: 'uncalibrated', score: 0.9, basis: 'x' }), 'uncalibrated');
  assert.equal(formatSemanticConfidenceLabel({ level: 'high', score: null, basis: 'x' }), 'high (unscored)');
  assert.equal(formatSemanticConfidenceLabel({ level: 'high', score: 0.85, basis: 'calibrated' }), '85% (high)');

  // Filtering and labels
  assert.equal(filterSemanticEvents([makeEvent({ classification: 'preserve' }), makeEvent({ id: '2', classification: 'uncertain' })], 'uncertain').length, 1);
  assert.match(formatSemanticEventTypeLabel('topic_boundary'), /review only/i);
  assert.equal(formatSemanticClassification('preserve').tone, 'ok');
});

test('recommendation semantic badges, upstream semantic summary, and error guidance behave truthfully', () => {
  const badges = summarizeSemanticRecommendationBadges({
    semanticProtection: { blocked: true, code: 'SEMANTIC_PRESERVE_BLOCKED', reason: 'Meaningful pause' },
    semanticProvenance: {
      eventId: 'sem-1', eventType: 'meaningful_pause', classification: 'preserve',
      sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 1, sourceEndSeconds: 3,
      timelineStartSeconds: null, timelineEndSeconds: null, timeMappingStatus: 'source_only_unmapped',
      transcriptRefs: [], relatedEvents: [], hypotheses: [], uncertaintyReasons: [],
      providerId: 'mock', providerKind: 'mock', isMock: true, analysisRunId: 'run-1', inputFingerprint: 'fp'
    }
  });
  assert.ok(badges.some(b => /protected/i.test(b.label)));
  assert.ok(badges.some(b => /Mock semantic/i.test(b.label)));
  assert.ok(badges.some(b => /Source time only/i.test(b.label)));

  assert.match(summarizeUpstreamSemanticStatus({ state: 'current', isMock: true, trusted: false, stale: false }).label, /mock/i);
  assert.match(summarizeUpstreamSemanticStatus({ state: 'current', isMock: false, trusted: true, stale: false, providerKind: 'local-llm', providerId: 'openai-compatible', analysisRunId: '12345678' }).label, /trusted/i);
  assert.match(summarizeUpstreamSemanticStatus({ state: 'stale', isMock: false, trusted: false, stale: true, staleReason: 'EDL changed' }).label, /stale/i);

  assert.match(formatSemanticErrorGuidance({ code: 'AUTH_FAILED', message: 'secret' }), /credentials/i);
  assert.doesNotMatch(formatSemanticErrorGuidance({ code: 'AUTH_FAILED', message: 'sk-LEAK' }), /sk-LEAK/);
  assert.match(formatSemanticErrorGuidance({ code: 'EXTERNAL_CONSENT_REQUIRED', message: 'blocked' }), /ALLOW_EXTERNAL/i);
  assert.match(formatSemanticErrorGuidance({ code: 'UNSUPPORTED_LANGUAGE', message: 'mismatch' }), /multilingual/i);
  assert.match(formatSemanticErrorGuidance({ code: 'STALE_INPUT_DURING_ANALYSIS', message: 'stale' }), /lastValid/i);
});

test('IntelligenceView guards against auto-run, stale project-switch overwrites, and direct semantic event apply', async () => {
  const src = await fs.readFile(path.join(repoRoot, 'app/src/components/IntelligenceView.tsx'), 'utf8');

  // runSemanticAnalysis must only appear inside explicit user handler, never inside useEffect
  const effects = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/g) ?? [];
  for (const fx of effects) {
    assert.equal(fx.includes('runSemanticAnalysis'), false, 'useEffect must never auto-run semantic analysis');
  }

  // Must reset semantic state on project switch and guard async handlers with activeProjectIdRef
  assert.ok(src.includes('semanticReqGenRef.current += 1;'));
  assert.ok(src.includes('setSemanticStatus(null);'));
  assert.ok(src.includes('setSemanticData(null);'));
  assert.ok(src.includes('activeProjectIdRef.current === reqProjectId'));

  // Must communicate autoApply: false / review only and never expose Apply semantic event button
  assert.ok(src.includes('autoApply: false'));
  assert.equal(/Apply semantic event/i.test(src), false);
});
