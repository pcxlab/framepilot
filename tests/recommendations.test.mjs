import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECOMMENDATIONS_FLAG_ENV,
  RECOMMENDATIONS_SCHEMA_VERSION,
  generateRecommendations,
  isRecommendationsEnabled,
  listRecommenders,
  validateRecommendationsDocument
} from '../server/recommendations.mjs';
import { understandProjectContent } from '../server/content-intel.mjs';

test('feature flag defaults to disabled and accepts explicit truthy values', () => {
  assert.equal(isRecommendationsEnabled({}), false);
  assert.equal(isRecommendationsEnabled({ [RECOMMENDATIONS_FLAG_ENV]: '0' }), false);
  assert.equal(isRecommendationsEnabled({ [RECOMMENDATIONS_FLAG_ENV]: '1' }), true);
  assert.equal(isRecommendationsEnabled({ [RECOMMENDATIONS_FLAG_ENV]: 'true' }), true);
});

test('mock recommender is deterministic, enforces no-auto-apply, and never mutates inputs', async () => {
  const project = {
    id: 'p-rec',
    name: 'Rec Test',
    media: [{ id: 'm1', durationSeconds: 20, streams: [{ id: 'v1' }] }],
    edl: { version: 24, edlHash: 'preserve-me', totalDurationSeconds: 20 },
    sync: { status: 'complete', results: {} }
  };
  const understanding = await understandProjectContent({ project, providerId: 'mock' });
  const projSnap = JSON.stringify(project);
  const undSnap = JSON.stringify(understanding);

  const a = await generateRecommendations({ project, understanding, recommenderId: 'mock' });
  const b = await generateRecommendations({ project, understanding, recommenderId: 'mock' });

  assert.equal(a.schemaVersion, RECOMMENDATIONS_SCHEMA_VERSION);
  assert.equal(a.recommender.id, 'mock');
  assert.equal(a.guarantees.noAutoApply, true);
  assert.equal(a.guarantees.readOnly, true);
  assert.equal(a.guarantees.requiresUserApproval, true);
  assert.equal(a.provenance.mockDataIncluded, true);
  assert.equal(validateRecommendationsDocument(a).valid, true);
  assert.deepEqual({ ...a, generatedAt: 'x' }, { ...b, generatedAt: 'x' });

  assert.ok(a.recommendations.length >= 4);
  for (const r of a.recommendations) {
    assert.equal(r.autoApply, false);
    assert.ok(r.rationale.length > 0);
    assert.ok(r.evidence.length > 0);
    assert.equal(r.confidence.level, 'uncalibrated');
    assert.equal(r.confidence.score, null);
  }

  // Strictly immutable
  assert.equal(JSON.stringify(project), projSnap);
  assert.equal(JSON.stringify(understanding), undSnap);
  assert.ok(listRecommenders().some(r => r.id === 'mock'));
});

test('validateRecommendationsDocument rejects autoApply violations, bad confidence scores, and missing evidence', async () => {
  const base = {
    schemaVersion: RECOMMENDATIONS_SCHEMA_VERSION,
    projectId: 'p1',
    recommender: { id: 'custom', kind: 'mock', label: 'Custom' },
    guarantees: { noAutoApply: true, readOnly: true, requiresUserApproval: true },
    recommendations: [
      {
        id: 'r1', category: 'pacing', actionType: 'trim_pause', severity: 'low',
        title: 'Trim', rationale: 'Long pause',
        where: { timelineStartSeconds: 1, timelineEndSeconds: 3, durationSeconds: 2, sourceId: null, streamId: null },
        evidence: [{ type: 'audioEvent', refId: 'a1', detail: '2s pause' }],
        confidence: { level: 'medium', score: 0.65, basis: 'test' },
        autoApply: false
      }
    ]
  };
  assert.equal(validateRecommendationsDocument(base).valid, true);

  // autoApply true rejected
  const autoTrue = structuredClone(base);
  autoTrue.recommendations[0].autoApply = true;
  assert.equal(validateRecommendationsDocument(autoTrue).valid, false);

  // guarantees false rejected
  const badGuar = structuredClone(base);
  badGuar.guarantees.noAutoApply = false;
  assert.equal(validateRecommendationsDocument(badGuar).valid, false);

  // out-of-range confidence rejected
  const badConf = structuredClone(base);
  badConf.recommendations[0].confidence.score = 1.5;
  assert.equal(validateRecommendationsDocument(badConf).valid, false);

  // empty evidence rejected
  const noEv = structuredClone(base);
  noEv.recommendations[0].evidence = [];
  assert.equal(validateRecommendationsDocument(noEv).valid, false);

  // unknown recommender rejected
  await assert.rejects(
    () => generateRecommendations({ project: { id: 'p1' }, recommenderId: 'missing' }),
    err => err.code === 'UNKNOWN_RECOMMENDER'
  );
});

test('generateRecommendations falls back cleanly to read-only FFmpeg intelligence without running FFmpeg', async () => {
  const realIntel = {
    visualAnalysis: {
      events: [
        { id: 'v1', sourceId: 'm1', streamId: 'sv1', type: 'black_frame', sourceStartSeconds: 1, sourceEndSeconds: 2.5, durationSeconds: 1.5, timelineStartSeconds: 1, timelineEndSeconds: 2.5, detectionMethod: 'ffmpeg-blackdetect' }
      ]
    }
  };
  const res = await generateRecommendations({
    project: { id: 'p-intel' },
    intelligence: realIntel,
    recommenderId: 'mock'
  });
  assert.equal(res.recommendations.length, 1);
  assert.equal(res.recommendations[0].actionType, 'review_black');
  assert.equal(res.recommendations[0].severity, 'high');
  assert.equal(res.recommendations[0].autoApply, false);
});
