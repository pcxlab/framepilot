import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROPOSED_EDL_SCHEMA_VERSION,
  applyApprovedProposal,
  approveProposal,
  assessVisualActivityDuringSilence,
  buildProposedEdl,
  computeEdlDiff,
  computeProposalKey,
  evaluateProposalStaleness,
  validateProposedEdlDocument
} from '../server/proposed-edl.mjs';
import { convertRecommendationsToProposedEdl } from '../server/recommendation-engine.mjs';
import { assessWhisperLanguageCompatibility } from '../server/audio-intel.mjs';
import { computeEdlHash, validateEdl } from '../server/edl.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function makeBaseEdl() {
  const edl = {
    schemaVersion: '1.0.0',
    planId: 'base-plan',
    projectId: 'proj-1',
    projectName: 'Demo',
    version: 23,
    createdAt: '2027-01-01T00:00:00.000Z',
    instruction: '',
    output: { width: 1920, height: 1080, frameRate: 30 },
    totalDurationSeconds: 60,
    timelineStartSeconds: 0,
    sources: {},
    audioPlan: { continuous: true },
    strategy: { summary: 'Base' },
    overrides: {},
    segments: [
      {
        id: 'seg-1', timelineIn: 0, timelineOut: 60, durationSeconds: 60, layout: 'screen-full',
        video: { mediaId: 'm1', streamId: 'v1', streamIndex: 0, sourceIn: 0, sourceOut: 60, sourceDurationSeconds: 60 },
        presenter: null,
        audio: { mediaId: 'm1', streamId: 'a1', streamIndex: 1, sourceIn: 0, sourceOut: 60, sourceDurationSeconds: 60, muted: false },
        transitionIn: { type: 'none', durationSeconds: 0 }
      }
    ],
    warnings: [],
    unresolvedDecisions: [],
    approval: { status: 'approved', version: 23, edlHash: '', decidedAt: '2027-01-01T00:00:00.000Z', note: null }
  };
  edl.edlHash = computeEdlHash(edl);
  edl.approval.edlHash = edl.edlHash;
  edl.validation = validateEdl(edl);
  return edl;
}

test('buildProposedEdl applies ONLY explicitly approved recommendations, computes diff, and never mutates base EDL', () => {
  const base = makeBaseEdl();
  const baseSnap = JSON.stringify(base);

  const recs = [
    {
      id: 'rec-approved-callout',
      actionType: 'add_callout',
      title: 'Key Step',
      rationale: 'Highlights setup step.',
      where: { timelineStartSeconds: 5, timelineEndSeconds: 9 }
    },
    {
      id: 'rec-unapproved-highlight',
      actionType: 'add_highlight',
      title: 'Skip Me',
      rationale: 'Not approved by user.',
      where: { timelineStartSeconds: 10, timelineEndSeconds: 14 }
    },
    {
      id: 'rec-approved-pause',
      actionType: 'trim_pause',
      title: 'Tighten 2s pause',
      rationale: 'Long silence slows pacing.',
      where: { timelineStartSeconds: 20, timelineEndSeconds: 22 }
    }
  ];

  const proposal = buildProposedEdl({
    project: { id: 'proj-1' },
    baseEdl: base,
    recommendations: recs,
    approvedRecommendationIds: ['rec-approved-callout', 'rec-approved-pause']
  });

  // Base EDL strictly immutable
  assert.equal(JSON.stringify(base), baseSnap);

  // Strict schema & no-auto-apply guarantees
  assert.equal(proposal.schemaVersion, PROPOSED_EDL_SCHEMA_VERSION);
  assert.equal(proposal.status, 'pending_approval');
  assert.equal(proposal.guarantees.noAutoApply, true);
  assert.equal(proposal.guarantees.readOnlyOnBaseEdl, true);
  assert.equal(proposal.guarantees.requiresExplicitApproval, true);
  assert.equal(proposal.guarantees.baseEdlModified, false);
  assert.equal(proposal.proposedEdl.approval.status, 'pending');
  assert.equal(proposal.proposedEdl.version, 24);
  assert.notEqual(proposal.proposedEdl.edlHash, base.edlHash);
  assert.equal(proposal.validation.valid, true);

  // Only approved recommendations included
  assert.equal(proposal.operations.length, 2);
  assert.ok(proposal.operations.every(op => op.appliedToBase === false));
  assert.equal(proposal.proposedEdl.graphics.length, 1);
  assert.equal(proposal.proposedEdl.graphics[0].type, 'callout');

  // Diff populated cleanly
  assert.equal(proposal.diff.hasChanges, true);
  assert.equal(proposal.diff.graphicsAdded.length, 1);
  assert.equal(proposal.diff.cutCandidates.length, 1);
  assert.equal(proposal.diff.segmentsChanged, false);
});

