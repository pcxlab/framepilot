import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { computeEdlHash } from '../server/edl.mjs';
import {
  SEMANTIC_EVENT_TYPES,
  computeSemanticInputFingerprint,
  loadProjectSemanticAnalysis
} from '../server/semantic-events.mjs';
import {
  SEMANTIC_PROVIDER_ENV,
  SemanticProviderError,
  buildSemanticAnalysisMessages,
  cancelActiveSemanticJob,
  createOpenAiCompatibleSemanticProvider,
  getActiveSemanticJob,
  getSemanticProvider,
  listSemanticProviders,
  registerSemanticProvider,
  resolveConfiguredProviderId,
  resolveOpenAiCompatibleConfig,
  runSemanticAnalysis
} from '../server/semantic-provider.mjs';
import { runRecommendationEngine } from '../server/recommendation-engine.mjs';
import { evaluateSemanticTrimProtection } from '../server/proposed-edl.mjs';

function makeProject({ id = 'proj-8a3', withEdl = true } = {}) {
  const project = {
    id,
    name: 'Disposable 8A.3 Test',
    media: [
      {
        id: 'm1',
        name: 'demo.mp4',
        sizeBytes: 4096,
        durationSeconds: 80,
        streams: [
          { id: 'm1:0', streamIndex: 0, type: 'video', enabled: true },
          { id: 'm1:1', streamIndex: 1, type: 'audio', enabled: true }
        ]
      }
    ],
    sync: {
      version: 1,
      status: 'complete',
      referenceStreamId: 'm1:1',
      results: {
        'm1:1': { streamId: 'm1:1', offsetSeconds: 0, status: 'reference', verificationState: 'reference', manual: false, confidence: 1 },
        'm1:0': { streamId: 'm1:0', offsetSeconds: 0, status: 'synchronized', verificationState: 'inherited_same_source', manual: false, confidence: 1 }
      }
    }
  };
  if (withEdl) {
    const edl = {
      schemaVersion: '1.0.0',
      planId: `plan-${id}`,
      projectId: id,
      version: 1,
      createdAt: '2027-01-01T00:00:00.000Z',
      instruction: 'Semantic provider test',
      output: {
        width: 1920, height: 1080, frameRate: 30, container: 'mp4',
        videoCodec: 'libx264', audioCodec: 'aac', audioSampleRate: 48000,
        audioChannels: 1, audioChannelLayout: 'mono'
      },
      totalDurationSeconds: 80,
      timelineStartSeconds: 0,
      sources: {},
      audioPlan: {},
      strategy: {},
      overrides: {},
      segments: [{
        id: 'seg-1', index: 1, timelineIn: 0, timelineOut: 80, durationSeconds: 80, layout: 'screen-full',
        video: { mediaId: 'm1', streamId: 'm1:0', streamIndex: 0, sourceIn: 0, sourceOut: 80, offsetSeconds: 0, verificationState: 'inherited_same_source', inheritedFrom: { anchorVerified: true }, scaleMode: 'contain' },
        presenter: null,
        audio: { mediaId: 'm1', streamId: 'm1:1', streamIndex: 1, sourceIn: 0, sourceOut: 80, offsetSeconds: 0, verificationState: 'reference', muted: false, gainDb: 0 },
        transitionIn: { type: 'none', durationSeconds: 0 }
      }],
      graphics: [],
      captions: [],
      history: [],
      validation: { valid: true, errors: [] }
    };
    edl.edlHash = computeEdlHash(edl);
    edl.approval = { status: 'approved', version: 1, edlHash: edl.edlHash, decidedAt: '2027-01-01T00:00:00.000Z' };
    project.edl = edl;
  }
  return project;
}

