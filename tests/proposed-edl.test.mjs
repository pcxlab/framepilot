import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROPOSED_EDL_SCHEMA_VERSION,
  applyApprovedProposal,
  approveProposal,
  buildProposedEdl,
  computeEdlDiff,
  validateProposedEdlDocument
} from '../server/proposed-edl.mjs';
import { computeEdlHash, validateEdl } from '../server/edl.mjs';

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
});