test('validateProposedEdlDocument rejects auto-apply or auto-approved proposals and unknown recommendation IDs', () => {
  const base = makeBaseEdl();
  const valid = buildProposedEdl({
    project: { id: 'proj-1' },
    baseEdl: base,
    recommendations: [],
    approvedRecommendationIds: []
  });
  assert.equal(valid.diff.hasChanges, false);
  assert.equal(validateProposedEdlDocument(valid).valid, true);

  const autoApplied = structuredClone(valid);
  autoApplied.guarantees.baseEdlModified = true;
  assert.equal(validateProposedEdlDocument(autoApplied).valid, false);

  const autoApproved = structuredClone(valid);
  autoApproved.proposedEdl.approval.status = 'approved';
  assert.equal(validateProposedEdlDocument(autoApproved).valid, false);

  const wrongStatus = structuredClone(valid);
  wrongStatus.status = 'applied';
  assert.equal(validateProposedEdlDocument(wrongStatus).valid, false);

  assert.throws(
    () =>
      buildProposedEdl({
        project: { id: 'proj-1' },
        baseEdl: base,
        recommendations: [],
        approvedRecommendationIds: ['missing-rec']
      }),
    err => err.code === 'UNKNOWN_RECOMMENDATION_ID'
  );
});

test('computeEdlDiff detects added, modified, and removed graphics accurately', () => {
  const a = { edlHash: 'h1', totalDurationSeconds: 10, segments: [], graphics: [{ id: 'g1', props: { title: 'Old' } }, { id: 'g2', props: { title: 'Drop' } }] };
  const b = { edlHash: 'h2', totalDurationSeconds: 10, segments: [], graphics: [{ id: 'g1', props: { title: 'New' } }, { id: 'g3', props: { title: 'Add' } }] };
  const diff = computeEdlDiff(a, b, []);
  assert.deepEqual(diff.graphicsAdded, ['g3']);
  assert.deepEqual(diff.graphicsRemoved, ['g2']);
  assert.deepEqual(diff.graphicsModified, ['g1']);
  assert.equal(diff.hasChanges, true);
});