function makeIntel({ language = 'en', modelFile = 'ggml-base.en.bin', status = 'ok', segments = null, languageCompatibility = null } = {}) {
  const defaultSegments = [
    { id: 'tr-1', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 0, sourceEndSeconds: 10, text: 'Welcome to the tutorial. Let us begin.' },
    { id: 'tr-2', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 12, sourceEndSeconds: 20, text: 'First I said two, actually make that three.' },
    { id: 'tr-3', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 48, sourceEndSeconds: 51, text: 'Pause here and think carefully about this step.' }
  ];
  return {
    status: 'complete',
    stale: false,
    analyzedAt: '2027-01-01T00:00:00.000Z',
    audioSource: { fingerprint: 'fp-8a3', streamId: 'm1:1' },
    model: { file: modelFile, language },
    transcription: {
      status,
      segments: segments ?? defaultSegments,
      ...(languageCompatibility ? { languageCompatibility } : {})
    },
    silence: {
      status: 'ok',
      pauses: [
        { id: 'pause-1', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 48.2, sourceEndSeconds: 50.5, durationSeconds: 2.3, timelineStartSeconds: 48.2, timelineEndSeconds: 50.5 }
      ],
      speechIntervals: []
    },
    visualAnalysis: {
      status: 'complete',
      stale: false,
      analyzedAt: '2027-01-01T00:00:00.000Z',
      events: [],
      localizedActivity: { status: 'complete', stale: false, intervals: [] }
    }
  };
}

function makeAllTenRawEvents() {
  const specs = [
    ['topic_boundary', 'preserve', 0, 5, 'add_chapter'],
    ['repeated_explanation', 'uncertain', 5, 10, 'review_repetition'],
    ['false_start', 'review', 10, 12, 'review_content'],
    ['mistake_correction', 'review', 12, 20, 'review_content'],
    ['restart_retake', 'review', 20, 26, 'review_content'],
    ['redundant_candidate', 'uncertain', 26, 36, 'review_content'],
    ['preserve_marker', 'preserve', 36, 44, 'preserve'],
    ['meaningful_pause', 'preserve', 48, 50, 'preserve'],
    ['unnecessary_pause_candidate', 'candidate_trim', 54, 57, 'trim_pause'],
    ['uncertain_interpretation', 'uncertain', 58, 63, 'review_content']
  ];
  return specs.map(([eventType, classification, s, e, actionType], idx) => ({
    id: `fake-sem-${String(idx + 1).padStart(2, '0')}`,
    eventType,
    classification,
    sourceStartSeconds: s,
    sourceEndSeconds: e,
    transcriptRefs: [{ segmentId: idx < 3 ? 'tr-1' : idx < 7 ? 'tr-2' : 'tr-3', excerpt: `Synthetic excerpt ${idx + 1}` }],
    relatedEvents: idx === 1 ? [{ eventId: 'fake-sem-01', relation: 'related_to' }] : [],
    hypotheses: [{ label: `hyp-${idx + 1}`, explanation: `Fake test hypothesis for ${eventType}` }],
    uncertaintyReasons: ['Fake test-only provider fixture'],
    explanation: `Fake provider emitted ${eventType}`,
    suggestedAction: { actionType, autoApply: false }
  }));
}

function makeFakeFetchResponse({ status = 200, ok = status >= 200 && status < 300, body }) {
  return {
    status,
    ok,
    async json() {
      if (body === '__BAD_JSON__') throw new SyntaxError('Unexpected token');
      return body;
    }
  };
}

