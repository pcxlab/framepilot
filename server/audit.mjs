import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const AUDIT_SCHEMA_VERSION = '1.0.0';

export const ALLOWED_AUDIT_EVENT_TYPES = new Set([
  'edl.version_created',
  'edl.approval_requested',
  'edl.approval_accepted',
  'edl.approval_rejected',
  'edl.approval_invalidated',
  'edl.approval_failed',
  'proposal.approved',
  'proposal.rejected',
  'proposal.applied',
  'execution.requested',
  'execution.queued',
  'execution.started',
  'execution.completed',
  'execution.failed',
  'execution.cancelled',
  'execution.rejected',
  'execution.duplicate_rejected',
  'qa.run_requested',
  'qa.completed',
  'qa.failed',
  'qa.approval_requested',
  'qa.approval_accepted',
  'qa.approval_rejected',
  'qa.approval_failed',
  'recovery.execution_interrupted',
  'recovery.state_corrupt'
]);

export const ALLOWED_ACTOR_TYPES = new Set(['human', 'system', 'service']);
export const ALLOWED_OUTCOMES = new Set([
  'requested',
  'accepted',
  'rejected',
  'invalidated',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'reconciled'
]);

export class AuditError extends Error {
  constructor(message, statusCode = 500, code = 'AUDIT_ERROR', details = null) {
    super(message);
    this.name = 'AuditError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

// Per-project serialized promise queue prevents concurrent writes from dropping/interleaving records
const projectWriteQueues = new Map();

function resolveAuditFile(workspaceDir, projectId) {
  return path.join(workspaceDir, projectId, 'audit.log.jsonl');
}

function sha256(str) {
  return createHash('sha256').update(str).digest('hex');
}

function sanitizeText(value, maxLen = 300) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Redact obvious credential/token patterns defensively
  const redacted = trimmed
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  return redacted.slice(0, maxLen);
}

/**
 * Validates and builds an allow-listed audit event object (drops unknown/sensitive fields).
 */
export function normalizeAuditEventInput(input = {}) {
  if (!input || typeof input !== 'object') {
    throw new AuditError('Audit event input must be an object.', 400, 'INVALID_AUDIT_EVENT');
  }
  const eventType = input.eventType;
  if (!ALLOWED_AUDIT_EVENT_TYPES.has(eventType)) {
    throw new AuditError(`Unsupported audit eventType "${eventType}".`, 400, 'INVALID_AUDIT_EVENT_TYPE');
  }
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null;
  if (!projectId || /[/\\]|\.\./.test(projectId)) {
    throw new AuditError('Audit event requires a valid projectId.', 400, 'INVALID_PROJECT_ID');
  }
  const outcome = input.outcome;
  if (!ALLOWED_OUTCOMES.has(outcome)) {
    throw new AuditError(`Unsupported audit outcome "${outcome}".`, 400, 'INVALID_AUDIT_OUTCOME');
  }
  const actorType = ALLOWED_ACTOR_TYPES.has(input.actor?.type) ? input.actor.type : 'system';
  // Never invent an authenticated identity; keep null unless explicitly provided by a trustworthy source
  const actorId = typeof input.actor?.id === 'string' && input.actor.id.trim() ? sanitizeText(input.actor.id, 120) : null;

  return {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    eventId: typeof input.eventId === 'string' && input.eventId.trim() ? input.eventId.trim() : randomUUID(),
    eventType,
    timestamp: new Date().toISOString(),
    projectId,
    actor: { type: actorType, id: actorId },
    requestId: sanitizeText(input.requestId, 120) ?? null,
    source: sanitizeText(input.source, 120) ?? 'internal',
    targetId: sanitizeText(input.targetId, 160) ?? null,
    edlVersion:
      input.edlVersion != null && Number.isFinite(Number(input.edlVersion))
        ? Number(input.edlVersion)
        : null,
    edlHash: sanitizeText(input.edlHash, 64) ?? null,
    previousState: sanitizeText(input.previousState, 80) ?? null,
    newState: sanitizeText(input.newState, 80) ?? null,
    outcome,
    reason: sanitizeText(input.reason, 300) ?? null,
    errorCode: sanitizeText(input.errorCode, 80) ?? null
  };
}

function computeEventHash(eventWithoutHash) {
  return sha256(JSON.stringify(eventWithoutHash));
}

async function readLastLineMeta(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lines.length === 0) return { sequence: 0, previousHash: null };
    const last = JSON.parse(lines[lines.length - 1]);
    return {
      sequence: Number.isFinite(last?.sequence) ? last.sequence : lines.length,
      previousHash: typeof last?.eventHash === 'string' ? last.eventHash : null
    };
  } catch (err) {
    if (err?.code === 'ENOENT') return { sequence: 0, previousHash: null };
    throw new AuditError(
      `Audit log is unreadable or corrupted: ${err.message}. Refusing to overwrite existing audit history.`,
      500,
      'AUDIT_LOG_CORRUPT'
    );
  }
}