test('approval-and-application workflow records approval, rejects disallowed IDs, creates new version only, and preserves history/sync/graphics', () => {
  const existingGraphic = {
    id: 'existing-lt-1',
    type: 'lower-third',
    timelineIn: 0,
    timelineOut: 3,
    width: 480,
    height: 100,
    position: 'bottom-left',
    props: { title: 'Keep Me' }
  };
  const base = makeBaseEdl();
  base.graphics = [existingGraphic];
  base.synchronization = { referenceStreamId: 'a1', syncStatus: 'verified', streams: [{ streamId: 'a1', offsetSeconds: 0 }] };
  base.edlHash = computeEdlHash(base);
  base.approval.edlHash = base.edlHash;
  const baseSnap = JSON.stringify(base);

  const project = {
    id: 'proj-1',
    sync: { version: 2, status: 'complete', referenceStreamId: 'a1', results: { a1: { offsetSeconds: 0, status: 'reference' } } },
    edl: base
  };
  const syncSnap = JSON.stringify(project.sync);

  const proposal = buildProposedEdl({
    project,
    baseEdl: base,
    recommendations: [
      { id: 'rec-1', actionType: 'add_callout', title: 'New Callout', rationale: 'Helpful tip.', where: { timelineStartSeconds: 5, timelineEndSeconds: 8 } }
    ],
    approvedRecommendationIds: ['rec-1']
  });

  // Unapproved proposal cannot be applied
  assert.throws(
    () => applyApprovedProposal({ project, proposal }),
    err => err.code === 'PROPOSAL_NOT_APPROVED'
  );

  // Stale baseEdlHash rejected during approval
  assert.throws(
    () => approveProposal(proposal, { decision: 'approved', proposalId: proposal.proposalId, baseEdlHash: 'wrong-hash' }),
    err => err.code === 'STALE_PROPOSAL'
  );

  // Explicit approval recorded without touching base EDL
  const approved = approveProposal(proposal, {
    decision: 'approved',
    proposalId: proposal.proposalId,
    baseEdlHash: base.edlHash,
    note: 'Looks good'
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approval.status, 'approved');
  assert.equal(approved.approval.note, 'Looks good');
  assert.equal(JSON.stringify(project.edl), baseSnap);

  // Disallowed operation ID rejected at apply time
  const tampered = structuredClone(approved);
  tampered.operations.push({ id: 'op-evil', recommendationId: 'not-approved', actionType: 'add_callout', appliedToBase: false });
  assert.throws(
    () => applyApprovedProposal({ project, proposal: tampered }),
    err => err.code === 'DISALLOWED_OPERATION'
  );

  // Safe application creates NEW EDL version only; prior approved EDL object stays immutable
  const { newEdl, proposal: applied } = applyApprovedProposal({ project, proposal: approved });
  assert.equal(JSON.stringify(base), baseSnap); // original approved EDL untouched
  assert.equal(JSON.stringify(project.sync), syncSnap); // sync untouched
  assert.equal(newEdl.version, 24);
  assert.notEqual(newEdl.edlHash, base.edlHash);
  assert.equal(newEdl.approval.status, 'pending'); // never auto-approves final EDL
  assert.equal(newEdl.appliedFromProposal.proposalId, approved.proposalId);

  // Prior graphic AND new graphic both preserved
  assert.equal(newEdl.graphics.length, 2);
  assert.ok(newEdl.graphics.some(g => g.id === 'existing-lt-1' && g.props.title === 'Keep Me'));
  assert.ok(newEdl.graphics.some(g => g.type === 'callout'));

  // Sync metadata preserved
  assert.deepEqual(newEdl.synchronization, base.synchronization);

  // Full history preserved (new v24 at [0], immutable approved v23 preserved in history)
  assert.equal(newEdl.history[0].version, 24);
  assert.equal(newEdl.history[0].changeType, 'proposal-applied');
  assert.ok(newEdl.history.some(h => h.version === 23 && h.edlHash === base.edlHash && h.approvalStatus === 'approved'));

  // Applied proposal audit trail recorded
  assert.equal(applied.status, 'applied');
  assert.equal(applied.applied.newEdlVersion, 24);
  assert.equal(applied.applied.baseEdlHash, base.edlHash);

  // Cross-project mismatch rejected at apply time
  assert.throws(
    () => applyApprovedProposal({ project: { ...project, id: 'other-project' }, proposal: approved }),
    err => err.code === 'PROJECT_MISMATCH' && err.statusCode === 409
  );
});

test('assessVisualActivityDuringSilence protects demos, natural pauses, and uncertain visual states while allowing verified dead air', () => {
  const baseEdl = makeBaseEdl();
  const project = { id: 'proj-1', edl: baseEdl };

  // 1. Meaningful visual demo (scene change during silence) -> protected
  const demo = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 15,
    rec: { safeTrimWindow: { safe: true, removableSeconds: 4.6, reason: 'safe' } },
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [{ type: 'scene_change', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 12, score: 22 }]
      }
    },
    project
  });
  assert.equal(demo.classification, 'meaningful_visual_demo');
  assert.equal(demo.trimEligible, false);
  assert.equal(demo.requiresManualReview, true);
  assert.equal(demo.sceneChangeCount, 1);

  // 2. Natural / deliberate pause -> protected
  const natural = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 12,
    rec: {
      deliberatePause: { likelyDeliberate: true, reasons: ['Follows a question.'] },
      safeTrimWindow: { safe: true, removableSeconds: 1.6, reason: 'safe' }
    },
    intelligence: { visualAnalysis: { status: 'complete', stale: false, events: [] } },
    project
  });
  assert.equal(natural.classification, 'natural_pause');
  assert.equal(natural.trimEligible, false);

  // 3. Dead air with complete visual analysis, complete localized-activity scan (empty intervals), & zero scene changes -> eligible reviewable trim candidate
  const deadAir = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 16,
    rec: { safeTrimWindow: { safe: true, removableSeconds: 5.6, reason: 'safe' } },
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [{ type: 'freeze', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 8, sourceEndSeconds: 20 }],
        localizedActivity: { status: 'complete', parameters: { sampleFps: 2 }, intervals: [] }
      }
    },
    project
  });
  assert.equal(deadAir.classification, 'dead_air_candidate');
  assert.equal(deadAir.trimEligible, true);
  assert.equal(deadAir.freezeCovered, true);
  assert.equal(deadAir.requiresManualReview, true);

  // 4. Stale / missing / partial visual analysis -> uncertain, NOT trim-eligible
  for (const va of [
    null,
    { status: 'complete', stale: true, staleReason: 'Video replaced.', events: [] },
    { status: 'partial', stale: false, events: [] },
    { status: 'failed', stale: false, events: [] }
  ]) {
    const unc = assessVisualActivityDuringSilence({
      startTime: 10,
      endTime: 14,
      rec: { safeTrimWindow: { safe: true, removableSeconds: 3.6, reason: 'safe' } },
      intelligence: va ? { visualAnalysis: va } : null,
      project
    });
    assert.equal(unc.classification, 'uncertain');
    assert.equal(unc.trimEligible, false);
  }

  // 5. Conflicting signals (scene change inside freeze) -> uncertain
  const conflict = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 16,
    rec: { safeTrimWindow: { safe: true, removableSeconds: 5.6, reason: 'safe' } },
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [
          { type: 'freeze', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 8, sourceEndSeconds: 20 },
          { type: 'scene_change', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 12, score: 25 }
        ],
        localizedActivity: { status: 'complete', parameters: { sampleFps: 2 }, intervals: [] }
      }
    },
    project
  });
  assert.equal(conflict.classification, 'uncertain');
  assert.equal(conflict.trimEligible, false);

  // 6. Closure 1 regression: scene change in [12, 15) (e.g. score 14.844) MUST be protected (matches DEFAULT_VISUAL_PARAMS.sceneThreshold = 12)
  const midScoreDemo = assessVisualActivityDuringSilence({
    startTime: 42,
    endTime: 48,
    rec: { safeTrimWindow: { safe: true, removableSeconds: 5.6, reason: 'safe' } },
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [{ type: 'scene_change', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 44, score: 14.844 }],
        localizedActivity: { status: 'complete', parameters: { sampleFps: 2 }, intervals: [] }
      }
    },
    project
  });
  assert.equal(midScoreDemo.classification, 'meaningful_visual_demo');
  assert.equal(midScoreDemo.trimEligible, false);
  assert.equal(midScoreDemo.sceneChangeCount, 1);

  // 7. Non-black dead-air candidate discloses sampling/threshold limitation honestly
  assert.match(deadAir.reason, /grid diff; changes below threshold are not ruled out/i);

  // 8. Black-covered dead-air candidate states black-frame coverage explicitly
  const blackDeadAir = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 14,
    rec: { safeTrimWindow: { safe: true, removableSeconds: 3.6, reason: 'safe' } },
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [{ type: 'black_frame', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 9, sourceEndSeconds: 15 }],
        localizedActivity: { status: 'complete', parameters: { sampleFps: 2 }, intervals: [] }
      }
    },
    project
  });
  assert.equal(blackDeadAir.classification, 'dead_air_candidate');
  assert.equal(blackDeadAir.blackCovered, true);
  assert.match(blackDeadAir.reason, /black frame/i);
});