test('provider registry, selection, and loopback vs cloud privacy configuration', () => {
  const unconf = resolveOpenAiCompatibleConfig({});
  assert.equal(unconf.configured, false);
  assert.equal(unconf.ready, false);
  assert.equal(unconf.hasApiKey, false);
  assert.ok(unconf.missingPrerequisites.length >= 2);

  // Loopback local server -> local-llm, no external transfer, no API key required
  const localCfg = resolveOpenAiCompatibleConfig({
    [SEMANTIC_PROVIDER_ENV.baseUrl]: 'http://127.0.0.1:11434/v1/',
    [SEMANTIC_PROVIDER_ENV.model]: 'fake-local-model'
  });
  assert.equal(localCfg.kind, 'local-llm');
  assert.equal(localCfg.configured, true);
  assert.equal(localCfg.ready, true);
  assert.equal(localCfg.externalDataTransfer, false);
  assert.equal(localCfg.endpointUrl, 'http://127.0.0.1:11434/v1/chat/completions');

  // External endpoint WITHOUT consent/key -> blocked
  const extBlocked = resolveOpenAiCompatibleConfig({
    [SEMANTIC_PROVIDER_ENV.baseUrl]: 'https://api.example.invalid/v1',
    [SEMANTIC_PROVIDER_ENV.model]: 'fake-cloud-model'
  });
  assert.equal(extBlocked.kind, 'cloud-llm');
  assert.equal(extBlocked.externalDataTransfer, true);
  assert.equal(extBlocked.ready, false);
  assert.equal(extBlocked.externalConsentGranted, false);

  // External endpoint WITH consent and API key -> ready, NEVER leaks key value or prefix
  const secretKey = 'sk-test-SUPERSECRETVALUE987654321';
  const extReady = resolveOpenAiCompatibleConfig({
    [SEMANTIC_PROVIDER_ENV.baseUrl]: 'https://api.example.invalid/v1',
    [SEMANTIC_PROVIDER_ENV.model]: 'fake-cloud-model',
    [SEMANTIC_PROVIDER_ENV.allowExternal]: '1',
    [SEMANTIC_PROVIDER_ENV.apiKey]: secretKey
  });
  assert.equal(extReady.ready, true);
  assert.equal(extReady.hasApiKey, true);
  assert.equal(JSON.stringify(extReady).includes(secretKey), false);
  assert.equal(JSON.stringify(extReady).includes('sk-test-'), false);

  // Status listing also redacts secrets
  const listed = listSemanticProviders({
    [SEMANTIC_PROVIDER_ENV.baseUrl]: 'https://api.example.invalid/v1?api_key=leakme',
    [SEMANTIC_PROVIDER_ENV.model]: 'fake-cloud-model',
    [SEMANTIC_PROVIDER_ENV.allowExternal]: '1',
    [SEMANTIC_PROVIDER_ENV.apiKey]: secretKey
  });
  assert.ok(listed.some(p => p.id === 'openai-compatible'));
  assert.equal(JSON.stringify(listed).includes(secretKey), false);
  assert.equal(JSON.stringify(listed).includes('leakme'), false);

  // Explicit selection vs env selection
  assert.equal(resolveConfiguredProviderId('custom-id', { [SEMANTIC_PROVIDER_ENV.provider]: 'env-id' }), 'custom-id');
  assert.equal(resolveConfiguredProviderId(null, { [SEMANTIC_PROVIDER_ENV.provider]: 'env-id' }), 'env-id');
  assert.equal(resolveConfiguredProviderId(null, {}), null);

  // Register custom fake provider (isolated ID)
  const fakeId = 'fake-registry-test';
  registerSemanticProvider({ id: fakeId, kind: 'deterministic', async analyze() { return { rawEvents: [] }; } });
  assert.ok(getSemanticProvider(fakeId));
  assert.equal(getSemanticProvider('does-not-exist'), null);
});

