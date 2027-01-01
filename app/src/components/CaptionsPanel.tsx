import { useEffect, useState } from 'react';
import { api } from '../api';
import type {
  CaptionAlignment,
  CaptionCollision,
  CaptionCue,
  CaptionStyle,
  EdlDocument
} from '../types';
import { fmtDuration } from '../format';
import { AlertIcon, CheckIcon, SparkIcon } from './Icons';

type CaptionsPanelProps = {
  edl: EdlDocument;
  busy: boolean;
  onSaveCaptions: (captions: CaptionCue[], captionStyle: CaptionStyle) => Promise<void>;
};

const DEFAULT_STYLE: CaptionStyle = {
  presetId: 'clean_dark',
  fontFamily: 'Segoe UI',
  fontSizeRatio: 0.042,
  textColor: '#FFFFFF',
  outlineColor: '#000000',
  backgroundColor: '#000000',
  backgroundOpacity: 0.68,
  outlineWidth: 2,
  shadow: 0,
  bold: false,
  alignment: 'bottom-center',
  safeMarginBottomRatio: 0.065,
  safeMarginSideRatio: 0.07,
  maxCharsPerLine: 42,
  maxLines: 2
};

function makeCueId(existing: CaptionCue[]): string {
  const used = new Set(existing.map(c => c.id));
  let n = 1;
  while (used.has(`cap-manual-${n}`)) n++;
  return `cap-manual-${n}`;
}