test('Closure 1.1.2: unusable localizedActivity states always remain uncertain and cannot be overridden by safeTrimWindow.safe', () => {
  const baseEdl = makeBaseEdl();
  const project = { id: 'proj-1', edl: baseEdl };
  const safeRec = { safeTrimWindow: { safe: true, removableSeconds: 3.6, reason: 'safe' } };

  const unusableCases = [
    ['missing', undefined],
    ['failed', { status: 'failed', intervals: [], error: 'FFmpeg pipe error' }],
    ['partial', { status: 'partial', intervals: [], error: 'Secondary stream failed' }],
    ['disabled', { status: 'disabled', intervals: [] }],
    ['stale', { status: 'complete', stale: true, staleReason: 'Source changed', intervals: [] }],
    ['preservedFromPriorRun', { status: 'complete', preservedFromPriorRun: true, intervals: [] }],
    ['unmapped_stream', {
      status: 'complete',
      intervals: [{ id: 'lact-u', sourceId: 'other', streamId: 'unmapped-v', sourceStartSeconds: 2, sourceEndSeconds: 4, kind: 'cursor_only', meaningful: false, supportingCueOnly: true }]
    }],
    ['conflicting_timeline_coords', {
      status: 'complete',
      intervals: [{ id: 'lact-c', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 2, sourceEndSeconds: 4, timelineStartSeconds: 9, timelineEndSeconds: 11, kind: 'cursor_only', meaningful: false, supportingCueOnly: true }]
    }]
  ];

  for (const [label, localizedActivity] of unusableCases) {
    const va = { status: 'complete', stale: false, events: [] };
    if (localizedActivity !== undefined) va.localizedActivity = localizedActivity;
    const res = assessVisualActivityDuringSilence({
      startTime: 10,
      endTime: 14,
      rec: safeRec,
      intelligence: { visualAnalysis: va },
      project
    });
    assert.equal(res.classification, 'uncertain', `${label} must be uncertain`);
    assert.equal(res.trimEligible, false, `${label} must not be trim-eligible`);
    assert.equal(res.requiresManualReview, true, `${label} must require manual review`);
  }

  // Meaningful localized activity overlapping the interval remains protected as meaningful_visual_demo
  const meaningful = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 14,
    rec: safeRec,
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [],
        localizedActivity: {
          status: 'complete',
          parameters: { sampleFps: 2 },
          intervals: [{ id: 'lact-m', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 11, sourceEndSeconds: 13, kind: 'persistent_localized_change', meaningful: true, supportingCueOnly: false }]
        }
      }
    },
    project
  });
  assert.equal(meaningful.classification, 'meaningful_visual_demo');
  assert.equal(meaningful.trimEligible, false);
  assert.equal(meaningful.requiresManualReview, true);

  // Completed localized-activity scan with valid empty intervals permits dead_air_candidate when safe
  const validEmpty = assessVisualActivityDuringSilence({
    startTime: 10,
    endTime: 14,
    rec: safeRec,
    intelligence: {
      visualAnalysis: {
        status: 'complete',
        stale: false,
        events: [],
        localizedActivity: { status: 'complete', parameters: { sampleFps: 2 }, intervals: [] }
      }
    },
    project
  });
  assert.equal(validEmpty.classification, 'dead_air_candidate');
  assert.equal(validEmpty.trimEligible, true);
  assert.equal(validEmpty.requiresManualReview, true);
});