/**
 * Durably appends a validated, hash-chained audit event to `workspace/<projectId>/audit.log.jsonl`.
 * Serializes concurrent writes per project so sequence numbers and hash links never race or drop.
 *
 * Note: The SHA-256 hash chain detects accidental truncation, reordering, missing lines, or
 * casual modification. It does NOT protect against a malicious actor with full OS write access
 * rewriting the entire file.
 */
export async function appendAuditEvent(workspaceDir, eventInput) {
  const normalized = normalizeAuditEventInput(eventInput);
  const lockKey = `${path.resolve(workspaceDir)}::${normalized.projectId}`;
  const prevPromise = projectWriteQueues.get(lockKey) ?? Promise.resolve();

  const nextPromise = prevPromise
    .catch(() => {}) // Don't let an earlier failed append permanently wedge the queue
    .then(async () => {
      const dir = path.join(workspaceDir, normalized.projectId);
      await fs.mkdir(dir, { recursive: true });
      const filePath = resolveAuditFile(workspaceDir, normalized.projectId);
      const { sequence: prevSeq, previousHash } = await readLastLineMeta(filePath);

      const withoutHash = {
        ...normalized,
        sequence: prevSeq + 1,
        previousHash
      };
      const record = {
        ...withoutHash,
        eventHash: computeEventHash(withoutHash)
      };

      const line = `${JSON.stringify(record)}\n`;
      const handle = await fs.open(filePath, 'a');
      try {
        await handle.write(line, undefined, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      return record;
    });

  projectWriteQueues.set(lockKey, nextPromise);
  return nextPromise;
}

/**
 * Reads and verifies audit events for a project without ever overwriting malformed files.
 */
export async function readAuditEvents(
  workspaceDir,
  projectId,
  { limit = 100, eventType = null, targetId = null, outcome = null, eventTypes = null } = {}
) {
  const filePath = resolveAuditFile(workspaceDir, projectId);
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        schemaVersion: AUDIT_SCHEMA_VERSION,
        projectId,
        events: [],
        totalEvents: 0,
        corruptLines: 0,
        chainValid: true,
        brokenAtSequence: null,
        integrityNote: 'No audit events recorded yet.'
      };
    }
    throw new AuditError(`Failed to read audit log: ${err.message}`, 500, 'AUDIT_READ_FAILED');
  }

  const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
  const parsed = [];
  let corruptLines = 0;
  let chainValid = true;
  let brokenAtSequence = null;
  let expectedPrevHash = null;
  let expectedSeq = 1;

  for (let i = 0; i < lines.length; i++) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      corruptLines++;
      chainValid = false;
      if (brokenAtSequence === null) brokenAtSequence = expectedSeq;
      expectedSeq++;
      continue;
    }

    if (!entry || typeof entry !== 'object') {
      corruptLines++;
      chainValid = false;
      if (brokenAtSequence === null) brokenAtSequence = expectedSeq;
      expectedSeq++;
      continue;
    }

    const { eventHash, ...rest } = entry;
    const computed = computeEventHash(rest);
    if (
      entry.sequence !== expectedSeq ||
      entry.previousHash !== expectedPrevHash ||
      typeof eventHash !== 'string' ||
      computed !== eventHash
    ) {
      chainValid = false;
      if (brokenAtSequence === null) brokenAtSequence = entry.sequence ?? expectedSeq;
    }
    expectedPrevHash = typeof eventHash === 'string' ? eventHash : null;
    expectedSeq = (Number.isFinite(entry.sequence) ? entry.sequence : expectedSeq) + 1;
    parsed.push(entry);
  }

  const filtered = parsed.filter(e => {
    if (eventType && e.eventType !== eventType) return false;
    if (eventTypes && !eventTypes.includes(e.eventType)) return false;
    if (targetId && e.targetId !== targetId) return false;
    if (outcome && e.outcome !== outcome) return false;
    return true;
  });

  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const newestFirst = [...filtered].reverse().slice(0, safeLimit);

  return {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    projectId,
    events: newestFirst,
    totalEvents: parsed.length,
    corruptLines,
    chainValid,
    brokenAtSequence,
    integrityNote: chainValid
      ? 'SHA-256 sequence/hash chain intact (detects accidental truncation, gaps, or modification; not OS-admin tamper-proof).'
      : `Integrity anomaly detected (${corruptLines} corrupt line(s), first issue near sequence ${brokenAtSequence}). Existing file was preserved unmodified.`
  };
}

export async function verifyAuditChain(workspaceDir, projectId) {
  const res = await readAuditEvents(workspaceDir, projectId, { limit: 1 });
  return {
    projectId,
    totalEvents: res.totalEvents,
    corruptLines: res.corruptLines,
    chainValid: res.chainValid,
    brokenAtSequence: res.brokenAtSequence,
    integrityNote: res.integrityNote
  };
}
