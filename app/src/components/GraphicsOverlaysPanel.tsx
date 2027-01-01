import { useEffect, useState } from 'react';
import { api } from '../api';
import type {
  EdlDocument,
  GraphicItem,
  GraphicPosition,
  GraphicPreviewResponse
} from '../types';
import { AlertIcon, SparkIcon } from './Icons';

type GraphicsOverlaysPanelProps = {
  edl: EdlDocument;
  busy: boolean;
  onSaveGraphics: (graphics: GraphicItem[]) => Promise<void>;
};

const POSITIONS: GraphicPosition[] = [
  'bottom-left',
  'bottom-right',
  'top-left',
  'top-right',
  'center',
  'custom'
];

function makeId(prefix: string, existing: GraphicItem[]): string {
  const used = new Set(existing.map(g => g.id));
  let n = 1;
  while (used.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

export function GraphicsOverlaysPanel({ edl, busy, onSaveGraphics }: GraphicsOverlaysPanelProps) {
  const savedList = edl.graphics ?? [];
  const savedJson = JSON.stringify(savedList);

  const [drafts, setDrafts] = useState<GraphicItem[]>(() => savedList);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingSuggest, setLoadingSuggest] = useState(false);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<GraphicPreviewResponse | null>(null);
  const [previewTime, setPreviewTime] = useState<string>('');

  // Sync local drafts when EDL plan version changes
  useEffect(() => {
    setDrafts(edl.graphics ?? []);
    setPreviewData(null);
    setError(null);
  }, [edl.planId, edl.edlHash]); // eslint-disable-line react-hooks/exhaustive-deps

  const isDirty = JSON.stringify(drafts) !== savedJson;
  const totalDur = Math.max(0.5, edl.totalDurationSeconds || 1);
  const outW = edl.output?.width || 1920;
  const outH = edl.output?.height || 1080;

  async function handleDraftFromContext() {
    setLoadingSuggest(true);
    setError(null);
    try {
      const res = await api.suggestGraphics();
      setNote(`${res.provider.label}: ${res.note}`);
      setDrafts(prev => {
        const existingIds = new Set(prev.map(g => g.id));
        const additions = res.drafts.map(d => {
          let id = d.id;
          let n = 1;
          while (existingIds.has(id)) {
            id = `${d.type}-${n++}`;
          }
          existingIds.add(id);
          return { ...d, id };
        });
        return [...prev, ...additions];
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingSuggest(false);
    }
  }

  function handleAddCallout() {
    setError(null);
    const start = Math.min(Math.max(0, totalDur - 0.5), 1);
    const end = Math.min(totalDur, start + 3);
    const item: GraphicItem = {
      id: makeId('callout', drafts),
      type: 'callout',
      timelineIn: Number(start.toFixed(2)),
      timelineOut: Number(Math.max(start + 0.5, end).toFixed(2)),
      width: Math.max(220, Math.round(520 * Math.max(0.65, outW / 1920))),
      height: Math.max(76, Math.round(120 * Math.max(0.75, outW / 1920))),
      position: 'top-right',
      marginPx: 32,
      zIndex: 25,
      props: {
        title: 'Key Note',
        body: 'Edit supporting text before saving.',
        badge: 'NOTE',
        accentColor: '#a9ec66',
        backgroundColor: 'rgba(20, 23, 27, 0.94)',
        textColor: '#f4f6f8',
        animation: 'pop'
      }
    };
    setDrafts(prev => [...prev, item]);
  }

  function handleAddHighlight() {
    setError(null);
    const w = Math.max(160, Math.round(420 * Math.max(0.6, outW / 1920)));
    const h = Math.max(90, Math.round(220 * Math.max(0.6, outW / 1920)));
    const start = Math.min(Math.max(0, totalDur - 0.5), 1);
    const end = Math.min(totalDur, start + 3);
    const item: GraphicItem = {
      id: makeId('highlight', drafts),
      type: 'highlight',
      timelineIn: Number(start.toFixed(2)),
      timelineOut: Number(Math.max(start + 0.5, end).toFixed(2)),
      width: w,
      height: h,
      position: 'custom',
      x: Math.round((outW - w) / 2),
      y: Math.round((outH - h) / 2),
      marginPx: 0,
      zIndex: 20,
      props: {
        label: 'HIGHLIGHT (MANUAL)',
        color: '#a9ec66',
        backgroundColor: 'rgba(169, 236, 102, 0.14)',
        strokeWidth: 5,
        borderRadius: 12,
        animation: 'pulse'
      }
    };
    setDrafts(prev => [...prev, item]);
  }

  function patchDraft(id: string, patch: Partial<GraphicItem>) {
    setDrafts(prev => prev.map(g => (g.id === id ? { ...g, ...patch } : g)));
  }

  function patchProps(id: string, propPatch: Partial<GraphicItem['props']>) {
    setDrafts(prev =>
      prev.map(g => (g.id === id ? { ...g, props: { ...g.props, ...propPatch } } : g))
    );
  }

  function handleDelete(id: string) {
    setDrafts(prev => prev.filter(g => g.id !== id));
    if (previewData?.graphic.id === id) setPreviewData(null);
  }

  async function handlePreview(graphic: GraphicItem, customTime?: number) {
    setPreviewingId(graphic.id);
    setError(null);
    try {
      const res = await api.previewGraphic(graphic, customTime);
      setPreviewData(res);
      setPreviewTime(String(res.timelineSeconds));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPreviewingId(null);
    }
  }

  return (
    <section className="edl-panel" aria-label="Graphics overlays">
      <div className="panel-head-inline">
        <div className="panel-head-title">
          <h2>Graphics Overlays</h2>
          <span className="cap-chip is-live">
            <span className="cap-dot" />
            Deterministic drafts
          </span>
          <span className="cap-chip is-planned">
            <span className="cap-dot" />
            AI speech/vision detection <em>future</em>
          </span>
        </div>
        <span className="mono-meta">
          {drafts.length} overlay(s){isDirty ? ' · Unsaved changes' : ' · Saved in EDL'}
        </span>
      </div>

      <div className="gfx-toolbar">
        <button
          type="button"
          className="btn btn-secondary btn-xs"
          disabled={busy || loadingSuggest}
          onClick={() => void handleDraftFromContext()}
        >
          <SparkIcon size={12} />
          <span>{loadingSuggest ? 'Drafting…' : 'Draft from project context'}</span>
        </button>
        <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={handleAddCallout}>
          Add callout
        </button>
        <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={handleAddHighlight}>
          Add highlight
        </button>
        <div className="gfx-toolbar-spacer" />
        {isDirty && (
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            disabled={busy}
            onClick={() => {
              setDrafts(savedList);
              setError(null);
            }}
          >
            Discard unsaved
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary btn-xs"
          disabled={busy || !isDirty}
          onClick={() => void onSaveGraphics(drafts)}
          title="Saves graphics into a new EDL version and invalidates prior approval"
        >
          Save graphics to EDL
        </button>
      </div>

      {note && <p className="mono-meta gfx-note">{note}</p>}
      {error && (
        <div className="edl-warning-row sev-error">
          <AlertIcon size={13} />
          <span>{error}</span>
        </div>
      )}

      {drafts.length === 0 ? (
        <p className="mono-meta gfx-empty">
          No graphics overlays configured. Click <strong>Draft from project context</strong>, <strong>Add callout</strong>, or <strong>Add highlight</strong> to author local drafts. Unsaved drafts do not modify your EDL.
        </p>
      ) : (
        <div className="gfx-list">
          {drafts.map(g => (
            <article key={g.id} className="gfx-card">
              <div className="gfx-card-head">
                <div className="edl-seg-title">
                  <span className="mini-pill pill-selected">{g.type}</span>
                  <strong>{g.id}</strong>
                  <span className="mono-meta">
                    {g.timelineIn.toFixed(2)}s → {g.timelineOut.toFixed(2)}s · {g.width}×{g.height}
                  </span>
                </div>
                <div className="gfx-card-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={previewingId !== null}
                    onClick={() => void handlePreview(g)}
                  >
                    {previewingId === g.id ? 'Rendering preview…' : 'Preview frame'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => handleDelete(g.id)}>
                    Delete
                  </button>
                </div>
              </div>

              <div className="gfx-fields-grid">
                {(g.type === 'lower-third' || g.type === 'callout') && (
                  <label className="edl-field">
                    <span>Title</span>
                    <input
                      type="text"
                      value={g.props.title ?? ''}
                      onChange={e => patchProps(g.id, { title: e.target.value })}
                    />
                  </label>
                )}
                {g.type === 'lower-third' && (
                  <label className="edl-field">
                    <span>Subtitle</span>
                    <input
                      type="text"
                      value={g.props.subtitle ?? ''}
                      onChange={e => patchProps(g.id, { subtitle: e.target.value })}
                    />
                  </label>
                )}
                {g.type === 'callout' && (
                  <>
                    <label className="edl-field">
                      <span>Badge</span>
                      <input
                        type="text"
                        value={g.props.badge ?? ''}
                        onChange={e => patchProps(g.id, { badge: e.target.value })}
                      />
                    </label>
                    <label className="edl-field gfx-span-2">
                      <span>Body text</span>
                      <input
                        type="text"
                        value={g.props.body ?? ''}
                        onChange={e => patchProps(g.id, { body: e.target.value })}
                      />
                    </label>
                  </>
                )}
                {g.type === 'highlight' && (
                  <>
                    <label className="edl-field">
                      <span>Label</span>
                      <input
                        type="text"
                        value={g.props.label ?? ''}
                        onChange={e => patchProps(g.id, { label: e.target.value })}
                      />
                    </label>
                    <label className="edl-field">
                      <span>Stroke (px)</span>
                      <input
                        type="number"
                        min={1}
                        max={24}
                        value={g.props.strokeWidth ?? 5}
                        onChange={e => patchProps(g.id, { strokeWidth: Number(e.target.value) })}
                      />
                    </label>
                  </>
                )}

                <label className="edl-field">
                  <span>In (s)</span>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    max={totalDur}
                    value={g.timelineIn}
                    onChange={e => patchDraft(g.id, { timelineIn: Number(e.target.value) })}
                  />
                </label>
                <label className="edl-field">
                  <span>Out (s)</span>
                  <input
                    type="number"
                    step="0.1"
                    min={0.1}
                    max={totalDur}
                    value={g.timelineOut}
                    onChange={e => patchDraft(g.id, { timelineOut: Number(e.target.value) })}
                  />
                </label>
                <label className="edl-field">
                  <span>Position</span>
                  <select
                    value={g.position}
                    onChange={e => {
                      const pos = e.target.value as GraphicPosition;
                      patchDraft(
                        g.id,
                        pos === 'custom'
                          ? { position: pos, x: g.x ?? Math.round((outW - g.width) / 2), y: g.y ?? Math.round((outH - g.height) / 2) }
                          : { position: pos }
                      );
                    }}
                  >
                    {POSITIONS.map(p => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                </label>
                {g.position === 'custom' && (
                  <>
                    <label className="edl-field">
                      <span>X (px)</span>
                      <input
                        type="number"
                        value={g.x ?? 0}
                        onChange={e => patchDraft(g.id, { x: Number(e.target.value) })}
                      />
                    </label>
                    <label className="edl-field">
                      <span>Y (px)</span>
                      <input
                        type="number"
                        value={g.y ?? 0}
                        onChange={e => patchDraft(g.id, { y: Number(e.target.value) })}
                      />
                    </label>
                  </>
                )}
                <label className="edl-field">
                  <span>Width (px)</span>
                  <input
                    type="number"
                    min={32}
                    max={3840}
                    value={g.width}
                    onChange={e => patchDraft(g.id, { width: Number(e.target.value) })}
                  />
                </label>
                <label className="edl-field">
                  <span>Height (px)</span>
                  <input
                    type="number"
                    min={32}
                    max={2160}
                    value={g.height}
                    onChange={e => patchDraft(g.id, { height: Number(e.target.value) })}
                  />
                </label>
                <label className="edl-field">
                  <span>Animation</span>
                  <select
                    value={g.props.animation ?? 'fade'}
                    onChange={e => patchProps(g.id, { animation: e.target.value })}
                  >
                    {g.type === 'lower-third' && (
                      <>
                        <option value="slide">slide</option>
                        <option value="fade">fade</option>
                        <option value="none">none</option>
                      </>
                    )}
                    {g.type === 'callout' && (
                      <>
                        <option value="pop">pop</option>
                        <option value="slide">slide</option>
                        <option value="fade">fade</option>
                        <option value="none">none</option>
                      </>
                    )}
                    {g.type === 'highlight' && (
                      <>
                        <option value="pulse">pulse</option>
                        <option value="draw">draw</option>
                        <option value="fade">fade</option>
                        <option value="none">none</option>
                      </>
                    )}
                  </select>
                </label>
                <label className="edl-field">
                  <span>{g.type === 'highlight' ? 'Border color' : 'Accent color'}</span>
                  <input
                    type="text"
                    value={g.type === 'highlight' ? (g.props.color ?? '#a9ec66') : (g.props.accentColor ?? '#a9ec66')}
                    onChange={e =>
                      patchProps(
                        g.id,
                        g.type === 'highlight' ? { color: e.target.value } : { accentColor: e.target.value }
                      )
                    }
                  />
                </label>
              </div>
            </article>
          ))}
        </div>
      )}

      {previewData && (
        <div className="gfx-preview-box">
          <div className="gfx-preview-head">
            <span className="mono-meta">
              Preview <strong>{previewData.graphic.id}</strong> · Timeline {previewData.timelineSeconds.toFixed(3)}s · Seg #{previewData.frameInfo.segmentIndex}
              {previewData.frameInfo.baseMediaName ? ` · Base: ${previewData.frameInfo.baseMediaName} @ ${previewData.frameInfo.baseSourceTimeSeconds?.toFixed(3)}s` : ''}
              {previewData.frameInfo.presenterMediaName ? ` · PiP: ${previewData.frameInfo.presenterMediaName} @ ${previewData.frameInfo.presenterSourceTimeSeconds?.toFixed(3)}s` : ''}
              {previewData.frameInfo.transition ? ` · Transition: ${previewData.frameInfo.transition.type} (${Math.round(previewData.frameInfo.transition.progress * 100)}%)` : ''}
            </span>
            <div className="gfx-card-actions">
              <input
                type="number"
                className="gfx-time-input"
                step="0.25"
                min={0}
                max={totalDur}
                value={previewTime}
                onChange={e => setPreviewTime(e.target.value)}
                aria-label="Preview timeline timestamp seconds"
              />
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                disabled={previewingId !== null}
                onClick={() => {
                  const current = drafts.find(d => d.id === previewData.graphic.id) ?? previewData.graphic;
                  const t = Number(previewTime);
                  void handlePreview(current, Number.isFinite(t) ? t : undefined);
                }}
              >
                Refresh at time
              </button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setPreviewData(null)}>
                Close
              </button>
            </div>
          </div>

          <div
            className="gfx-preview-stage"
            style={{ aspectRatio: `${previewData.outputWidth} / ${previewData.outputHeight}` }}
          >
            <img
              className="gfx-preview-base"
              src={previewData.framePngDataUrl}
              alt={`Timeline frame at ${previewData.timelineSeconds.toFixed(2)}s`}
            />
            <img
              className="gfx-preview-overlay"
              src={previewData.graphicPngDataUrl}
              alt={`Graphic preview for ${previewData.graphic.id}`}
              style={{
                left: `${(previewData.coords.x / previewData.outputWidth) * 100}%`,
                top: `${(previewData.coords.y / previewData.outputHeight) * 100}%`,
                width: `${(previewData.graphic.width / previewData.outputWidth) * 100}%`,
                height: `${(previewData.graphic.height / previewData.outputHeight) * 100}%`
              }}
            />
          </div>
        </div>
      )}
    </section>
  );
}
