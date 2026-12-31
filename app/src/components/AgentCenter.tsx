import { useEffect, useState, type FormEvent } from 'react';
import type { AgentPlan, PlanHistoryEntry, Project } from '../types';
import { computeInventoryStats, fmtClock, fmtRelativeTime } from '../format';
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  LockIcon,
  RefreshIcon,
  SendIcon,
  ShieldCheckIcon,
  SparkIcon,
  TerminalIcon
} from './Icons';

type AgentCenterProps = {
  project: Project;
  plan: AgentPlan | null;
  busy: boolean;
  onRunPlan: (instruction: string) => Promise<void>;
  onAnswerQuestion: (questionId: string, answer: string) => Promise<void>;
  onDecisionApproval: (approvalId: string, decision: 'approved' | 'rejected') => Promise<void>;
  onOpenDeliverables: () => void;
};

const INSTRUCTION_PRESETS = [
  'Create a tight tutorial combining Screen Primary and Presenter Primary',
  'Assemble a multi-angle edit using Audio Primary with Secondary backups',
  'Verify Audio, Screen, and Presenter classification and sync readiness'
];

export function AgentCenter({
  project,
  plan,
  busy,
  onRunPlan,
  onAnswerQuestion,
  onDecisionApproval,
  onOpenDeliverables
}: AgentCenterProps) {
  const [instruction, setInstruction] = useState(project.agentState?.instruction ?? '');
  const [activeSubTab, setActiveSubTab] = useState<'plan' | 'activity' | 'history'>('plan');

  useEffect(() => {
    setInstruction(project.agentState?.instruction ?? '');
  }, [project.id, project.agentState?.instruction]);

  const stats = computeInventoryStats(project);
  const history: PlanHistoryEntry[] = project.agentState?.planHistory ?? [];

  const statusMeta = busy
    ? { label: 'Analyzing locally', tone: 'working' }
    : !stats.sources
      ? { label: 'Waiting for media', tone: 'idle' }
      : stats.unclassifiedEnabled > 0
        ? { label: 'Needs classification', tone: 'warn' }
        : stats.categoriesMissingPrimary.length > 0
          ? { label: 'Needs Primary source', tone: 'warn' }
          : plan?.approvals?.some(a => a.status === 'pending' && a.canAct)
            ? { label: 'Awaiting your approval', tone: 'approval' }
            : plan
              ? { label: 'Sources confirmed', tone: 'ready' }
              : { label: 'Ready to plan', tone: 'idle' };

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await onRunPlan(instruction.trim());
  }

  return (
    <section className="agent-center" aria-label="Editing agent coordinator">
      {/* Agent Status Strip */}
      <div className="agent-status-bar">
        <div className="agent-identity">
          <span className={`agent-orb tone-${statusMeta.tone}`}>
            <SparkIcon size={17} />
          </span>
          <div>
            <div className="agent-title-row">
              <h2>Editing Agent</h2>
              <span className={`status-pill tone-${statusMeta.tone}`}>
                <span className="pill-dot" />
                {statusMeta.label}
              </span>
            </div>
            <p className="agent-subtitle">
              {plan
                ? plan.nextAction
                : stats.sources
                  ? `${stats.sources} source(s) loaded (${stats.enabledStreams} active stream(s)). Describe your video to build a local editing plan.`
                  : 'Import local media on the right, then describe the video you want FramePilot to coordinate.'}
            </p>
          </div>
        </div>
        <span className="mode-badge" title="No cloud APIs are called. Current planning runs deterministically on your machine.">
          LOCAL DETERMINISTIC
        </span>
      </div>

      {/* Natural-language Instruction Composer */}
      <form className="instruction-composer" onSubmit={e => void handleSubmit(e)}>
        <label htmlFor="agent-instruction" className="composer-label">
          <span>DIRECTIVE</span>
          <span className="composer-hint">What should we produce from these sources?</span>
        </label>
        <textarea
          id="agent-instruction"
          rows={3}
          placeholder="Example: Cut a clean 10-minute product walkthrough using the screen recording as main video, presenter camera for intro/outro, and presenter microphone as primary audio…"
          value={instruction}
          onChange={e => setInstruction(e.target.value)}
          disabled={busy}
          maxLength={2000}
        />
        <div className="composer-presets">
          {INSTRUCTION_PRESETS.map(preset => (
            <button
              key={preset}
              type="button"
              className="preset-chip"
              disabled={busy}
              onClick={() => setInstruction(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
        <div className="composer-actions">
          <span className="composer-note">
            <LockIcon size={12} /> Brief is saved locally. LLM edit execution is not yet connected.
          </span>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy}
          >
            {plan ? <RefreshIcon size={15} /> : <SendIcon size={15} />}
            <span>{busy ? 'Analyzing…' : plan ? 'Update plan' : 'Analyze & build plan'}</span>
          </button>
        </div>
      </form>

      {/* Honest Capabilities Strip */}
      <div className="capabilities-strip" aria-label="Engine capability status">
        <span className="cap-heading">LOCAL TOOLS</span>
        <div className="cap-list">
          {(plan?.capabilities ?? [
            { id: 'import', label: 'Import', status: 'live' },
            { id: 'ffprobe', label: 'FFprobe inspect', status: 'live' },
            { id: 'streams', label: 'Stream roles', status: 'live' },
            { id: 'planner', label: 'Deterministic plan', status: 'live' },
            { id: 'llm', label: 'LLM agent', status: 'planned' },
            { id: 'sync', label: 'Auto sync', status: 'planned' },
            { id: 'render', label: 'FFmpeg render', status: 'planned' },
            { id: 'verify', label: 'Verification', status: 'planned' }
          ]).map(cap => (
            <span
              key={cap.id}
              className={`cap-chip ${cap.status === 'live' ? 'is-live' : 'is-planned'}`}
              title={cap.status === 'live' ? 'Active in this build' : 'Planned future milestone — not active yet'}
            >
              <span className="cap-dot" />
              {cap.label}
              {cap.status === 'planned' && <em>planned</em>}
            </span>
          ))}
        </div>
      </div>

      {/* Sub-navigation inside Agent workspace */}
      <div className="agent-subtabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'plan'}
          className={`subtab ${activeSubTab === 'plan' ? 'is-active' : ''}`}
          onClick={() => setActiveSubTab('plan')}
        >
          <SparkIcon size={14} />
          <span>Execution plan</span>
          {plan?.tasks && <span className="subtab-count">{plan.tasks.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'activity'}
          className={`subtab ${activeSubTab === 'activity' ? 'is-active' : ''}`}
          onClick={() => setActiveSubTab('activity')}
        >
          <TerminalIcon size={14} />
          <span>Tool activity</span>
          {plan?.toolLog && <span className="subtab-count">{plan.toolLog.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'history'}
          className={`subtab ${activeSubTab === 'history' ? 'is-active' : ''}`}
          onClick={() => setActiveSubTab('history')}
        >
          <ClockIcon size={14} />
          <span>Plan history</span>
          <span className="subtab-count">{history.length}</span>
        </button>
      </div>

      {!plan ? (
        <div className="agent-empty">
          <div className="agent-empty-icon">
            <SparkIcon size={22} />
          </div>
          <h3>Ready to inspect your production</h3>
          <p>
            Run local analysis to generate a deterministic task breakdown, surface stream-role questions, and record approval gates based on your actual imported files.
          </p>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void onRunPlan(instruction.trim())}>
            <SparkIcon size={15} />
            <span>Run initial analysis</span>
          </button>
        </div>
      ) : activeSubTab === 'plan' ? (
        <div className="agent-sections">
          {/* Summary Banner */}
          <div className="plan-banner">
            <div className="plan-banner-text">
              <span className="eyebrow">LATEST ANALYSIS · {fmtRelativeTime(plan.generatedAt)}</span>
              <p>{plan.summary}</p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenDeliverables}>
              Deliverables
            </button>
          </div>

          {/* Approval Gates */}
          {plan.approvals && plan.approvals.length > 0 && (
            <div className="agent-block">
              <div className="block-head">
                <ShieldCheckIcon size={15} className="accent-icon" />
                <h3>Approval gates</h3>
              </div>
              <div className="approval-list">
                {plan.approvals.map(gate => (
                  <div key={gate.id} className={`approval-card status-${gate.status}`}>
                    <div className="approval-copy">
                      <div className="approval-title-row">
                        <strong>{gate.title}</strong>
                        <span className={`state-tag tag-${gate.status}`}>
                          {gate.status === 'unavailable' ? 'FUTURE' : gate.status.toUpperCase()}
                        </span>
                      </div>
                      <p>{gate.description}</p>
                    </div>
                    {gate.live && (
                      <div className="approval-actions">
                        <button
                          type="button"
                          className={`btn btn-sm ${gate.status === 'approved' ? 'btn-primary' : 'btn-secondary'}`}
                          disabled={!gate.canAct || busy}
                          onClick={() => void onDecisionApproval(gate.id, 'approved')}
                        >
                          <CheckIcon size={13} />
                          <span>{gate.status === 'approved' ? 'Approved' : 'Approve'}</span>
                        </button>
                        {gate.canAct && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={busy || gate.status === 'rejected'}
                            onClick={() => void onDecisionApproval(gate.id, 'rejected')}
                          >
                            Hold
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Clarifications / Questions */}
          {plan.questions && plan.questions.length > 0 && (
            <div className="agent-block">
              <div className="block-head">
                <AlertIcon size={15} className="warn-icon" />
                <h3>Clarifications needed</h3>
                <span className="mono-meta">{plan.questions.filter(q => !q.answer).length} open</span>
              </div>
              <div className="question-list">
                {plan.questions.map(q => (
                  <div key={q.id} className={`question-card ${q.answer ? 'is-answered' : ''}`}>
                    <p className="question-prompt">{q.prompt}</p>
                    <p className="question-context">{q.context}</p>
                    <div className="question-options">
                      {q.options.map(opt => {
                        const selected = q.answer === opt;
                        return (
                          <button
                            key={opt}
                            type="button"
                            className={`option-chip ${selected ? 'is-selected' : ''}`}
                            disabled={busy}
                            onClick={() => void onAnswerQuestion(q.id, opt)}
                          >
                            {selected && <CheckIcon size={12} />}
                            <span>{opt}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Task Breakdown */}
          <div className="agent-block">
            <div className="block-head">
              <SparkIcon size={15} />
              <h3>Workflow breakdown</h3>
              <span className="mono-meta">
                {plan.tasks.filter(t => t.status === 'complete').length}/{plan.tasks.length} complete
              </span>
            </div>
            <div className="task-list">
              {plan.tasks.map((task, idx) => (
                <div key={task.id} className={`task-row status-${task.status}`}>
                  <span className={`task-index status-${task.status}`}>
                    {task.status === 'complete' ? <CheckIcon size={12} /> : idx + 1}
                  </span>
                  <div className="task-body">
                    <div className="task-title-line">
                      <strong>{task.title}</strong>
                      {task.tool && <code className="tool-chip">{task.tool}</code>}
                    </div>
                    <p>{task.detail}</p>
                  </div>
                  <span className={`state-tag tag-${task.status}`}>
                    {task.status === 'unavailable'
                      ? 'PLANNED'
                      : task.status.replace('_', ' ').toUpperCase()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : activeSubTab === 'activity' ? (
        <div className="agent-sections">
          <div className="agent-block">
            <div className="block-head">
              <TerminalIcon size={15} />
              <h3>Local tool execution log</h3>
              <span className="mono-meta">Real deterministic steps only</span>
            </div>
            <div className="tool-log">
              {(plan.toolLog ?? []).map(entry => (
                <div key={entry.id} className={`log-row log-${entry.status}`}>
                  <span className="log-time">{fmtClock(entry.timestamp)}</span>
                  <code className="log-tool">{entry.tool}</code>
                  <span className="log-msg">{entry.summary}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="agent-sections">
          <div className="agent-block">
            <div className="block-head">
              <ClockIcon size={15} />
              <h3>Revision history</h3>
              <span className="mono-meta">{history.length} saved snapshot(s)</span>
            </div>
            {history.length === 0 ? (
              <p className="muted-copy">No plan snapshots recorded yet.</p>
            ) : (
              <div className="history-list">
                {history.map(item => (
                  <div key={item.id} className="history-row">
                    <div className="history-top">
                      <span className="mono-meta">{fmtRelativeTime(item.createdAt)} · {fmtClock(item.createdAt)}</span>
                      {item.stats && (
                        <span className="mono-meta">
                          {item.stats.sources} src · {item.stats.enabledStreams} active streams
                        </span>
                      )}
                    </div>
                    <p className="history-instruction">
                      {item.instruction || <em>No directive text provided</em>}
                    </p>
                    <span className="history-summary">{item.summary}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