test('deterministic proposalKey, metadata preservation, language warnings, and invalid-range rejection', () => {
  const base = makeBaseEdl();
  const project = { id: 'proj-1', edl: base };

  const keyA = computeProposalKey({ projectId: 'proj-1', baseEdlVersion: 23, baseEdlHash: base.edlHash, approvedRecommendationIds: ['r2', 'r1'] });
  const keyB = computeProposalKey({ projectId: 'proj-1', baseEdlVersion: 23, baseEdlHash: base.edlHash, approvedRecommendationIds: ['r1', 'r2'] });
  assert.equal(keyA, keyB);

  // Invalid negative / reversed ranges rejected cleanly
  assert.throws(
    () =>
      buildProposedEdl({
        project,
        baseEdl: base,
        recommendations: [{ id: 'bad-1', actionType: 'trim_pause', title: 'Bad', rationale: 'x', where: { timelineStartSeconds: 12, timelineEndSeconds: 8 } }],
        approvedRecommendationIds: ['bad-1']
      }),
    err => err.code === 'INVALID_OPERATION_RANGE'
  );

  // Metadata + languageCompatibility preserved through convertRecommendationsToProposedEdl
  const langCompat = assessWhisperLanguageCompatibility({ modelFile: 'ggml-base.en.bin', language: 'en' });
  const rec = {
    id: 'rec-pause-1',
    type: 'long_silence',
    actionType: 'trim_pause',
    title: 'Tighten 4s silence',
    rationale: 'Long dead air candidate.',
    startTime: 10,
    endTime: 14,
    confidence: { level: 'high', score: 0.85, basis: 'deterministic-silencedetect-duration' },
    findingKind: 'requires_review',
    safeTrimWindow: { safe: true, trimStartSeconds: 10.2, trimEndSeconds: 13.8, removableSeconds: 3.6, speechOverlap: false, leadingPadSeconds: 0.2, trailingPadSeconds: 0.2, reason: 'safe' },
    risks: ['Transcript cue comes from an English-only Whisper model without automatic language detection; verify spoken language manually.'],
    expectedEffect: 'Tighten up to 3.6s.',
    reviewGuidance: 'Verify visually before trimming.',
    evidence: [{ kind: 'audioEvent', refId: 'pause-0001', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 10, sourceEndSeconds: 14, detail: '4s pause' }]
  };
  const intel = {
    status: 'complete',
    transcription: { status: 'ok', languageCompatibility: langCompat },
    visualAnalysis: { status: 'complete', stale: false, events: [{ type: 'scene_change', sourceId: 'm1', streamId: 'v1', sourceStartSeconds: 11.5, score: 21 }] }
  };

  const prop = convertRecommendationsToProposedEdl({
    project,
    baseEdl: base,
    recommendations: [rec],
    approvedRecommendationIds: ['rec-pause-1'],
    intelligence: intel
  });
  assert.equal(prop.proposalKey.length, 16);
  assert.equal(prop.evidenceSnapshot.languageCompatibility.status, 'english_only_unverified');
  assert.ok(prop.evidenceSnapshot.warnings.some(w => /English-only/i.test(w)));
  const op = prop.operations[0];
  assert.equal(op.visualActivityAssessment.classification, 'meaningful_visual_demo');
  assert.equal(op.visualActivityAssessment.trimEligible, false);
  assert.equal(op.sourceRange.sourceStartSeconds, 10);
  assert.equal(op.sourceRange.sourceEndSeconds, 14);
  assert.equal(op.expectedEffect, 'Tighten up to 3.6s.');
  assert.ok(op.risks.some(r => /English-only/i.test(r)));
  assert.equal(validateProposedEdlDocument(prop).valid, true);
});

