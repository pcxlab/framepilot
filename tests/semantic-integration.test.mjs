import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeEdlHash } from '../server/edl.mjs';
import {
  detectRepetitionAndRecaps,
  tokenizeSignificant
} from '../server/editing-quality.mjs';
import {
  computeSemanticInputFingerprint,
  createSyntheticSemanticFixtures,
  saveProjectSemanticAnalysis,
  semanticFilePath
} from '../server/semantic-events.mjs';
import {
  resolveTrustedSemanticState,
  runRecommendationEngine
} from '../server/recommendation-engine.mjs';
import {
  applyApprovedProposal,
  approveProposal,
  buildProposedEdl,
  evaluateSemanticTrimProtection
} from '../server/proposed-edl.mjs';

function makeFixtureProject() {
  const edl = {
    schemaVersion: '1.0.0',
    planId: 'plan-8a2',
    projectId: 'proj-8a2',
    version: 2,
    createdAt: '2027-01-01T00:00:00.000Z',
    instruction: 'Test semantic integration',
    output: { width: 1920, height: 1080, frameRate: 30, container: 'mp4', videoCodec: 'libx264', audioCodec: 'aac', audioSampleRate: 48000, audioChannels: 1, audioChannelLayout: 'mono' },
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
  edl.approval = { status: 'approved', version: 2, edlHash: edl.edlHash, decidedAt: '2027-01-01T00:00:00.000Z' };

  return {
    id: 'proj-8a2',
    name: 'Semantic Integration Test',
    media: [{ id: 'm1', name: 'scr.mp4', sizeBytes: 5000, durationSeconds: 80, streams: [{ id: 'm1:0', streamIndex: 0, type: 'video', enabled: true }, { id: 'm1:1', streamIndex: 1, type: 'audio', enabled: true }] }],
    sync: {
      version: 1, status: 'complete', referenceStreamId: 'm1:1',
      results: {
        'm1:1': { streamId: 'm1:1', offsetSeconds: 0, status: 'reference', verificationState: 'reference', manual: false, confidence: 1 },
        'm1:0': { streamId: 'm1:0', offsetSeconds: 0, status: 'synchronized', verificationState: 'inherited_same_source', manual: false, confidence: 1 }
      }
    },
    edl
  };
}

function makeIntel() {
  return {
    status: 'complete',
    stale: false,
    analyzedAt: '2027-01-01T00:00:00.000Z',
    audioSource: { fingerprint: 'fp-a1', streamId: 'm1:1' },
    model: { file: 'ggml-base.en.bin', language: 'en' },
    transcription: {
      status: 'ok',
      segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 0, sourceEndSeconds: 5, timelineStartSeconds: 0, timelineEndSeconds: 5, text: 'Welcome to this synthetic test.' }]
    },
    silence: {
      status: 'ok',
      pauses: [
        { id: 'pause-1', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 48.2, sourceEndSeconds: 50.5, durationSeconds: 2.3, timelineStartSeconds: 48.2, timelineEndSeconds: 50.5 },
        { id: 'pause-free', sourceId: 'm1', streamId: 'm1:1', sourceStartSeconds: 76.0, sourceEndSeconds: 78.5, durationSeconds: 2.5, timelineStartSeconds: 76.0, timelineEndSeconds: 78.5 }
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

/**
 * Converts synthetic fixture into a non-mock `deterministic` provider envelope purely for
 * testing trusted consumption paths (never represents real AI inference).
 */
function makeTrustedSyntheticEnvelope(project, intelligence) {
  const fp = computeSemanticInputFingerprint({ project, intelligence });
  const env = createSyntheticSemanticFixtures({ projectId: project.id, analysisRunId: 'trusted-test-run', inputFingerprint: fp });
  env.provider = { id: 'test-deterministic-adapter', kind: 'deterministic', model: null, isMock: false };
  for (const ev of env.semanticEvents) {
    ev.sourceId = 'm1';
    ev.streamId = 'm1:1';
    ev.provenance.providerId = 'test-deterministic-adapter';
    ev.provenance.providerKind = 'deterministic';
  }
  return env;
}

test('resolveTrustedSemanticState accepts only current complete non-mock envelopes and rejects mock/stale/partial/corrupt', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-8a2-trust-'));
  try {
    const project = makeFixtureProject();
    const intel = makeIntel();
    const fp = computeSemanticInputFingerprint({ project, intelligence: intel });

    // Missing
    const missing = await resolveTrustedSemanticState({ workspaceDir: tmp, project, intelligence: intel });
    assert.equal(missing.trusted, false);
    assert.equal(missing.state, 'missing');

    // Mock-only MUST NOT be trusted
    const mockEnv = createSyntheticSemanticFixtures({ projectId: project.id, inputFingerprint: fp });
    await saveProjectSemanticAnalysis(tmp, project.id, mockEnv);
    const mockState = await resolveTrustedSemanticState({ workspaceDir: tmp, project, intelligence: intel });
    assert.equal(mockState.trusted, false);
    assert.equal(mockState.isMock, true);

    // Partial MUST NOT be trusted
    const partialEnv = makeTrustedSyntheticEnvelope(project, intel);
    partialEnv.status = 'partial';
    await saveProjectSemanticAnalysis(tmp, project.id, partialEnv);
    const partialState = await resolveTrustedSemanticState({ workspaceDir: tmp, project, intelligence: intel });
    assert.equal(partialState.trusted, false);
    assert.equal(partialState.state, 'partial');

    // Complete non-mock matching fingerprint IS trusted
    const trustedEnv = makeTrustedSyntheticEnvelope(project, intel);
    await saveProjectSemanticAnalysis(tmp, project.id, trustedEnv);
    const okState = await resolveTrustedSemanticState({ workspaceDir: tmp, project, intelligence: intel });
    assert.equal(okState.trusted, true);
    assert.equal(okState.events.length, 10);

    // EDL version change invalidates trust immediately
    const changedEdlProj = structuredClone(project);
    changedEdlProj.edl.version = 3;
    const staleState = await resolveTrustedSemanticState({ workspaceDir: tmp, project: changedEdlProj, intelligence: intel });
    assert.equal(staleState.trusted, false);
    assert.equal(staleState.state, 'stale');

    // Corrupt sidecar fails closed safely
    await fs.writeFile(semanticFilePath(tmp, project.id), '{bad-json', 'utf8');
    const corruptState = await resolveTrustedSemanticState({ workspaceDir: tmp, project, intelligence: intel });
    assert.equal(corruptState.trusted, false);
    assert.equal(corruptState.state, 'corrupt');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('runRecommendationEngine maps all 10 trusted semantic event types safely and falls back cleanly when untrusted', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-8a2-recs-'));
  try {
    const project = makeFixtureProject();
    const intel = makeIntel();

    // Without semantic sidecar -> deterministic recommendations still run normally
    const baseDoc = await runRecommendationEngine({ project, intelligence: intel, workspaceDir: tmp, persist: false });
    assert.equal(baseDoc.upstreamStatus.semantic.trusted, false);
    assert.equal(baseDoc.upstreamStatus.semantic.state, 'missing');
    assert.ok(baseDoc.recommendations.some(r => r.actionType === 'trim_pause'));

    // Save trusted envelope -> all 10 event types mapped as review-only with semanticProvenance
    const trustedEnv = makeTrustedSyntheticEnvelope(project, intel);
    await saveProjectSemanticAnalysis(tmp, project.id, trustedEnv);
    const semDoc = await runRecommendationEngine({ project, intelligence: intel, workspaceDir: tmp, persist: false });
    assert.equal(semDoc.upstreamStatus.semantic.trusted, true);

    const semRecs = semDoc.recommendations.filter(r => r.semanticProvenance);
    assert.equal(semRecs.length, 10);
    for (const r of semRecs) {
      assert.equal(r.autoApply, false);
      assert.ok(r.semanticProvenance.eventId);
      assert.equal(r.semanticProvenance.analysisRunId, 'trusted-test-run');
      assert.equal(r.semanticProvenance.isMock, false);
    }

    // Unmapped source-only uncertain event preserves null timeline coords
    const unmappedRec = semRecs.find(r => r.semanticProvenance.eventType === 'uncertain_interpretation');
    assert.equal(unmappedRec.startTime, null);
    assert.equal(unmappedRec.endTime, null);
    assert.equal(unmappedRec.findingKind, 'requires_review');

    // Pause overlapping meaningful_pause (48-50s) is annotated as semantically protected!
    const protectedPause = semDoc.recommendations.find(r => r.actionType === 'trim_pause' && r.startTime === 48.2);
    assert.ok(protectedPause.semanticProtection?.blocked);
    assert.equal(protectedPause.semanticProtection.code, 'SEMANTIC_PRESERVE_BLOCKED');

    // Distant pause (76-78.5s) is NOT blocked by semantic events
    const freePause = semDoc.recommendations.find(r => r.actionType === 'trim_pause' && r.startTime === 76);
    assert.equal(freePause.semanticProtection, undefined);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('trim safety gate enforces semantic preserve, correction, uncertainty, boundary tolerance, stale failure, and apply recheck', async () => {
  const project = makeFixtureProject();
  const intel = makeIntel();
  const trustedEnv = makeTrustedSyntheticEnvelope(project, intel);
  const trustedSem = { state: 'current', currentStatus: 'complete', lastValidStatus: 'complete', stale: false, current: trustedEnv, lastValid: trustedEnv };

  // Overlaps meaningful_pause (48-50s) within 0.05s tolerance -> BLOCKED
  assert.equal(evaluateSemanticTrimProtection({ start: 50.03, end: 52.0, semanticAnalysis: trustedSem }).code, 'SEMANTIC_PRESERVE_BLOCKED');
  // Overlaps mistake_correction (30-35s) -> BLOCKED
  assert.equal(evaluateSemanticTrimProtection({ start: 32.0, end: 34.0, semanticAnalysis: trustedSem }).code, 'SEMANTIC_CORRECTION_PROTECTED');
  // Distant range (76-78.5s) -> ALLOWED
  assert.equal(evaluateSemanticTrimProtection({ start: 76.0, end: 78.5, semanticAnalysis: trustedSem }).blocked, false);
  // Source-only unmapped event (70-74s source) does NOT falsely block timeline range 70-74s
  assert.equal(evaluateSemanticTrimProtection({ start: 70.0, end: 74.0, semanticAnalysis: trustedSem }).blocked, false);
  // Stale semantic evidence fails closed
  assert.equal(evaluateSemanticTrimProtection({ start: 76.0, end: 78.5, semanticAnalysis: { state: 'stale', stale: true } }).code, 'SEMANTIC_EVIDENCE_UNUSABLE');

  const safeRecFree = {
    id: 'rec-free', actionType: 'trim_pause', title: 'Free pause', rationale: 'Dead air',
    where: { timelineStartSeconds: 76.0, timelineEndSeconds: 78.5 },
    safeTrimWindow: { safe: true, trimStartSeconds: 76.0, trimEndSeconds: 78.5, removableSeconds: 2.5, speechOverlap: false, leadingPadSeconds: 0.2, trailingPadSeconds: 0.2, reason: 'safe' },
    deliberatePause: { likelyDeliberate: false, reasons: [] }
  };
  const safeRecProtected = {
    id: 'rec-prot', actionType: 'trim_pause', title: 'Meaningful pause', rationale: 'Dead air?',
    where: { timelineStartSeconds: 48.2, timelineEndSeconds: 50.5 },
    safeTrimWindow: { safe: true, trimStartSeconds: 48.2, trimEndSeconds: 50.5, removableSeconds: 2.3, speechOverlap: false, leadingPadSeconds: 0.2, trailingPadSeconds: 0.2, reason: 'safe' },
    deliberatePause: { likelyDeliberate: false, reasons: [] }
  };

  const prop = buildProposedEdl({
    project,
    baseEdl: project.edl,
    recommendations: [safeRecFree, safeRecProtected],
    approvedRecommendationIds: ['rec-free', 'rec-prot'],
    intelligence: intel,
    semanticAnalysis: trustedSem
  });
  assert.equal(prop.operations.find(o => o.recommendationId === 'rec-free').executionStatus, 'executable');
  assert.equal(prop.operations.find(o => o.recommendationId === 'rec-prot').blockedCode, 'SEMANTIC_PRESERVE_BLOCKED');

  // Approve, then simulate newly stale semantic state before apply -> apply REFUSES
  const approved = approveProposal(prop, { decision: 'approved', currentEdl: project.edl });
  assert.throws(
    () => applyApprovedProposal({ project, proposal: approved, semanticAnalysis: { state: 'stale', stale: true } }),
    err => err.code === 'SEMANTIC_EVIDENCE_UNUSABLE'
  );
});

test('tokenizeSignificant handles English, accented Latin, Devanagari, and Kannada without stripping scripts', () => {
  const en = tokenizeSignificant("The quick brown fox isn't jumping over the fence", { language: 'en' });
  assert.ok(en.includes("isn't"));
  assert.equal(en.includes('the'), false);

  const latin = tokenizeSignificant('Café résumé naïve configuration modèle');
  assert.ok(latin.includes('café'));
  assert.ok(latin.includes('résumé'));
  assert.ok(latin.includes('modèle'));

  const hi = tokenizeSignificant('नमस्ते पैकेज स्थापित करना है');
  assert.ok(hi.includes('नमस्ते'));
  assert.ok(hi.includes('पैकेज'));
  assert.ok(hi.includes('स्थापित'));

  const kn = tokenizeSignificant('ನಮಸ್ಕಾರ ಪ್ಯಾಕೇಜ್ ಸ್ಥಾಪನೆ ಮಾಡಬೇಕು');
  assert.ok(kn.includes('ನಮಸ್ಕಾರ'));
  assert.ok(kn.includes('ಪ್ಯಾಕೇಜ್'));
  assert.ok(kn.includes('ಸ್ಥಾಪನೆ'));
});

test('detectRepetitionAndRecaps maps cross-source captions through canonical EDL timeline and excludes unmapped entries', () => {
  const project = {
    id: 'p-multi',
    edl: {
      totalDurationSeconds: 60,
      segments: [
        {
          id: 'seg-a', timelineIn: 0, timelineOut: 20,
          video: { mediaId: 'mA', streamId: 'mA:0', sourceIn: 0, sourceOut: 20, offsetSeconds: 0 },
          audio: { mediaId: 'mA', streamId: 'mA:1', sourceIn: 0, sourceOut: 20, offsetSeconds: 0, muted: false }
        },
        {
          id: 'seg-b', timelineIn: 20, timelineOut: 40,
          video: { mediaId: 'mB', streamId: 'mB:0', sourceIn: 5, sourceOut: 25, offsetSeconds: 15 },
          audio: { mediaId: 'mB', streamId: 'mB:1', sourceIn: 5, sourceOut: 25, offsetSeconds: 15, muted: false }
        }
      ]
    }
  };

  const findings = detectRepetitionAndRecaps([
    { id: 'c1', sourceId: 'mA', streamId: 'mA:1', sourceStartSeconds: 2, sourceEndSeconds: 6, text: 'Configure database connection string password securely' },
    { id: 'c2', sourceId: 'mB', streamId: 'mB:1', sourceStartSeconds: 10, sourceEndSeconds: 14, text: 'Configure database connection string password securely' },
    { id: 'c3', sourceId: 'mUnknown', streamId: 'mUnknown:1', sourceStartSeconds: 10, sourceEndSeconds: 14, text: 'Configure database connection string password securely' }
  ], { project, minJaccard: 0.6 });

  // c2 maps via seg-b (sourceIn 5 -> timelineIn 20 => source 10..14 -> timeline 25..29); c3 excluded (unmapped)
  assert.equal(findings.length, 1);
  assert.equal(findings[0].timelineStartSeconds, 25);
  assert.equal(findings[0].timelineEndSeconds, 29);
  assert.equal(findings[0].sourceStartSeconds, 10);
  assert.equal(findings[0].priorStartSeconds, 2);
});