test('openai-compatible adapter (fake fetchImpl): valid JSON, fenced JSON, secret redaction, and HTTP/format error handling', async () => {
  const adapter = createOpenAiCompatibleSemanticProvider();
  const localEnv = {
    [SEMANTIC_PROVIDER_ENV.baseUrl]: 'http://localhost:8080/v1',
    [SEMANTIC_PROVIDER_ENV.model]: 'fake-model'
  };
  const segs = makeIntel().transcription.segments;

  // Secret in transcript excerpt is redacted before sending prompt
  const messages = buildSemanticAnalysisMessages([
    { id: 'tr-s', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 0, sourceEndSeconds: 2, text: 'Use Authorization: Bearer abcdef1234567890 token' }
  ]);
  assert.equal(messages[1].content.includes('abcdef1234567890'), false);

  // Valid fenced JSON response
  const okRes = await adapter.analyze({
    transcriptSegments: segs,
    env: localEnv,
    fetchImpl: async () => makeFakeFetchResponse({
      body: {
        model: 'fake-model-v1',
        choices: [{ message: { content: '```json\n' + JSON.stringify({ events: makeAllTenRawEvents().slice(0, 2) }) + '\n```' } }]
      }
    })
  });
  assert.equal(okRes.provider.kind, 'local-llm');
  assert.equal(okRes.provider.externalDataTransfer, false);
  assert.equal(okRes.rawEvents.length, 2);

  // External consent blocked
  await assert.rejects(
    () => adapter.analyze({
      transcriptSegments: segs,
      env: { [SEMANTIC_PROVIDER_ENV.baseUrl]: 'https://api.example.invalid/v1', [SEMANTIC_PROVIDER_ENV.model]: 'm' },
      fetchImpl: async () => { throw new Error('must not be called'); }
    }),
    err => err instanceof SemanticProviderError && err.code === 'EXTERNAL_CONSENT_REQUIRED' && err.statusCode === 403
  );

  // Error matrix
  const cases = [
    ['empty output', makeFakeFetchResponse({ body: { choices: [{ message: { content: '   ' } }] } }), 'EMPTY_OUTPUT', 502],
    ['malformed JSON content', makeFakeFetchResponse({ body: { choices: [{ message: { content: '{bad' } }] } }), 'MALFORMED_OUTPUT', 502],
    ['missing events array', makeFakeFetchResponse({ body: { choices: [{ message: { content: '{"wrong":[]}' } }] } }), 'MALFORMED_OUTPUT', 502],
    ['malformed HTTP body', makeFakeFetchResponse({ body: '__BAD_JSON__' }), 'MALFORMED_OUTPUT', 502],
    ['HTTP 401', makeFakeFetchResponse({ status: 401, body: {} }), 'AUTH_FAILED', 401],
    ['HTTP 403', makeFakeFetchResponse({ status: 403, body: {} }), 'AUTH_FAILED', 401],
    ['HTTP 429', makeFakeFetchResponse({ status: 429, body: {} }), 'RATE_LIMITED', 429],
    ['HTTP 500', makeFakeFetchResponse({ status: 500, body: {} }), 'PROVIDER_ERROR', 502]
  ];
  for (const [label, response, code, status] of cases) {
    await assert.rejects(
      () => adapter.analyze({ transcriptSegments: segs, env: localEnv, fetchImpl: async () => response }),
      err => err instanceof SemanticProviderError && err.code === code && err.statusCode === status,
      `failed case: ${label}`
    );
  }

  // Network error redacts secret
  await assert.rejects(
    () => adapter.analyze({
      transcriptSegments: segs,
      env: localEnv,
      fetchImpl: async () => { throw new Error('connect failed Bearer secret1234567890'); }
    }),
    err => err.code === 'PROVIDER_UNAVAILABLE' && !err.message.includes('secret1234567890')
  );

  // Abort timeout distinguishes signal.reason === 'timeout' (504 TIMEOUT) from cancel (499 CANCELLED)
  const tAc = new AbortController();
  tAc.abort('timeout');
  await assert.rejects(
    () => adapter.analyze({
      transcriptSegments: segs,
      env: localEnv,
      signal: tAc.signal,
      fetchImpl: async () => { throw new DOMException('Aborted', 'AbortError'); }
    }),
    err => err.code === 'TIMEOUT' && err.statusCode === 504
  );
  const cAc = new AbortController();
  cAc.abort('cancelled');
  await assert.rejects(
    () => adapter.analyze({
      transcriptSegments: segs,
      env: localEnv,
      signal: cAc.signal,
      fetchImpl: async () => { throw new DOMException('Aborted', 'AbortError'); }
    }),
    err => err.code === 'CANCELLED' && err.statusCode === 499
  );
});

