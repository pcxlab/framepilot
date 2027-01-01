import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appendAuditEvent,
  readAuditEvents,
  verifyAuditChain
} from '../server/audit.mjs';
import {
  loadExecutionHistory,
  reconcileInterruptedExecutions,
  saveExecutionHistory
} from '../server/execution-orchestrator.mjs';
import {
  decideQaApproval,
  loadQaReports,
  saveQaReports
} from '../server/quality-assurance.mjs';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-m11-'));
}

test('audit log appends durably, maintains monotonic SHA-256 hash chain under 25 concurrent writes, scrubs secrets, and isolates projects', async () => {
  const dir = await makeTempDir();
  try {
    // 25 concurrent writes to same project
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        appendAuditEvent(dir, {
          eventType: 'execution.queued',
          projectId: 'proj-alpha',
          actor: { type: 'system', id: null },
          requestId: `req-${i}`,
          source: 'concurrent-test',
          targetId: `job-${i}`,
          outcome: 'accepted',
          reason: `Bearer supersecretTOKEN123 apiKey=sk-99999 item-${i}`,
          rawBody: 'MUST_BE_DROPPED',
          authorization: 'MUST_BE_DROPPED'
        })
      )
    );

    const res = await readAuditEvents(dir, 'proj-alpha', { limit: 100 });
    assert.equal(res.totalEvents, 25);
    assert.equal(res.corruptLines, 0);
    assert.equal(res.chainValid, true);
    assert.equal(res.brokenAtSequence, null);

    // Check monotonic sequences 1..25 and secret redaction
    const seqs = res.events.map(e => e.sequence).sort((a, b) => a - b);
    assert.deepEqual(seqs, Array.from({ length: 25 }, (_, i) => i + 1));
    assert.ok(res.events.every(e => !JSON.stringify(e).includes('supersecretTOKEN123')));
    assert.ok(res.events.every(e => !JSON.stringify(e).includes('sk-99999')));
    assert.ok(res.events.every(e => !('rawBody' in e) && !('authorization' in e)));

    const verify = await verifyAuditChain(dir, 'proj-alpha');
    assert.equal(verify.chainValid, true);
    assert.equal(verify.totalEvents, 25);

    // Project isolation
    const other = await readAuditEvents(dir, 'proj-beta');
    assert.equal(other.totalEvents, 0);
    assert.equal(other.events.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('audit log rejects malformed events and refuses to overwrite corrupted/truncated files', async () => {
  const dir = await makeTempDir();
  try {
    await assert.rejects(
      () => appendAuditEvent(dir, { eventType: 'not.real', projectId: 'p1', outcome: 'accepted' }),
      err => err.code === 'INVALID_AUDIT_EVENT_TYPE'
    );
    await assert.rejects(
      () => appendAuditEvent(dir, { eventType: 'edl.approval_accepted', projectId: '../escape', outcome: 'accepted' }),
      err => err.code === 'INVALID_PROJECT_ID'
    );
    await assert.rejects(
      () => appendAuditEvent(dir, { eventType: 'edl.approval_accepted', projectId: 'p1', outcome: 'bogus' }),
      err => err.code === 'INVALID_AUDIT_OUTCOME'
    );

    // Write valid event, then append a truncated/corrupt JSON line
    await appendAuditEvent(dir, {
      eventType: 'edl.approval_accepted',
      projectId: 'p-corrupt',
      outcome: 'accepted',
      edlVersion: 1,
      edlHash: 'aaa111'
    });
    const auditFile = path.join(dir, 'p-corrupt', 'audit.log.jsonl');
    await fs.appendFile(auditFile, '{"broken": true\n', 'utf8');

    const readRes = await readAuditEvents(dir, 'p-corrupt');
    assert.equal(readRes.chainValid, false);
    assert.equal(readRes.corruptLines, 1);

    // File must NOT have been wiped
    const rawAfter = await fs.readFile(auditFile, 'utf8');
    assert.ok(rawAfter.includes('{"broken": true'));

    await assert.rejects(
      () => appendAuditEvent(dir, { eventType: 'edl.approval_rejected', projectId: 'p-corrupt', outcome: 'rejected' }),
      err => err.code === 'AUDIT_LOG_CORRUPT'
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('loadExecutionHistory and loadQaReports fail safely on corrupt files instead of returning empty arrays', async () => {
  const dir = await makeTempDir();
  try {
    const pDir = path.join(dir, 'p-bad');
    await fs.mkdir(pDir, { recursive: true });
    await fs.writeFile(path.join(pDir, 'executions.json'), '{ "jobs": "not-an-array" }', 'utf8');
    await fs.writeFile(path.join(pDir, 'qa-reports.json'), '{broken json', 'utf8');

    await assert.rejects(() => loadExecutionHistory(dir, 'p-bad'), err => err.code === 'HISTORY_CORRUPT');
    await assert.rejects(() => loadQaReports(dir, 'p-bad'), err => err.code === 'QA_CORRUPT');

    // Reconcile also preserves corrupt file and returns diagnostic
    const rec = await reconcileInterruptedExecutions(dir, 'p-bad');
    assert.equal(rec.corrupt, true);
    assert.equal(rec.reconciled, 0);
    const stillCorrupt = await fs.readFile(path.join(pDir, 'executions.json'), 'utf8');
    assert.equal(stillCorrupt, '{ "jobs": "not-an-array" }');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('decideQaApproval fails safely when durable audit write fails (no false quality approval)', async () => {
  const dir = await makeTempDir();
  try {
    await saveQaReports(dir, 'p-qa', {
      reports: [
        {
          qaId: 'qa-1',
          executionId: 'ex-1',
          edlVersion: 1,
          edlHash: 'h1',
          overallStatus: 'pass',
          qualityApproved: false,
          humanApproval: { status: 'pending', decidedAt: null, note: null }
        }
      ]
    });

    await assert.rejects(
      () =>
        decideQaApproval(dir, 'p-qa', 'qa-1', {
          decision: 'approved',
          auditWriter: async () => {
            throw new Error('Disk full during audit write');
          }
        }),
      /Disk full/
    );

    const store = await loadQaReports(dir, 'p-qa');
    assert.equal(store.reports[0].qualityApproved, false);
    assert.equal(store.reports[0].humanApproval.status, 'pending');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconcileInterruptedExecutions reconciles queued/running jobs deterministically, preserves completed/active jobs, and is idempotent', async () => {
  const dir = await makeTempDir();
  try {
    await saveExecutionHistory(dir, 'p-rec', {
      jobs: [
        { id: 'job-queued', status: 'queued', stage: 'queued', edlVersion: 2, edlHash: 'h2', deliverableId: null },
        { id: 'job-running', status: 'running', stage: 'rendering', edlVersion: 2, edlHash: 'h2', deliverableId: null },
        { id: 'job-active', status: 'running', stage: 'rendering', edlVersion: 3, edlHash: 'h3', deliverableId: null },
        { id: 'job-done', status: 'completed', stage: 'completed', edlVersion: 1, edlHash: 'h1', deliverableId: 'deliv-1' },
        { id: 'job-cancelled', status: 'cancelled', stage: 'cancelled', edlVersion: 1, edlHash: 'h1', deliverableId: null }
      ]
    });

    const first = await reconcileInterruptedExecutions(dir, 'p-rec', { activeJobId: 'job-active' });
    assert.equal(first.reconciled, 2);
    assert.deepEqual(first.interruptedIds.sort(), ['job-queued', 'job-running']);

    const after = await loadExecutionHistory(dir, 'p-rec');
    const byId = Object.fromEntries(after.jobs.map(j => [j.id, j]));
    assert.equal(byId['job-queued'].status, 'interrupted');
    assert.equal(byId['job-queued'].deliverableId, null);
    assert.equal(byId['job-running'].status, 'interrupted');
    assert.equal(byId['job-active'].status, 'running');
    assert.equal(byId['job-done'].status, 'completed');
    assert.equal(byId['job-done'].deliverableId, 'deliv-1');
    assert.equal(byId['job-cancelled'].status, 'cancelled');

    const audit1 = await readAuditEvents(dir, 'p-rec');
    assert.equal(audit1.totalEvents, 2);
    assert.equal(audit1.chainValid, true);

    // Second reconciliation is strictly idempotent — zero duplicate events
    const second = await reconcileInterruptedExecutions(dir, 'p-rec', { activeJobId: 'job-active' });
    assert.equal(second.reconciled, 0);
    const audit2 = await readAuditEvents(dir, 'p-rec');
    assert.equal(audit2.totalEvents, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
