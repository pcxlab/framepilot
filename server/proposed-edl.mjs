import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { computeEdlHash, validateEdl } from './edl.mjs';
import { validateGraphics } from './graphics.mjs';
import { SUPPORTED_PROPOSED_ACTIONS } from './editing-quality.mjs';

export const PROPOSED_EDL_SCHEMA_VERSION = '1.0.0';

export class ProposedEdlError extends Error {
  constructor(message, statusCode = 400, code = 'PROPOSED_EDL_ERROR') {
    super(message);
    this.name = 'ProposedEdlError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Computes a deterministic structural diff between an approved base EDL and a proposed EDL.
 */
export function computeEdlDiff(baseEdl, proposedEdl, operations = []) {
  const baseGfx = new Map((baseEdl?.graphics ?? []).map(g => [g.id, g]));
  const propGfx = new Map((proposedEdl?.graphics ?? []).map(g => [g.id, g]));

  const graphicsAdded = [];
  const graphicsRemoved = [];
  const graphicsModified = [];

  for (const [id, g] of propGfx.entries()) {
    if (!baseGfx.has(id)) {
      graphicsAdded.push(id);
    } else if (JSON.stringify(baseGfx.get(id)) !== JSON.stringify(g)) {
      graphicsModified.push(id);
    }
  }
  for (const id of baseGfx.keys()) {
    if (!propGfx.has(id)) {
      graphicsRemoved.push(id);
    }
  }

  const baseSegs = JSON.stringify(baseEdl?.segments ?? []);
  const propSegs = JSON.stringify(proposedEdl?.segments ?? []);
  const segmentsChanged = baseSegs !== propSegs;

  const baseDur = Number(baseEdl?.totalDurationSeconds ?? 0);
  const propDur = Number(proposedEdl?.totalDurationSeconds ?? 0);
  const totalDurationDeltaSeconds = Number((propDur - baseDur).toFixed(3));

  const cutCandidates = operations
    .filter(op => op.actionType === 'trim_pause' || op.actionType === 'trim_freeze' || op.actionType === 'review_black')
    .map(op => op.id);
  const chaptersAdded = operations
    .filter(op => op.actionType === 'add_chapter')
    .map(op => op.id);

  const hasChanges =
    baseEdl?.edlHash !== proposedEdl?.edlHash ||
    graphicsAdded.length > 0 ||
    graphicsRemoved.length > 0 ||
    graphicsModified.length > 0 ||
    segmentsChanged ||
    operations.length > 0;

  return {
    baseEdlHash: baseEdl?.edlHash ?? null,
    proposedEdlHash: proposedEdl?.edlHash ?? null,
    hasChanges,
    graphicsAdded,
    graphicsRemoved,
    graphicsModified,
    segmentsChanged,
    totalDurationDeltaSeconds,
    cutCandidates,
    chaptersAdded,
    operationsCount: operations.length,
    summary: hasChanges
      ? [
          graphicsAdded.length ? `+${graphicsAdded.length} graphic(s)` : null,
          graphicsModified.length ? `~${graphicsModified.length} graphic(s)` : null,
          graphicsRemoved.length ? `-${graphicsRemoved.length} graphic(s)` : null,
          cutCandidates.length ? `${cutCandidates.length} cut/review candidate(s)` : null,
          chaptersAdded.length ? `${chaptersAdded.length} chapter suggestion(s)` : null
        ]
          .filter(Boolean)
          .join(' · ') || 'Proposed EDL differs from base.'
      : 'No changes proposed.'
  };
}

/**
 * Validates that a proposed-EDL document obeys strict schema and no-auto-apply guarantees.
 */
export function validateProposedEdlDocument(proposal) {
  const errors = [];
  if (!proposal || typeof proposal !== 'object') {
    return { valid: false, errors: ['Proposal must be an object.'] };
  }
  if (proposal.schemaVersion !== PROPOSED_EDL_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion "${proposal.schemaVersion}". Expected "${PROPOSED_EDL_SCHEMA_VERSION}".`);
  }
  if (!proposal.proposalId || typeof proposal.proposalId !== 'string') {
    errors.push('proposalId is required.');
  }
  if (!proposal.projectId || typeof proposal.projectId !== 'string') {
    errors.push('projectId is required.');
  }
  if (proposal.status !== 'pending_approval') {
    errors.push(`Proposal status must be "pending_approval" (got "${proposal.status}"). Proposals cannot auto-approve or auto-apply.`);
  }
  const g = proposal.guarantees;
  if (
    !g ||
    g.noAutoApply !== true ||
    g.readOnlyOnBaseEdl !== true ||
    g.requiresExplicitApproval !== true ||
    g.baseEdlModified !== false
  ) {
    errors.push('guarantees must enforce { noAutoApply: true, readOnlyOnBaseEdl: true, requiresExplicitApproval: true, baseEdlModified: false }.');
  }
  if (!proposal.baseEdl || typeof proposal.baseEdl.edlHash !== 'string' || typeof proposal.baseEdl.version !== 'number') {
    errors.push('baseEdl must specify numeric version and edlHash.');
  }
  if (!Array.isArray(proposal.operations)) {
    errors.push('operations must be an array.');
  } else {
    for (let i = 0; i < proposal.operations.length; i++) {
      const op = proposal.operations[i];
      if (!op || op.appliedToBase !== false) {
        errors.push(`operations[${i}].appliedToBase must be false.`);
      }
      if (!op || !op.recommendationId || !op.actionType) {
        errors.push(`operations[${i}] must define recommendationId and actionType.`);
      }
    }
  }
  if (!proposal.proposedEdl || typeof proposal.proposedEdl !== 'object') {
    errors.push('proposedEdl is required.');
    return { valid: false, errors };
  }
  if (proposal.proposedEdl.approval?.status !== 'pending') {
    errors.push(`proposedEdl.approval.status must be "pending" (got "${proposal.proposedEdl.approval?.status}").`);
  }
  const edlCheck = validateEdl(proposal.proposedEdl);
  if (!edlCheck.valid) {
    errors.push(...edlCheck.errors.map(e => `proposedEdl: ${e}`));
  }
  if (!proposal.diff || typeof proposal.diff !== 'object') {
    errors.push('diff object is required.');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Generates a read-only proposed EDL from explicitly approved recommendations.
 * Deep-clones `baseEdl` and NEVER modifies the base/approved EDL or applies anything automatically.
 */
export function buildProposedEdl({
  project,
  baseEdl,
  recommendations = [],
  approvedRecommendationIds = []
}) {
  if (!baseEdl || typeof baseEdl !== 'object') {
    throw new ProposedEdlError('A base EDL is required to generate a proposal.', 400, 'NO_BASE_EDL');
  }
  if (!Array.isArray(recommendations)) {
    throw new ProposedEdlError('recommendations must be an array.', 400, 'INVALID_RECOMMENDATIONS');
  }
  if (!Array.isArray(approvedRecommendationIds)) {
    throw new ProposedEdlError('approvedRecommendationIds must be an array.', 400, 'INVALID_APPROVED_IDS');
  }

  const approvedSet = new Set(approvedRecommendationIds);
  const approvedRecs = recommendations.filter(r => r && approvedSet.has(r.id));
  const missingIds = [...approvedSet].filter(id => !approvedRecs.some(r => r.id === id));
  if (missingIds.length > 0) {
    throw new ProposedEdlError(
      `Approved recommendation ID(s) not found in recommendations list: ${missingIds.join(', ')}.`,
      400,
      'UNKNOWN_RECOMMENDATION_ID'
    );
  }

  // Deep clone — mathematically guarantees caller's baseEdl is never mutated
  const proposedEdl = structuredClone(baseEdl);
  const baseHash = baseEdl.edlHash ?? computeEdlHash(baseEdl);
  const totalDur = Math.max(0.5, Number(proposedEdl.totalDurationSeconds) || 0);
  const outW = proposedEdl.output?.width || 1920;
  const outH = proposedEdl.output?.height || 1080;
  const scale = outW / 1920;

  const existingGfx = Array.isArray(proposedEdl.graphics) ? [...proposedEdl.graphics] : [];
  const usedIds = new Set(existingGfx.map(g => g.id));
  const nextGfxId = prefix => {
    let n = 1;
    while (usedIds.has(`${prefix}-${n}`)) n++;
    const id = `${prefix}-${n}`;
    usedIds.add(id);
    return id;
  };

  const operations = [];
  let graphicsChanged = false;

  for (let i = 0; i < approvedRecs.length; i++) {
    const rec = approvedRecs[i];
    const actionType = rec.actionType ?? '';
    if (!Object.hasOwn(SUPPORTED_PROPOSED_ACTIONS, actionType)) {
      throw new ProposedEdlError(
        `Unsupported actionType "${actionType}" for recommendation "${rec.id}". Allowed actions: ${Object.keys(SUPPORTED_PROPOSED_ACTIONS).join(', ')}.`,
        400,
        'UNSUPPORTED_ACTION_TYPE'
      );
    }
    const opId = `op-${String(i + 1).padStart(4, '0')}`;
    const start = clampTime(rec.where?.timelineStartSeconds ?? 0, 0, Math.max(0, totalDur - 0.5));
    const rawEnd = rec.where?.timelineEndSeconds ?? start + 3.0;
    const end = clampTime(Math.max(start + 0.5, rawEnd), start + 0.5, totalDur);

    if (rec.actionType === 'add_callout' || rec.actionType === 'add_lower_third' || rec.actionType === 'add_highlight') {
      const type =
        rec.actionType === 'add_lower_third'
          ? 'lower-third'
          : rec.actionType === 'add_highlight'
            ? 'highlight'
            : 'callout';
      const id = nextGfxId(`prop-${type}`);
      const graphic =
        type === 'lower-third'
          ? {
              id, type, timelineIn: start, timelineOut: end,
              width: Math.max(240, Math.round(720 * Math.max(0.65, scale))),
              height: Math.max(76, Math.round(120 * Math.max(0.75, scale))),
              position: 'bottom-left', marginPx: Math.max(16, Math.round(32 * scale)), zIndex: 30,
              props: { title: cleanText(rec.title, 'Presenter'), subtitle: cleanText(rec.rationale, ''), accentColor: '#a9ec66', backgroundColor: 'rgba(18, 20, 23, 0.92)', textColor: '#f4f6f8', animation: 'slide' }
            }
          : type === 'highlight'
            ? {
                id, type, timelineIn: start, timelineOut: end,
                width: Math.max(160, Math.round(420 * Math.max(0.6, scale))),
                height: Math.max(90, Math.round(220 * Math.max(0.6, scale))),
                position: 'custom',
                x: Math.round((outW - Math.max(160, Math.round(420 * Math.max(0.6, scale)))) / 2),
                y: Math.round((outH - Math.max(90, Math.round(220 * Math.max(0.6, scale)))) / 2),
                marginPx: 0, zIndex: 20,
                props: { label: cleanText(rec.title, 'HIGHLIGHT').slice(0, 40), color: '#a9ec66', backgroundColor: 'rgba(169, 236, 102, 0.14)', strokeWidth: 5, borderRadius: 12, animation: 'pulse' }
              }
            : {
                id, type, timelineIn: start, timelineOut: end,
                width: Math.max(220, Math.round(520 * Math.max(0.65, scale))),
                height: Math.max(76, Math.round(120 * Math.max(0.75, scale))),
                position: 'top-right', marginPx: Math.max(16, Math.round(32 * scale)), zIndex: 25,
                props: { title: cleanText(rec.title, 'Note').slice(0, 80), body: cleanText(rec.rationale, ''), badge: 'PROPOSED', accentColor: '#a9ec66', backgroundColor: 'rgba(20, 23, 27, 0.94)', textColor: '#f4f6f8', animation: 'pop' }
              };

      existingGfx.push(graphic);
      graphicsChanged = true;
      operations.push({
        id: opId,
        recommendationId: rec.id,
        actionType: rec.actionType,
        description: `Add proposed ${type} overlay "${id}" (${start}s → ${end}s).`,
        rationale: rec.rationale ?? '',
        target: { section: 'graphics', id, timelineStartSeconds: start, timelineEndSeconds: end },
        before: null,
        after: graphic,
        appliedToBase: false
      });
    } else {
      // Non-destructive editorial review operations (cuts, blacks, chapters) do not silently rewrite synced segment offsets
      operations.push({
        id: opId,
        recommendationId: rec.id,
        actionType: rec.actionType,
        description: `Review/apply "${rec.title}" (${start}s → ${end}s) during manual timeline refinement.`,
        rationale: rec.rationale ?? '',
        target: { section: 'timeline', id: null, timelineStartSeconds: start, timelineEndSeconds: end },
        before: null,
        after: { actionType: rec.actionType, title: rec.title, timelineStartSeconds: start, timelineEndSeconds: end },
        appliedToBase: false
      });
    }
  }

  if (graphicsChanged) {
    const gfxCheck = validateGraphics(existingGfx, proposedEdl.totalDurationSeconds);
    if (!gfxCheck.valid) {
      throw new ProposedEdlError(`Proposed graphics failed validation: ${gfxCheck.errors.join('; ')}`, 400, 'INVALID_PROPOSED_GRAPHICS');
    }
    proposedEdl.graphics = gfxCheck.normalized;
    proposedEdl.overrides = { ...(proposedEdl.overrides ?? {}), graphics: gfxCheck.normalized };
  }

  proposedEdl.version = (baseEdl.version ?? 0) + 1;
  proposedEdl.planId = randomUUID();
  proposedEdl.createdAt = new Date().toISOString();
  proposedEdl.edlHash = computeEdlHash(proposedEdl);
  proposedEdl.validation = validateEdl(proposedEdl);
  proposedEdl.approval = {
    status: 'pending',
    version: proposedEdl.version,
    edlHash: proposedEdl.edlHash,
    decidedAt: null,
    note: `Proposed EDL derived from approved recommendations against v${baseEdl.version} (#${baseHash}). Requires explicit user approval before application.`,
    previousApproval: baseEdl.approval?.status === 'approved'
      ? {
          status: baseEdl.approval.status,
          version: baseEdl.approval.version,
          edlHash: baseEdl.approval.edlHash,
          decidedAt: baseEdl.approval.decidedAt,
          note: baseEdl.approval.note ?? null
        }
      : null
  };

  const diff = computeEdlDiff(baseEdl, proposedEdl, operations);

  const proposal = {
    schemaVersion: PROPOSED_EDL_SCHEMA_VERSION,
    proposalId: randomUUID(),
    projectId: project?.id ?? baseEdl.projectId ?? 'unknown',
    createdAt: new Date().toISOString(),
    baseEdl: {
      version: baseEdl.version ?? 0,
      edlHash: baseHash,
      approvalStatus: baseEdl.approval?.status ?? 'pending'
    },
    status: 'pending_approval',
    guarantees: {
      noAutoApply: true,
      readOnlyOnBaseEdl: true,
      requiresExplicitApproval: true,
      baseEdlModified: false
    },
    approvedRecommendationIds: [...approvedSet],
    operations,
    diff,
    proposedEdl
  };

  const check = validateProposedEdlDocument(proposal);
  proposal.validation = check;
  if (!check.valid) {
    throw new ProposedEdlError(`Generated proposal failed validation: ${check.errors.join('; ')}`, 500, 'INVALID_PROPOSAL');
  }

  return proposal;
}

/**
 * Records explicit user approval or rejection on a pending proposal, bound strictly
 * to the exact `proposalId` and `baseEdlHash`.
 */
export function approveProposal(proposal, { decision, proposalId, baseEdlHash, note = null }) {
  if (!proposal || typeof proposal !== 'object') {
    throw new ProposedEdlError('Proposal is required.', 400, 'NO_PROPOSAL');
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new ProposedEdlError('Decision must be "approved" or "rejected".', 400, 'INVALID_DECISION');
  }
  if (proposalId && proposalId !== proposal.proposalId) {
    throw new ProposedEdlError('Proposal ID mismatch. Refresh before approving.', 409, 'PROPOSAL_MISMATCH');
  }
  if (baseEdlHash && baseEdlHash !== proposal.baseEdl?.edlHash) {
    throw new ProposedEdlError('Base EDL hash mismatch. Regenerate proposal against the latest EDL.', 409, 'STALE_PROPOSAL');
  }
  if (proposal.status === 'applied') {
    throw new ProposedEdlError('Proposal has already been applied.', 409, 'ALREADY_APPLIED');
  }
  const now = new Date().toISOString();
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 400) : null;
  const updated = structuredClone(proposal);
  updated.status = decision;
  updated.approval = {
    status: decision,
    proposalId: updated.proposalId,
    baseEdlHash: updated.baseEdl.edlHash,
    proposedEdlHash: updated.proposedEdl.edlHash,
    decidedAt: now,
    note: cleanNote
  };
  return updated;
}

/**
 * Safely applies an explicitly approved proposal to create a NEW EDL version.
 * Never mutates the existing approved EDL object, preserves full version history,
 * leaves `project.sync` untouched, and preserves existing saved graphics.
 */
export function applyApprovedProposal({ project, proposal }) {
  if (!project?.edl) {
    throw new ProposedEdlError('Project has no base EDL to apply against.', 400, 'NO_BASE_EDL');
  }
  if (!proposal || typeof proposal !== 'object') {
    throw new ProposedEdlError('Proposal is required.', 400, 'NO_PROPOSAL');
  }
  if (proposal.status !== 'approved' || proposal.approval?.status !== 'approved') {
    throw new ProposedEdlError(
      `Proposal must be explicitly approved before application (current status: "${proposal.status}").`,
      409,
      'PROPOSAL_NOT_APPROVED'
    );
  }

  const currentEdl = project.edl;
  if (currentEdl.edlHash !== proposal.baseEdl?.edlHash) {
    throw new ProposedEdlError(
      `Base EDL has changed since proposal was generated (expected #${proposal.baseEdl?.edlHash}, found #${currentEdl.edlHash}).`,
      409,
      'STALE_PROPOSAL'
    );
  }

  const allowedRecIds = new Set(proposal.approvedRecommendationIds ?? []);
  for (const op of proposal.operations ?? []) {
    if (!allowedRecIds.has(op.recommendationId)) {
      throw new ProposedEdlError(
        `Disallowed operation referencing unapproved recommendation "${op.recommendationId}".`,
        400,
        'DISALLOWED_OPERATION'
      );
    }
  }

  // Deep clone — current approved EDL stays strictly immutable
  const prevHistory = Array.isArray(currentEdl.history) ? structuredClone(currentEdl.history) : [];
  const nextEdl = structuredClone(proposal.proposedEdl);
  const nextVersion = (currentEdl.version ?? 0) + 1;
  const now = new Date().toISOString();

  // Preserve existing base graphics even if a custom proposal omitted them
  if (Array.isArray(currentEdl.graphics) && currentEdl.graphics.length > 0 && !Array.isArray(nextEdl.graphics)) {
    nextEdl.graphics = structuredClone(currentEdl.graphics);
  }
  if (Array.isArray(currentEdl.graphics) && currentEdl.graphics.length > 0 && Array.isArray(nextEdl.graphics)) {
    const existingIds = new Set(nextEdl.graphics.map(g => g.id));
    for (const g of currentEdl.graphics) {
      if (!existingIds.has(g.id)) {
        nextEdl.graphics.push(structuredClone(g));
      }
    }
  }

  // Preserve existing sync records verbatim
  if (currentEdl.synchronization) {
    nextEdl.synchronization = structuredClone(currentEdl.synchronization);
  }

  nextEdl.version = nextVersion;
  nextEdl.planId = randomUUID();
  nextEdl.createdAt = now;
  nextEdl.edlHash = computeEdlHash(nextEdl);
  nextEdl.validation = validateEdl(nextEdl);
  if (!nextEdl.validation.valid) {
    throw new ProposedEdlError(
      `Applied EDL failed validation: ${nextEdl.validation.errors.join('; ')}`,
      400,
      'INVALID_APPLIED_EDL'
    );
  }

  // Record lineage without auto-approving the newly generated EDL for rendering
  nextEdl.appliedFromProposal = {
    proposalId: proposal.proposalId,
    baseVersion: currentEdl.version,
    baseEdlHash: currentEdl.edlHash,
    proposalApprovedAt: proposal.approval.decidedAt,
    approvedRecommendationIds: [...allowedRecIds]
  };
  nextEdl.approval = {
    status: 'pending',
    version: nextVersion,
    edlHash: nextEdl.edlHash,
    decidedAt: null,
    note: `Created from explicitly approved proposal ${proposal.proposalId} against v${currentEdl.version}. Review and approve before rendering.`,
    previousApproval:
      currentEdl.approval?.status === 'approved' || currentEdl.approval?.status === 'rejected'
        ? structuredClone(currentEdl.approval)
        : currentEdl.approval?.previousApproval ?? null
  };

  // Ensure the prior approved EDL entry is preserved in history
  const hasCurrentInHistory = prevHistory.some(h => h.version === currentEdl.version && h.edlHash === currentEdl.edlHash);
  const preservedHistory = hasCurrentInHistory
    ? prevHistory
    : [
        {
          planId: currentEdl.planId,
          version: currentEdl.version,
          edlHash: currentEdl.edlHash,
          createdAt: currentEdl.createdAt,
          plannerKind: currentEdl.planner?.kind ?? 'deterministic',
          changeType: 'preserved-approved',
          instruction: currentEdl.instruction ?? '',
          strategySummary: currentEdl.strategy?.summary ?? '',
          totalDurationSeconds: currentEdl.totalDurationSeconds,
          segmentCount: currentEdl.segments?.length ?? 0,
          warningCount: currentEdl.warnings?.length ?? 0,
          unresolvedCount: currentEdl.unresolvedDecisions?.length ?? 0,
          approvalStatus: currentEdl.approval?.status ?? 'pending'
        },
        ...prevHistory
      ];

  const newEntry = {
    planId: nextEdl.planId,
    version: nextEdl.version,
    edlHash: nextEdl.edlHash,
    createdAt: nextEdl.createdAt,
    plannerKind: nextEdl.planner?.kind ?? 'deterministic',
    changeType: 'proposal-applied',
    proposalId: proposal.proposalId,
    instruction: nextEdl.instruction ?? '',
    strategySummary: nextEdl.strategy?.summary ?? '',
    totalDurationSeconds: nextEdl.totalDurationSeconds,
    segmentCount: nextEdl.segments?.length ?? 0,
    warningCount: nextEdl.warnings?.length ?? 0,
    unresolvedCount: nextEdl.unresolvedDecisions?.length ?? 0,
    approvalStatus: nextEdl.approval.status
  };
  nextEdl.history = [newEntry, ...preservedHistory].slice(0, 24);

  const appliedProposal = structuredClone(proposal);
  appliedProposal.status = 'applied';
  appliedProposal.applied = {
    appliedAt: now,
    newEdlVersion: nextEdl.version,
    newEdlHash: nextEdl.edlHash,
    baseEdlVersion: currentEdl.version,
    baseEdlHash: currentEdl.edlHash
  };

  return { newEdl: nextEdl, proposal: appliedProposal };
}

export async function loadProjectProposals(workspaceDir, projectId) {
  const fp = path.join(workspaceDir, projectId, 'proposals.json');
  try {
    const raw = JSON.parse(await fs.readFile(fp, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export async function saveProjectProposals(workspaceDir, projectId, proposals) {
  const dir = path.join(workspaceDir, projectId);
  await fs.mkdir(dir, { recursive: true });
  const fp = path.join(dir, 'proposals.json');
  const tmp = `${fp}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(proposals, null, 2), 'utf8');
  await fs.rename(tmp, fp);
  return proposals;
}

function clampTime(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Number(Math.max(min, Math.min(max, n)).toFixed(3));
}

function cleanText(val, fallback = '') {
  return typeof val === 'string' && val.trim() ? val.trim().slice(0, 180) : fallback;
}