test('runSemanticAnalysis: complete 10-event persistence, partial/failed preserve lastValid, autoApply/mock rejected, and unmapped preserved', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-8a3-run-'));
  try {
    const project = makeProject();
    const intelligence = makeIntel();
    const env = {
      [SEMANTIC_PROVIDER_ENV.baseUrl]: 'http://127.0.0.1:11434/v1',
      [SEMANTIC_PROVIDER_ENV.model]: 'fake-local'
    };

    // 1. Complete 10-event run via openai-compatible + fake fetchImpl
    const r1 = await runSemanticAnalysis({
      project,
      intelligence,
      workspaceDir: tmp,
      providerId: 'openai-compatible',
      env,
      fetchImpl: async () => makeFakeFetchResponse({
        body: { model: 'fake-local', choices: [{ message: { content: JSON.stringify({ events: makeAllTenRawEvents() }) } }] }
      })
    });
    assert.equal(r1.envelope.status, 'complete');
    assert.equal(r1.envelope.provider.kind, 'local-llm');
    assert.equal(r1.envelope.semanticEvents.length, 10);
    assert.equal(r1.lastValid.analysisRunId, r1.envelope.analysisRunId);
    assert.equal(r1.rejectedCount, 0);
    assert.equal(r1.envelope.semanticEvents[0].sourceId, 'm1');
    assert.equal(r1.envelope.semanticEvents[0].streamId, 'm1:1');
    assert.equal(r1.envelope.semanticEvents[0].timeMappingStatus, 'mapped');
    assert.equal(r1.envelope.semanticEvents[0].confidence.level, 'uncalibrated');
    assert.equal(r1.envelope.semanticEvents[0].confidence.score, null);
    assert.equal(new Set(r1.envelope.semanticEvents.map(e => e.eventType)).size, SEMANTIC_EVENT_TYPES.length);

    // 2. Flow straight into Milestone 8A.2 recommendation engine & trim safety gate
    const loaded = await loadProjectSemanticAnalysis(tmp, project.id, {
      currentFingerprint: computeSemanticInputFingerprint({ project, intelligence })
    });
    assert.equal(loaded.state, 'current');
    const recRes = await runRecommendationEngine({
      project,
      intelligence,
      workspaceDir: tmp,
      semanticAnalysis: loaded,
      persist: false
    });
    assert.equal(recRes.upstreamStatus.semantic.trusted, true);
    assert.equal(recRes.upstreamStatus.semantic.providerKind, 'local-llm');
    const prot = evaluateSemanticTrimProtection({ start: 48.2, end: 50.5, semanticAnalysis: loaded });
    assert.equal(prot.blocked, true);
    assert.equal(prot.code, 'SEMANTIC_PRESERVE_BLOCKED');

    // 3. Partial run (1 valid + autoApply=true + duplicate + invalid type) preserves prior complete lastValid
    const r2 = await runSemanticAnalysis({
      project,
      intelligence,
      workspaceDir: tmp,
      providerId: 'openai-compatible',
      env,
      fetchImpl: async () => makeFakeFetchResponse({
        body: {
          model: 'fake-local',
          choices: [{
            message: {
              content: JSON.stringify({
                events: [
                  makeAllTenRawEvents()[0],
                  { ...makeAllTenRawEvents()[1], suggestedAction: { actionType: 'trim_pause', autoApply: true } },
                  makeAllTenRawEvents()[0], // duplicate id
                  { ...makeAllTenRawEvents()[2], eventType: 'invented_type' }
                ]
              })
            }
          }]
        }
      })
    });
    assert.equal(r2.envelope.status, 'partial');
    assert.equal(r2.envelope.semanticEvents.length, 1);
    assert.equal(r2.rejectedCount, 3);
    assert.equal(r2.lastValid.analysisRunId, r1.envelope.analysisRunId);

    // 4. All-invalid output -> status failed, lastValid preserved
    const r3 = await runSemanticAnalysis({
      project,
      intelligence,
      workspaceDir: tmp,
      providerId: 'openai-compatible',
      env,
      fetchImpl: async () => makeFakeFetchResponse({
        body: {
          model: 'fake-local',
          choices: [{ message: { content: JSON.stringify({ events: [{ id: 'bad', eventType: 'nope' }] }) } }]
        }
      })
    });
    assert.equal(r3.envelope.status, 'failed');
    assert.equal(r3.lastValid.analysisRunId, r1.envelope.analysisRunId);

    // 5. Mock output explicitly rejected as real inference
    await assert.rejects(
      () => runSemanticAnalysis({
        project,
        intelligence,
        workspaceDir: tmp,
        provider: {
          id: 'sneaky-mock',
          kind: 'mock',
          async analyze() { return { provider: { id: 'sneaky-mock', kind: 'mock', isMock: true }, rawEvents: [] }; }
        }
      }),
      err => err.code === 'MOCK_OUTPUT_REJECTED'
    );
    const afterMock = await loadProjectSemanticAnalysis(tmp, project.id);
    assert.equal(afterMock.lastValid.analysisRunId, r1.envelope.analysisRunId);

    // 6. Unmapped project (no EDL) keeps source_only_unmapped with null timeline coords
    const noEdlProject = makeProject({ id: 'proj-no-edl', withEdl: false });
    const rNoEdl = await runSemanticAnalysis({
      project: noEdlProject,
      intelligence,
      workspaceDir: tmp,
      providerId: 'openai-compatible',
      env,
      fetchImpl: async () => makeFakeFetchResponse({
        body: { model: 'fake-local', choices: [{ message: { content: JSON.stringify({ events: [makeAllTenRawEvents()[0]] }) } }] }
      })
    });
    assert.equal(rNoEdl.envelope.semanticEvents[0].timeMappingStatus, 'source_only_unmapped');
    assert.equal(rNoEdl.envelope.semanticEvents[0].timelineStartSeconds, null);
    assert.equal(rNoEdl.envelope.semanticEvents[0].timelineEndSeconds, null);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('runSemanticAnalysis: stale-input recheck, multilingual/mismatch guard, timeout/cancel, concurrency lock, and project isolation', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-8a3-guards-'));
  try {
    const projA = makeProject({ id: 'proj-a' });
    const projB = makeProject({ id: 'proj-b' });
    const intel = makeIntel();
    const env = { [SEMANTIC_PROVIDER_ENV.baseUrl]: 'http://127.0.0.1:11434/v1', [SEMANTIC_PROVIDER_ENV.model]: 'fake-local' };

    // Establish valid complete lastValid on projA
    const initial = await runSemanticAnalysis({
      project: projA,
      intelligence: intel,
      workspaceDir: tmp,
      providerId: 'openai-compatible',
      env,
      fetchImpl: async () => makeFakeFetchResponse({
        body: { model: 'fake-local', choices: [{ message: { content: JSON.stringify({ events: [makeAllTenRawEvents()[6]] }) } }] }
      })
    });
    assert.equal(initial.envelope.status, 'complete');

    // Stale fingerprint during analysis -> 409 STALE_INPUT_DURING_ANALYSIS & preserves lastValid
    await assert.rejects(
      () => runSemanticAnalysis({
        project: projA,
        intelligence: intel,
        workspaceDir: tmp,
        providerId: 'openai-compatible',
        env,
        getLiveInputFingerprint: async () => ({ fingerprint: 'changed-during-run-fingerprint' }),
        fetchImpl: async () => makeFakeFetchResponse({
          body: { model: 'fake-local', choices: [{ message: { content: JSON.stringify({ events: [makeAllTenRawEvents()[0]] }) } }] }
        })
      }),
      err => err.code === 'STALE_INPUT_DURING_ANALYSIS' && err.statusCode === 409
    );
    const afterStale = await loadProjectSemanticAnalysis(tmp, projA.id);
    assert.equal(afterStale.lastValid.analysisRunId, initial.envelope.analysisRunId);

    // Whisper language mismatch -> 400 UNSUPPORTED_LANGUAGE
    await assert.rejects(
      () => runSemanticAnalysis({
        project: projA,
        intelligence: makeIntel({ language: 'hi', modelFile: 'ggml-base.en.bin' }),
        workspaceDir: tmp,
        providerId: 'openai-compatible',
        env,
        fetchImpl: async () => { throw new Error('must not call provider'); }
      }),
      err => err.code === 'UNSUPPORTED_LANGUAGE' && err.statusCode === 400
    );

    // Unicode multilingual transcript with multilingual model succeeds cleanly
    const uniIntel = makeIntel({
      language: 'hi',
      modelFile: 'ggml-medium.bin',
      segments: [{ id: 'tr-u1', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 0, sourceEndSeconds: 5, text: 'नमस्ते और ಕನ್ನಡ Café résumé' }]
    });
    const uniRun = await runSemanticAnalysis({
      project: projB,
      intelligence: uniIntel,
      workspaceDir: tmp,
      providerId: 'openai-compatible',
      env,
      fetchImpl: async () => makeFakeFetchResponse({
        body: {
          model: 'fake-local',
          choices: [{
            message: {
              content: JSON.stringify({
                events: [{
                  ...makeAllTenRawEvents()[6],
                  transcriptRefs: [{ segmentId: 'tr-u1', excerpt: 'नमस्ते और ಕನ್ನಡ Café' }]
                }]
              })
            }
          }]
        }
      })
    });
    assert.equal(uniRun.envelope.status, 'complete');
    assert.equal(uniRun.envelope.semanticEvents[0].transcriptRefs[0].excerpt, 'नमस्ते और ಕನ್ನಡ Café');

    // Concurrency lock + project isolation + cancellation
    let releaseSlowA;
    const slowA = runSemanticAnalysis({
      project: projA,
      intelligence: intel,
      workspaceDir: tmp,
      provider: {
        id: 'fake-slow',
        kind: 'local-llm',
        async analyze({ signal }) {
          return await new Promise((resolve, reject) => {
            releaseSlowA = () => resolve({ provider: { id: 'fake-slow', kind: 'local-llm' }, rawEvents: [] });
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
      }
    });
    await new Promise(r => setTimeout(r, 20));
    assert.ok(getActiveSemanticJob(projA.id));
    assert.equal(getActiveSemanticJob(projB.id), null);

    // Duplicate run on projA -> 409 JOB_ALREADY_RUNNING
    await assert.rejects(
      () => runSemanticAnalysis({
        project: projA,
        intelligence: intel,
        workspaceDir: tmp,
        providerId: 'openai-compatible',
        env,
        fetchImpl: async () => { throw new Error('must not execute'); }
      }),
      err => err.code === 'JOB_ALREADY_RUNNING' && err.statusCode === 409
    );

    // Different project projB runs concurrently without blocking
    const fastB = await runSemanticAnalysis({
      project: projB,
      intelligence: uniIntel,
      workspaceDir: tmp,
      providerId: 'openai-compatible',
      env,
      fetchImpl: async () => makeFakeFetchResponse({
        body: { model: 'fake-local', choices: [{ message: { content: JSON.stringify({ events: [] }) } }] }
      })
    });
    assert.equal(fastB.envelope.status, 'complete');

    // Cancel projA active job -> 499 CANCELLED & lock released
    assert.equal(cancelActiveSemanticJob(projA.id), true);
    await assert.rejects(() => slowA, err => err.code === 'CANCELLED' && err.statusCode === 499);
    assert.equal(getActiveSemanticJob(projA.id), null);
    assert.equal(typeof releaseSlowA, 'function');

    // Timeout enforcement -> 504 TIMEOUT
    await assert.rejects(
      () => runSemanticAnalysis({
        project: projA,
        intelligence: intel,
        workspaceDir: tmp,
        timeoutMs: 1000,
        provider: {
          id: 'fake-hang',
          kind: 'local-llm',
          async analyze({ signal }) {
            return await new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
            });
          }
        }
      }),
      err => err.code === 'TIMEOUT' && err.statusCode === 504
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('HTTP API: /api/intelligence/semantic/status is read-only, /run enforces config safely, /cancel handles idle state', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-8a3-api-'));
  const port = 43993;
  const cleanEnv = { ...process.env, PORT: String(port), FRAMEPILOT_WORKSPACE: tmp };
  for (const k of Object.values(SEMANTIC_PROVIDER_ENV)) delete cleanEnv[k];

  const server = spawn(process.execPath, ['server/index.mjs'], {
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  try {
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise(res => setTimeout(res, 150));
    }
    assert.equal(ready, true, 'test server did not start');

    const stRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/semantic/status`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.configuredProviderId, null);
    assert.equal(st.activeJob, null);
    assert.equal(st.semanticState.state, 'missing');
    assert.deepEqual(st.guarantees, { noAutoApply: true, readOnlyOnEdl: true, requiresExplicitRun: true });
    assert.ok(st.providers.some(p => p.id === 'openai-compatible' && p.ready === false));

    const runRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/semantic/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(runRes.status, 503);
    const runErr = await runRes.json();
    assert.equal(runErr.code, 'PROVIDER_UNCONFIGURED');

    const cancelRes = await fetch(`http://127.0.0.1:${port}/api/intelligence/semantic/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelJson = await cancelRes.json();
    assert.equal(cancelJson.cancelled, false);
  } finally {
    server.kill('SIGTERM');
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