test('HTTP API: POST /api/edl/propose deduplicates deterministically, preserves approval state, and never mutates active EDL', async () => {
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-prop-api-'));
  const port = 4529;
  const baseUrl = `http://127.0.0.1:${port}`;
  let srv = null;

  try {
    const baseEdl = makeBaseEdl();
    const project = { id: 'proj-1', name: 'Proposal API Test', media: [], deliverables: [], edl: baseEdl };
    const projectFile = path.join(tmpWs, 'project.json');
    await fs.writeFile(projectFile, JSON.stringify(project, null, 2), 'utf8');
    const projectBefore = await fs.readFile(projectFile, 'utf8');

    srv = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: tmpWs, PORT: String(port) },
      stdio: 'ignore'
    });
    await waitForServer(baseUrl);

    const payload = {
      recommendations: [{ id: 'rec-dup-1', actionType: 'add_callout', title: 'Tip', rationale: 'Useful.', where: { timelineStartSeconds: 5, timelineEndSeconds: 8 } }],
      approvedRecommendationIds: ['rec-dup-1']
    };

    const r1 = await fetch(`${baseUrl}/api/edl/propose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.deduplicated, false);

    // Approve first proposal
    const appRes = await fetch(`${baseUrl}/api/edl/proposals/${encodeURIComponent(b1.proposal.proposalId)}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved', baseEdlHash: baseEdl.edlHash, note: 'Keep this review' })
    });
    assert.equal(appRes.status, 200);

    // Re-running identical proposal MUST deduplicate and preserve 'approved' + note
    const r2 = await fetch(`${baseUrl}/api/edl/propose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.deduplicated, true);
    assert.equal(b2.proposal.proposalId, b1.proposal.proposalId);
    assert.equal(b2.proposal.status, 'approved');
    assert.equal(b2.proposal.approval.note, 'Keep this review');

    // Active EDL in project.json MUST remain byte-for-byte untouched
    assert.equal(await fs.readFile(projectFile, 'utf8'), projectBefore);
  } finally {
    if (srv && !srv.killed) srv.kill();
    await new Promise(r => setTimeout(r, 200));
    await fs.rm(tmpWs, { recursive: true, force: true }).catch(() => {});
  }
});

test('Milestone 5.1: version-and-hash staleness blocks sibling v13 proposals on v14 (identical hash), handles legacy missing version conservatively, and preserves invariants', async () => {
  const baseV13 = makeBaseEdl();
  baseV13.version = 13;
  baseV13.edlHash = computeEdlHash(baseV13);
  const project = {
    id: 'proj-m51',
    sync: { version: 2, status: 'complete', referenceStreamId: 'a1', results: { a1: { offsetSeconds: 0, status: 'reference' } } },
    edl: structuredClone(baseV13)
  };
  const syncBefore = JSON.stringify(project.sync);

  // Two sibling review-only proposals created against v13 (applying propA leaves edlHash identical!)
  const propA = buildProposedEdl({
    project,
    baseEdl: project.edl,
    recommendations: [{ id: 'rec-a', actionType: 'review_black', title: 'Inspect black', rationale: 'Check frame.', where: { timelineStartSeconds: 2, timelineEndSeconds: 3 } }],
    approvedRecommendationIds: ['rec-a']
  });
  const propB = buildProposedEdl({
    project,
    baseEdl: project.edl,
    recommendations: [{ id: 'rec-b', actionType: 'trim_pause', title: 'Review pause', rationale: 'Check silence.', where: { timelineStartSeconds: 4, timelineEndSeconds: 6 } }],
    approvedRecommendationIds: ['rec-b']
  });
  const propBPreApproved = buildProposedEdl({
    project,
    baseEdl: project.edl,
    recommendations: [{ id: 'rec-b2', actionType: 'trim_pause', title: 'Pre-approved pause', rationale: 'Check silence.', where: { timelineStartSeconds: 7, timelineEndSeconds: 9 } }],
    approvedRecommendationIds: ['rec-b2']
  });
  assert.equal(propA.baseEdl.version, 13);
  assert.equal(propB.baseEdl.version, 13);

  // Approve propA and pre-approve propB2 against v13
  const approvedA = approveProposal(propA, {
    decision: 'approved',
    proposalId: propA.proposalId,
    baseEdlHash: baseV13.edlHash,
    baseEdlVersion: 13,
    currentEdl: project.edl,
    note: 'Apply A'
  });
  assert.equal(approvedA.approval.baseEdlVersion, 13);
  assert.equal(approvedA.approval.baseEdlHash, baseV13.edlHash);

  const approvedB2 = approveProposal(propBPreApproved, {
    decision: 'approved',
    proposalId: propBPreApproved.proposalId,
    baseEdlHash: baseV13.edlHash,
    baseEdlVersion: 13,
    currentEdl: project.edl,
    note: 'Approved before A applied'
  });

  // Apply propA -> advances project.edl from v13 to v14 with IDENTICAL edlHash
  const { newEdl: edlV14, proposal: appliedA } = applyApprovedProposal({ project, proposal: approvedA });
  assert.equal(edlV14.version, 14);
  assert.equal(edlV14.edlHash, baseV13.edlHash);
  assert.equal(edlV14.approval.status, 'pending');
  assert.equal(JSON.stringify(project.sync), syncBefore);
  assert.equal(appliedA.status, 'applied');
  project.edl = edlV14;

  // Duplicate approve/apply on already-applied proposal stays blocked
  assert.throws(
    () => approveProposal(appliedA, { decision: 'approved', proposalId: appliedA.proposalId, baseEdlHash: baseV13.edlHash, baseEdlVersion: 13, currentEdl: project.edl }),
    err => err.code === 'ALREADY_APPLIED' && err.statusCode === 409
  );
  assert.throws(
    () => applyApprovedProposal({ project, proposal: appliedA }),
    err => err.code === 'ALREADY_APPLIED' && err.statusCode === 409
  );

  // Sibling v13 proposal propB is STALE on v14 despite identical hash!
  const staleCheckB = evaluateProposalStaleness(propB, project.edl);
  assert.equal(staleCheckB.stale, true);
  assert.equal(staleCheckB.reason, 'version_mismatch');
  assert.match(staleCheckB.message, /v13/);
  assert.match(staleCheckB.message, /v14/);
  assert.throws(
    () => approveProposal(propB, { decision: 'approved', proposalId: propB.proposalId, baseEdlHash: baseV13.edlHash, baseEdlVersion: 13, currentEdl: project.edl }),
    err => err.code === 'STALE_PROPOSAL' && err.statusCode === 409
  );

  // Pre-approved sibling v13 proposal propB2 CANNOT be applied against v14!
  assert.throws(
    () => applyApprovedProposal({ project, proposal: approvedB2 }),
    err => err.code === 'STALE_PROPOSAL' && err.statusCode === 409
  );

  // Tampered approval.baseEdlVersion is rejected even if baseEdl.version matches
  const tamperedApproval = structuredClone(approvedA);
  tamperedApproval.approval.baseEdlVersion = 12;
  assert.throws(
    () => applyApprovedProposal({ project: { ...project, edl: structuredClone(baseV13) }, proposal: tamperedApproval }),
    err => err.code === 'STALE_PROPOSAL' && err.statusCode === 409
  );

  // Fresh proposal created against v14 (same hash) CAN be approved and applied -> v15
  const propC = buildProposedEdl({
    project,
    baseEdl: project.edl,
    recommendations: [{ id: 'rec-c', actionType: 'review_audio', title: 'Check audio', rationale: 'Confirm gap.', where: { timelineStartSeconds: 1, timelineEndSeconds: 2 } }],
    approvedRecommendationIds: ['rec-c']
  });
  assert.equal(propC.baseEdl.version, 14);
  assert.equal(evaluateProposalStaleness(propC, project.edl).stale, false);
  const approvedC = approveProposal(propC, {
    decision: 'approved',
    proposalId: propC.proposalId,
    baseEdlHash: edlV14.edlHash,
    baseEdlVersion: 14,
    currentEdl: project.edl,
    note: 'Fresh on v14'
  });
  const { newEdl: edlV15 } = applyApprovedProposal({ project, proposal: approvedC });
  assert.equal(edlV15.version, 15);
  assert.equal(edlV15.approval.status, 'pending');
  assert.ok(edlV15.history.some(h => h.version === 14));
  assert.ok(edlV15.history.some(h => h.version === 13 && h.approvalStatus === 'approved'));

  // Genuine content-hash mismatch remains stale even with matching version
  const hashChangedEdl = { ...structuredClone(edlV14), edlHash: 'changed-hash-xyz' };
  const hashCheck = evaluateProposalStaleness(propC, hashChangedEdl);
  assert.equal(hashCheck.stale, true);
  assert.equal(hashCheck.reason, 'hash_mismatch');

  // Legacy proposals without valid baseEdl.version are treated conservatively as stale
  for (const badVersion of [undefined, null, '14', -1, 14.5]) {
    const legacy = structuredClone(propC);
    if (badVersion === undefined) delete legacy.baseEdl.version;
    else legacy.baseEdl.version = badVersion;
    const legacyCheck = evaluateProposalStaleness(legacy, edlV14);
    assert.equal(legacyCheck.stale, true);
    assert.equal(legacyCheck.reason, 'legacy_missing_base_version');
    assert.throws(
      () => approveProposal(legacy, { decision: 'approved', proposalId: legacy.proposalId, baseEdlHash: legacy.baseEdl.edlHash, currentEdl: edlV14 }),
      err => err.code === 'STALE_PROPOSAL' && err.statusCode === 409
    );
    const legacyApproved = { ...structuredClone(legacy), status: 'approved', approval: { status: 'approved', decidedAt: new Date().toISOString(), note: null } };
    assert.throws(
      () => applyApprovedProposal({ project: { ...project, edl: edlV14 }, proposal: legacyApproved }),
      err => err.code === 'STALE_PROPOSAL' && err.statusCode === 409
    );
    // Still allow explicit rejection to dismiss stale legacy entries cleanly
    const rejectedLegacy = approveProposal(legacy, { decision: 'rejected', proposalId: legacy.proposalId, baseEdlHash: legacy.baseEdl.edlHash, note: 'Legacy superseded' });
    assert.equal(rejectedLegacy.status, 'rejected');
    assert.equal(rejectedLegacy.approval.note, 'Legacy superseded');
  }

  // HTTP API end-to-end check for sibling v13 -> v14 staleness, fresh v14 -> v15, and legacy persisted proposal
  const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-m51-api-'));
  const port = 4531;
  const baseUrl = `http://127.0.0.1:${port}`;
  let srv = null;

  try {
    const apiProj = {
      id: 'proj-m51-api',
      name: 'M5.1 API Test',
      media: [],
      deliverables: [],
      sync: { version: 2, status: 'complete', referenceStreamId: 'a1', results: { a1: { offsetSeconds: 0, status: 'reference' } } },
      edl: structuredClone(baseV13)
    };
    await fs.writeFile(path.join(tmpWs, 'project.json'), JSON.stringify(apiProj, null, 2), 'utf8');
    await fs.mkdir(path.join(tmpWs, apiProj.id), { recursive: true });

    srv = spawn(process.execPath, [path.join(rootDir, 'server', 'index.mjs')], {
      cwd: rootDir,
      windowsHide: true,
      env: { ...process.env, FRAMEPILOT_TEST_MODE: '1', FRAMEPILOT_WORKSPACE_DIR: tmpWs, PORT: String(port) },
      stdio: 'ignore'
    });
    await waitForServer(baseUrl);

    const postJson = (p, body) =>
      fetch(`${baseUrl}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });

    // Create sibling proposals A and B against v13
    const pARes = await (await postJson('/api/edl/propose', {
      recommendations: [{ id: 'api-rec-a', actionType: 'review_black', title: 'Black A', rationale: 'Check A.', where: { timelineStartSeconds: 1, timelineEndSeconds: 2 } }],
      approvedRecommendationIds: ['api-rec-a']
    })).json();
    const pBRes = await (await postJson('/api/edl/propose', {
      recommendations: [{ id: 'api-rec-b', actionType: 'trim_pause', title: 'Pause B', rationale: 'Check B.', where: { timelineStartSeconds: 3, timelineEndSeconds: 5 } }],
      approvedRecommendationIds: ['api-rec-b']
    })).json();
    const pA = pARes.proposal;
    const pB = pBRes.proposal;
    assert.equal(pA.baseEdl.version, 13);
    assert.equal(pB.baseEdl.version, 13);

    // Unapproved apply rejected
    const unappRes = await postJson(`/api/edl/proposals/${encodeURIComponent(pA.proposalId)}/apply`, {});
    assert.equal(unappRes.status, 409);
    assert.equal((await unappRes.json()).code, 'PROPOSAL_NOT_APPROVED');

    // Approve and apply A -> v14 with identical hash
    const appA = await postJson(`/api/edl/proposals/${encodeURIComponent(pA.proposalId)}/approve`, {
      decision: 'approved',
      baseEdlHash: baseV13.edlHash,
      baseEdlVersion: 13,
      note: 'Approve A'
    });
    assert.equal(appA.status, 200);
    const applyA = await postJson(`/api/edl/proposals/${encodeURIComponent(pA.proposalId)}/apply`, {});
    assert.equal(applyA.status, 200);
    const applyABody = await applyA.json();
    assert.equal(applyABody.edl.version, 14);
    assert.equal(applyABody.edl.edlHash, baseV13.edlHash);

    // Duplicate apply of A rejected
    const dupApplyA = await postJson(`/api/edl/proposals/${encodeURIComponent(pA.proposalId)}/apply`, {});
    assert.equal(dupApplyA.status, 409);
    assert.equal((await dupApplyA.json()).code, 'ALREADY_APPLIED');

    // Sibling v13 proposal B MUST be rejected on approve (even when baseEdlVersion is omitted!)
    const appB = await postJson(`/api/edl/proposals/${encodeURIComponent(pB.proposalId)}/approve`, {
      decision: 'approved',
      baseEdlHash: baseV13.edlHash
    });
    assert.equal(appB.status, 409);
    assert.equal((await appB.json()).code, 'STALE_PROPOSAL');

    // Fresh proposal C against v14 succeeds through approve + apply -> v15
    const pCRes = await (await postJson('/api/edl/propose', {
      recommendations: [{ id: 'api-rec-c', actionType: 'review_audio', title: 'Audio C', rationale: 'Check C.', where: { timelineStartSeconds: 2, timelineEndSeconds: 3 } }],
      approvedRecommendationIds: ['api-rec-c']
    })).json();
    assert.equal(pCRes.proposal.baseEdl.version, 14);
    const appC = await postJson(`/api/edl/proposals/${encodeURIComponent(pCRes.proposal.proposalId)}/approve`, {
      decision: 'approved',
      baseEdlHash: applyABody.edl.edlHash,
      baseEdlVersion: 14
    });
    assert.equal(appC.status, 200);
    const applyC = await postJson(`/api/edl/proposals/${encodeURIComponent(pCRes.proposal.proposalId)}/apply`, {});
    assert.equal(applyC.status, 200);
    assert.equal((await applyC.json()).edl.version, 15);
  } finally {
    if (srv && !srv.killed) srv.kill();
    await new Promise(r => setTimeout(r, 200));
    await fs.rm(tmpWs, { recursive: true, force: true }).catch(() => {});
  }
});