export function CaptionsPanel({ edl, busy, onSaveCaptions }: CaptionsPanelProps) {
  const savedCues = edl.captions ?? [];
  const savedStyle: CaptionStyle = edl.overrides?.captionStyle ?? DEFAULT_STYLE;

  const [cues, setCues] = useState<CaptionCue[]>(() => savedCues);
  const [style, setStyle] = useState<CaptionStyle>(() => savedStyle);
  const [collisions, setCollisions] = useState<CaptionCollision[]>([]);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [previewCueId, setPreviewCueId] = useState<string | null>(null);

  useEffect(() => {
    setCues(edl.captions ?? []);
    setStyle(edl.overrides?.captionStyle ?? DEFAULT_STYLE);
    setValidationErrors([]);
    setCollisions([]);
    setError(null);
  }, [edl.planId, edl.edlHash]); // eslint-disable-line react-hooks/exhaustive-deps

  const isDirty =
    JSON.stringify(cues) !== JSON.stringify(savedCues) ||
    JSON.stringify(style) !== JSON.stringify(savedStyle);

  const totalDur = Math.max(0.5, edl.totalDurationSeconds || 1);
  const statusLabel =
    validationErrors.length > 0
      ? 'INVALID'
      : cues.length === 0
        ? 'ABSENT'
        : cues.every(c => c.reviewStatus === 'reviewed')
          ? 'REVIEWED'
          : cues.some(c => c.reviewStatus === 'needs_review')
            ? 'NEEDS REVIEW'
            : cues.some(c => c.reviewStatus === 'edited')
              ? 'EDITED'
              : 'GENERATED';

  const previewCue = cues.find(c => c.id === previewCueId) ?? cues[0] ?? null;

  async function handleGenerateFromTranscript() {
    setWorking(true);
    setError(null);
    setNote(null);
    try {
      const res = await api.generateCaptions({ style });
      setCues(res.captions);
      setCollisions(res.collisions ?? []);
      setValidationErrors([]);
      setNote(
        res.captions.length > 0
          ? `Generated ${res.captions.length} cue(s) from project transcript.${res.warnings.length ? ' ' + res.warnings.join(' ') : ''}`
          : res.warnings.join(' ') || 'No transcript segments available. Run Audio Intelligence first or add cues manually.'
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(false);
    }
  }

  async function handleValidate() {
    setWorking(true);
    setError(null);
    try {
      const res = await api.validateCaptions(cues, style);
      setValidationErrors(res.errors ?? []);
      setCollisions(res.collisions ?? []);
      setNote(
        res.valid
          ? `Captions valid (${res.normalized.length} cue(s), ${res.collisions.length} layout conflict(s)).`
          : `Found ${res.errors.length} validation error(s).`
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(false);
    }
  }

  async function handleExport(format: 'srt' | 'vtt') {
    setError(null);
    try {
      const res = await api.exportCaptions(cues, format);
      const blob = new Blob([res.content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `framepilot-edl-v${edl.version}-captions.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleSave() {
    setWorking(true);
    setError(null);
    try {
      const res = await api.validateCaptions(cues, style);
      if (!res.valid) {
        setValidationErrors(res.errors);
        setCollisions(res.collisions);
        return;
      }
      setValidationErrors([]);
      setCollisions(res.collisions);
      await onSaveCaptions(res.normalized, style);
      setNote('Captions saved to a new EDL version. Approval has been invalidated until explicitly re-approved.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(false);
    }
  }

  function addCue() {
    const lastEnd = cues.length > 0 ? cues[cues.length - 1].endSeconds : 0;
    const start = Math.min(Math.max(0, totalDur - 0.5), Number(lastEnd.toFixed(2)));
    const end = Number(Math.min(totalDur, start + 2.5).toFixed(2));
    const next: CaptionCue = {
      id: makeCueId(cues),
      text: 'New caption text',
      startSeconds: start,
      endSeconds: Math.max(start + 0.5, end),
      speaker: null,
      language: null,
      confidence: null,
      reviewStatus: 'edited',
      provenance: {
        source: 'manual',
        sourceId: null,
        streamId: null,
        segmentId: null,
        sourceStartSeconds: null,
        sourceEndSeconds: null,
        transcriptRefId: null
      }
    };
    setCues(prev => [...prev, next]);
    setPreviewCueId(next.id);
  }

  function updateCue(id: string, patch: Partial<CaptionCue>) {
    setCues(prev =>
      prev.map(c => (c.id === id ? { ...c, ...patch, reviewStatus: patch.reviewStatus ?? 'edited' } : c))
    );
  }

  function splitCue(id: string) {
    setCues(prev => {
      const idx = prev.findIndex(c => c.id === id);
      if (idx === -1) return prev;
      const cue = prev[idx];
      const words = cue.text.trim().split(/\s+/);
      if (words.length < 2) return prev;
      const midWord = Math.ceil(words.length / 2);
      const midTime = Number(((cue.startSeconds + cue.endSeconds) / 2).toFixed(3));
      const first: CaptionCue = {
        ...cue,
        text: words.slice(0, midWord).join(' '),
        endSeconds: Number((midTime - 0.01).toFixed(3)),
        reviewStatus: 'edited'
      };
      const second: CaptionCue = {
        ...cue,
        id: makeCueId(prev),
        text: words.slice(midWord).join(' '),
        startSeconds: midTime,
        reviewStatus: 'edited'
      };
      const copy = [...prev];
      copy.splice(idx, 1, first, second);
      return copy;
    });
  }

  function mergeWithNext(id: string) {
    setCues(prev => {
      const idx = prev.findIndex(c => c.id === id);
      if (idx === -1 || idx >= prev.length - 1) return prev;
      const cur = prev[idx];
      const nxt = prev[idx + 1];
      const merged: CaptionCue = {
        ...cur,
        text: `${cur.text.trim()} ${nxt.text.trim()}`.trim(),
        endSeconds: nxt.endSeconds,
        reviewStatus: 'edited'
      };
      const copy = [...prev];
      copy.splice(idx, 2, merged);
      return copy;
    });
  }

  function deleteCue(id: string) {
    setCues(prev => prev.filter(c => c.id !== id));
  }

  return (
    <section className="captions-panel">
      <div className="panel-head-inline">
        <div className="panel-head-title">
          <SparkIcon size={16} />
          <h2>Captions &amp; Subtitles</h2>
          <span className={`state-tag ${statusLabel === 'INVALID' ? 'tag-rejected' : statusLabel === 'REVIEWED' ? 'tag-complete' : statusLabel === 'ABSENT' ? 'tag-unavailable' : 'tag-needs_input'}`}>
            {statusLabel}
          </span>
          {isDirty && <span className="mini-pill pill-warn">UNSAVED CHANGES</span>}
        </div>
        <span className="mono-meta">
          {cues.length} cue(s) · burned-in ASS · EDL v{edl.version} ({edl.approval.status})
        </span>
      </div>

      <div className="captions-toolbar">
        <button type="button" className="btn btn-secondary btn-sm" disabled={working || busy} onClick={() => void handleGenerateFromTranscript()}>
          Generate from transcript
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={working || busy} onClick={addCue}>
          Add cue
        </button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={working || busy || cues.length === 0} onClick={() => void handleValidate()}>
          Validate &amp; check conflicts
        </button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={cues.length === 0} onClick={() => void handleExport('srt')}>
          Export SRT
        </button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={cues.length === 0} onClick={() => void handleExport('vtt')}>
          Export VTT
        </button>
        <button type="button" className="btn btn-primary btn-sm" disabled={working || busy || !isDirty} onClick={() => void handleSave()}>
          Save captions to EDL
        </button>
      </div>

      <div className="captions-style-row">
        <label>
          <span>Style preset</span>
          <select
            value={style.presetId}
            onChange={e =>
              setStyle(prev => ({
                ...prev,
                presetId: e.target.value as CaptionStyle['presetId']
              }))
            }
          >
            <option value="clean_dark">Clean Dark Box</option>
            <option value="high_contrast">High Contrast Outline</option>
            <option value="subtle_bar">Compact Subtle Bar</option>
          </select>
        </label>
        <label>
          <span>Placement</span>
          <select
            value={style.alignment}
            onChange={e =>
              setStyle(prev => ({
                ...prev,
                alignment: e.target.value as CaptionAlignment
              }))
            }
          >
            <option value="bottom-center">Bottom center</option>
            <option value="top-center">Top center</option>
            <option value="bottom-left">Bottom left</option>
            <option value="bottom-right">Bottom right</option>
          </select>
        </label>
        <label>
          <span>Size ratio</span>
          <input
            type="number"
            step="0.004"
            min="0.022"
            max="0.09"
            value={style.fontSizeRatio}
            onChange={e => setStyle(prev => ({ ...prev, fontSizeRatio: Number(e.target.value) || 0.042 }))}
          />
        </label>
        <label>
          <span>Safe margin</span>
          <input
            type="number"
            step="0.01"
            min="0.02"
            max="0.25"
            value={style.safeMarginBottomRatio}
            onChange={e => setStyle(prev => ({ ...prev, safeMarginBottomRatio: Number(e.target.value) || 0.065 }))}
          />
        </label>
      </div>

      {note && <p className="mono-meta">{note}</p>}
      {error && <p className="render-error-line">{error}</p>}

      {validationErrors.length > 0 && (
        <div className="exec-validation-box is-fail">
          <strong>Caption validation errors:</strong>
          {validationErrors.map((err, i) => (
            <span key={i} className="mono-meta">• {err}</span>
          ))}
        </div>
      )}

      {collisions.length > 0 && (
        <div className="output-checks">
          {collisions.map((col, i) => (
            <span key={i} className="mini-pill pill-warn">
              <AlertIcon size={11} /> {col.message}
            </span>
          ))}
        </div>
      )}

      {previewCue && (
        <div className={`captions-preview-stage align-${style.alignment}`}>
          <span className="captions-preview-label">
            Frame preview · {edl.output.width}×{edl.output.height} · {fmtDuration(previewCue.startSeconds)} → {fmtDuration(previewCue.endSeconds)}
          </span>
          <div
            className="captions-preview-box"
            style={{
              color: style.textColor,
              backgroundColor:
                style.presetId === 'high_contrast'
                  ? 'transparent'
                  : `rgba(0,0,0,${style.backgroundOpacity})`,
              fontWeight: style.bold || style.presetId === 'high_contrast' ? 700 : 400,
              textShadow: style.presetId === 'high_contrast' ? '0 2px 4px rgba(0,0,0,0.95)' : 'none'
            }}
          >
            {previewCue.speaker ? `${previewCue.speaker}: ` : ''}
            {previewCue.text}
          </div>
        </div>
      )}

      {cues.length === 0 ? (
        <p className="mono-meta">No captions configured. Generate from project transcript or add cues manually. Saving empty captions keeps no-caption rendering unchanged.</p>
      ) : (
        <div className="captions-cue-list">
          {cues.map((cue, idx) => (
            <article key={cue.id} className="captions-cue-row" onClick={() => setPreviewCueId(cue.id)}>
              <div className="captions-cue-head">
                <span className="mono-meta">
                  #{idx + 1} · {cue.id}
                  {cue.provenance?.source ? ` · ${cue.provenance.source}` : ''}
                </span>
                <div className="output-head-actions">
                  <span className={`mini-pill ${cue.reviewStatus === 'reviewed' ? 'pill-ready' : cue.reviewStatus === 'needs_review' ? 'pill-warn' : ''}`}>
                    {cue.reviewStatus.toUpperCase()}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={e => {
                      e.stopPropagation();
                      updateCue(cue.id, { reviewStatus: 'reviewed' });
                    }}
                  >
                    <CheckIcon size={12} /> Mark reviewed
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); splitCue(cue.id); }}>
                    Split
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={idx >= cues.length - 1}
                    onClick={e => { e.stopPropagation(); mergeWithNext(cue.id); }}
                  >
                    Merge
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); deleteCue(cue.id); }}>
                    Delete
                  </button>
                </div>
              </div>
              <div className="captions-cue-fields">
                <label className="cue-time">
                  <span>In (s)</span>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    value={cue.startSeconds}
                    onChange={e => updateCue(cue.id, { startSeconds: Number(e.target.value) })}
                  />
                </label>
                <label className="cue-time">
                  <span>Out (s)</span>
                  <input
                    type="number"
                    step="0.1"
                    min="0.1"
                    value={cue.endSeconds}
                    onChange={e => updateCue(cue.id, { endSeconds: Number(e.target.value) })}
                  />
                </label>
                <label className="cue-speaker">
                  <span>Speaker (optional)</span>
                  <input
                    type="text"
                    value={cue.speaker ?? ''}
                    placeholder="None"
                    onChange={e => updateCue(cue.id, { speaker: e.target.value.trim() || null })}
                  />
                </label>
              </div>
              <textarea
                rows={2}
                value={cue.text}
                onChange={e => updateCue(cue.id, { text: e.target.value })}
              />
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
