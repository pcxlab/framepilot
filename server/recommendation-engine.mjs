import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createEmptyUnifiedDocument, mapExistingIntelligenceToUnified, validateUnderstandingDocument } from './content-intel.mjs';
import { buildProposedEdl } from './proposed-edl.mjs';
import { classifySyncVerification } from './sync.mjs';

export const RECOMMENDATION_ENGINE_SCHEMA_VERSION = '1.0.0';
export const ENGINE_CATEGORIES = ['pacing', 'audio', 'visual', 'presentation', 'timeline_sync'];
export const ENGINE_SEVERITIES = ['info', 'low', 'medium', 'high'];
export const ENGINE_FINDING_KINDS = ['verified', 'inferred', 'requires_review'];
export const ENGINE_CONFIDENCE_LEVELS = ['low', 'medium', 'high', 'uncalibrated'];

export class RecommendationEngineError extends Error {
  constructor(message, statusCode = 400, code = 'RECOMMENDATION_ENGINE_ERROR') {
    super(message);
    this.name = 'RecommendationEngineError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function recommendationsFilePath(workspaceDir, projectId) {
  return path.join(workspaceDir, projectId, 'recommendations.json');
}

function deterministicRecId({ projectId, category, type, startTime, endTime, refIds }) {
  const payload = JSON.stringify({
    projectId: projectId ?? 'unknown',
    category,
    type,
    startTime: roundSecOrNull(startTime),
    endTime: roundSecOrNull(endTime),
    refIds: [...(refIds ?? [])].sort()
  });
  return `rec-${createHash('sha256').update(payload).digest('hex').slice(0, 12)}`;
}

/**
 * Deterministic, provider-independent recommendation provider.
 * Uses strictly available evidence from content understanding, real FFmpeg intelligence,
 * EDL segments, and sync records. Never invents problems or invokes external AI APIs.
 */
export function createDeterministicRecommendationProvider(options = {}) {
  const longSilenceThreshold = options.longSilenceSeconds ?? 2.0;
  const excessPauseThreshold = options.excessPauseSeconds ?? 0.8;
  const freezeThreshold = options.freezeSeconds ?? 2.5;
  const longFreezeThreshold = options.longFreezeSeconds ?? 6.0;
  const presenterGapThreshold = options.presenterGapSeconds ?? 5.0;

  return {
    id: 'deterministic',
    kind: 'deterministic',
    label: 'Deterministic Evidence-Backed Recommendation Engine (no external AI)',
    async generate({ project, understanding, intelligence }) {
      const projectId = project?.id ?? understanding?.projectId ?? 'unknown';
      const now = new Date().toISOString();
      const recs = [];
      const streamLookup = buildStreamLookup(project);

      const makeRec = ({
        category,
        type,
        actionType,
        title,
        description,
        severity,
        confidence,
        findingKind,
        startTime,
        endTime,
        rationale,
        evidence,
        sourceReferences = []
      }) => {
        const sTime = roundSecOrNull(startTime);
        const eTime = roundSecOrNull(endTime);
        const refIds = evidence.map(e => e.refId);
        recs.push({
          id: deterministicRecId({ projectId, category, type, startTime: sTime, endTime: eTime, refIds }),
          projectId,
          category,
          type,
          actionType,
          title,
          description,
          severity,
          confidence,
          findingKind,
          startTime: sTime,
          endTime: eTime,
          rationale,
          evidence,
          sourceReferences,
          status: 'pending',
          autoApply: false,
          createdAt: now
        });
      };

      // A. Silence and pacing
      const pauses = (understanding.audioEvents ?? []).filter(e => e.eventType === 'pause');
      for (const p of pauses) {
        const dur = Number(p.durationSeconds ?? 0);
        if (dur >= longSilenceThreshold) {
          makeRec({
            category: 'pacing',
            type: 'long_silence',
            actionType: 'trim_pause',
            title: `Tighten ${roundSec(dur)}s silence`,
            description: `Detected silence lasting ${roundSec(dur)}s in the analyzed audio stream.`,
            severity: dur >= 4.0 ? 'high' : 'medium',
            confidence: { level: 'high', score: 0.85, basis: 'deterministic-silencedetect-duration' },
            findingKind: 'verified',
            startTime: p.timelineStartSeconds ?? p.sourceStartSeconds,
            endTime: p.timelineEndSeconds ?? p.sourceEndSeconds,
            rationale: 'Long silent intervals can stall tutorial pacing; verify before trimming.',
            evidence: [makeAudioEvidence('audioEvent', p, `silence/pause ${roundSec(dur)}s (${p.method})`)],
            sourceReferences: lookupRef(streamLookup, p.sourceId, p.streamId)
          });
        } else if (dur >= excessPauseThreshold) {
          makeRec({
            category: 'pacing',
            type: 'excessive_pause',
            actionType: 'trim_pause',
            title: `Review ${roundSec(dur)}s pause`,
            description: `Pause of ${roundSec(dur)}s detected between speech segments.`,
            severity: 'low',
            confidence: { level: 'medium', score: 0.65, basis: 'deterministic-silencedetect-threshold' },
            findingKind: 'inferred',
            startTime: p.timelineStartSeconds ?? p.sourceStartSeconds,
            endTime: p.timelineEndSeconds ?? p.sourceEndSeconds,
            rationale: 'Multiple moderate pauses may reduce flow depending on speaking style.',
            evidence: [makeAudioEvidence('audioEvent', p, `pause ${roundSec(dur)}s (${p.method})`)],
            sourceReferences: lookupRef(streamLookup, p.sourceId, p.streamId)
          });
        }
      }

      // Check overall pause-density pacing concern only when enough audio evidence exists
      const speechEvents = (understanding.audioEvents ?? []).filter(e => e.eventType === 'speech');
      if (pauses.length >= 4 && speechEvents.length > 0) {
        const totalPause = pauses.reduce((acc, p) => acc + Number(p.durationSeconds ?? 0), 0);
        const totalSpeech = speechEvents.reduce((acc, s) => acc + Number(s.durationSeconds ?? 0), 0);
        const total = totalPause + totalSpeech;
        if (total >= 15 && totalPause / total >= 0.35) {
          const firstStart = pauses[0].timelineStartSeconds ?? pauses[0].sourceStartSeconds;
          const lastEnd = pauses[pauses.length - 1].timelineEndSeconds ?? pauses[pauses.length - 1].sourceEndSeconds;
          makeRec({
            category: 'pacing',
            type: 'poor_pacing_density',
            actionType: 'trim_pause',
            title: `High pause density (${Math.round((totalPause / total) * 100)}% silence)`,
            description: `Cumulative silence accounts for ${roundSec(totalPause)}s across ${pauses.length} detected pauses.`,
            severity: 'medium',
            confidence: { level: 'medium', score: 0.6, basis: 'speech-to-silence-ratio' },
            findingKind: 'inferred',
            startTime: firstStart,
            endTime: lastEnd,
            rationale: 'High silence ratio can indicate dead air or hesitant takes worth reviewing for pacing edits.',
            evidence: pauses.slice(0, 5).map(p => makeAudioEvidence('audioEvent', p, `pause ${roundSec(p.durationSeconds)}s`)),
            sourceReferences: lookupRef(streamLookup, pauses[0].sourceId, pauses[0].streamId)
          });
        }
      }

      // B. Audio (evidence-backed only — never invent loudness metrics)
      if (intelligence?.audioSource && intelligence?.silence?.status === 'failed') {
        makeRec({
          category: 'audio',
          type: 'audio_analysis_incomplete',
          actionType: 'review_audio',
          title: 'Silence analysis incomplete',
          description: `Audio silence detection failed: ${intelligence.silence.error ?? 'unknown error'}.`,
          severity: 'medium',
          confidence: { level: 'high', score: 0.9, basis: 'explicit-pipeline-error' },
          findingKind: 'verified',
          startTime: 0,
          endTime: intelligence.audioSource.durationSeconds ?? null,
          rationale: 'Missing silence metrics leave potential gaps or dead air uninspected.',
          evidence: [{
            kind: 'pipeline_status',
            refId: `silence-status-${intelligence.audioSource.streamId}`,
            sourceId: intelligence.audioSource.mediaId,
            streamId: intelligence.audioSource.streamId,
            sourceStartSeconds: 0,
            sourceEndSeconds: intelligence.audioSource.durationSeconds ?? null,
            timelineStartSeconds: null,
            timelineEndSeconds: null,
            detail: intelligence.silence.error ?? 'silencedetect failed'
          }],
          sourceReferences: lookupRef(streamLookup, intelligence.audioSource.mediaId, intelligence.audioSource.streamId)
        });
      }
      if (project?.edl?.segments) {
        for (const seg of project.edl.segments) {
          if (seg.audio?.muted) {
            makeRec({
              category: 'audio',
              type: 'audio_discontinuity',
              actionType: 'review_audio',
              title: `Muted/missing audio in ${seg.id}`,
              description: `Segment ${seg.id} has no active primary audio source.`,
              severity: 'high',
              confidence: { level: 'high', score: 0.95, basis: 'edl-segment-muted-state' },
              findingKind: 'verified',
              startTime: seg.timelineIn,
              endTime: seg.timelineOut,
              rationale: 'Unexpected muted segments break continuous audio delivery unless intentional.',
              evidence: [{
                kind: 'edl_segment',
                refId: seg.id,
                sourceId: null,
                streamId: null,
                sourceStartSeconds: null,
                sourceEndSeconds: null,
                timelineStartSeconds: seg.timelineIn,
                timelineEndSeconds: seg.timelineOut,
                detail: `audio.muted=true in ${seg.id}`
              }],
              sourceReferences: []
            });
          }
        }
      }

      // C. Visual
      for (const fr of understanding.freezes ?? []) {
        const dur = Number(fr.durationSeconds ?? 0);
        if (dur >= freezeThreshold) {
          makeRec({
            category: 'visual',
            type: 'freeze_frame',
            actionType: 'trim_freeze',
            title: `Review static visual section (${roundSec(dur)}s)`,
            description: `Frame remained virtually static for ${roundSec(dur)}s.`,
            severity: dur >= longFreezeThreshold ? 'medium' : 'low',
            confidence: { level: 'high', score: 0.8, basis: 'deterministic-freezedetect-duration' },
            findingKind: 'requires_review',
            startTime: fr.timelineStartSeconds ?? fr.sourceStartSeconds,
            endTime: fr.timelineEndSeconds ?? fr.sourceEndSeconds,
            rationale: 'Static sections may be intentional slides/reading time or idle waits; review in context.',
            evidence: [{
              kind: 'freeze',
              refId: fr.id,
              sourceId: fr.sourceId,
              streamId: fr.streamId,
              sourceStartSeconds: fr.sourceStartSeconds,
              sourceEndSeconds: fr.sourceEndSeconds,
              timelineStartSeconds: fr.timelineStartSeconds ?? null,
              timelineEndSeconds: fr.timelineEndSeconds ?? null,
              detail: `freeze ${roundSec(dur)}s (${fr.method})`
            }],
            sourceReferences: lookupRef(streamLookup, fr.sourceId, fr.streamId)
          });
        }
      }

      for (const blk of understanding.blacks ?? []) {
        const dur = Number(blk.durationSeconds ?? 0);
        makeRec({
          category: 'visual',
          type: 'black_frame',
          actionType: 'review_black',
          title: `Inspect black section (${roundSec(dur)}s)`,
          description: `Black frames detected for ${roundSec(dur)}s.`,
          severity: dur >= 1.0 ? 'high' : 'medium',
          confidence: { level: 'high', score: 0.9, basis: 'deterministic-blackdetect' },
          findingKind: 'verified',
          startTime: blk.timelineStartSeconds ?? blk.sourceStartSeconds,
          endTime: blk.timelineEndSeconds ?? blk.sourceEndSeconds,
          rationale: 'Unintended black frames look like render errors or missing source coverage.',
          evidence: [{
            kind: 'black',
            refId: blk.id,
            sourceId: blk.sourceId,
            streamId: blk.streamId,
            sourceStartSeconds: blk.sourceStartSeconds,
            sourceEndSeconds: blk.sourceEndSeconds,
            timelineStartSeconds: blk.timelineStartSeconds ?? null,
            timelineEndSeconds: blk.timelineEndSeconds ?? null,
            detail: `black ${roundSec(dur)}s (${blk.method})`
          }],
          sourceReferences: lookupRef(streamLookup, blk.sourceId, blk.streamId)
        });
      }

      const shots = understanding.shotBoundaries ?? [];
      for (const sb of shots) {
        if (typeof sb.score === 'number' && sb.score >= 18) {
          makeRec({
            category: 'visual',
            type: 'scene_transition',
            actionType: 'review_transition',
            title: `Major visual change (score ${roundSec(sb.score)})`,
            description: `Strong scene change detected at ${roundSec(sb.timelineTimeSeconds ?? sb.sourceTimeSeconds)}s.`,
            severity: 'info',
            confidence: { level: 'medium', score: Math.min(0.95, roundSec(sb.score / 50)), basis: 'ffmpeg-scdet-score' },
            findingKind: 'inferred',
            startTime: sb.timelineTimeSeconds ?? sb.sourceTimeSeconds,
            endTime: sb.timelineTimeSeconds ?? sb.sourceTimeSeconds,
            rationale: 'Significant screen/camera transitions often mark natural edit boundaries or chapter starts.',
            evidence: [{
              kind: 'shotBoundary',
              refId: sb.id,
              sourceId: sb.sourceId,
              streamId: sb.streamId,
              sourceStartSeconds: sb.sourceTimeSeconds,
              sourceEndSeconds: sb.sourceTimeSeconds,
              timelineStartSeconds: sb.timelineTimeSeconds ?? null,
              timelineEndSeconds: sb.timelineTimeSeconds ?? null,
              detail: `scdet score ${roundSec(sb.score)} (${sb.method})`
            }],
            sourceReferences: lookupRef(streamLookup, sb.sourceId, sb.streamId)
          });
        }
      }

      // D. Presentation (presenter gaps, lower-third/callout/highlight opportunities)
      if (project?.edl?.segments) {
        for (const seg of project.edl.segments) {
          const segDur = Number(seg.durationSeconds ?? (seg.timelineOut - seg.timelineIn));
          if (seg.layout === 'screen-full' && !seg.presenter?.visible && segDur >= presenterGapThreshold) {
            makeRec({
              category: 'presentation',
              type: 'presenter_gap',
              actionType: 'review_transition',
              title: `Long presenter-free section (${roundSec(segDur)}s)`,
              description: `Segment ${seg.id} holds Screen Primary without Presenter PiP for ${roundSec(segDur)}s.`,
              severity: 'info',
              confidence: { level: 'high', score: 0.85, basis: 'edl-layout-coverage' },
              findingKind: 'requires_review',
              startTime: seg.timelineIn,
              endTime: seg.timelineOut,
              rationale: 'Long screen-only sections may benefit from callouts or visual emphasis to keep viewer engagement.',
              evidence: [{
                kind: 'edl_segment',
                refId: seg.id,
                sourceId: seg.video?.mediaId ?? null,
                streamId: seg.video?.streamId ?? null,
                sourceStartSeconds: seg.video?.sourceIn ?? null,
                sourceEndSeconds: seg.video?.sourceOut ?? null,
                timelineStartSeconds: seg.timelineIn,
                timelineEndSeconds: seg.timelineOut,
                detail: `layout=${seg.layout}, presenter unavailable for ${roundSec(segDur)}s`
              }],
              sourceReferences: seg.video ? lookupRef(streamLookup, seg.video.mediaId, seg.video.streamId) : []
            });
          }
        }
      }

      for (const topic of understanding.topics ?? []) {
        makeRec({
          category: 'presentation',
          type: 'chapter_opportunity',
          actionType: 'add_chapter',
          title: `Add chapter: ${topic.title}`,
          description: topic.summary || `Topic boundary starting at ${roundSec(topic.timelineStartSeconds ?? topic.sourceStartSeconds)}s.`,
          severity: 'info',
          confidence: { level: 'uncalibrated', score: null, basis: `topic-from-${topic.basis}` },
          findingKind: 'requires_review',
          startTime: topic.timelineStartSeconds ?? topic.sourceStartSeconds,
          endTime: topic.timelineEndSeconds ?? topic.sourceEndSeconds,
          rationale: 'Clear chapter markers improve navigation across multi-topic recordings.',
          evidence: [{
            kind: 'topic',
            refId: topic.id,
            sourceId: null,
            streamId: null,
            sourceStartSeconds: topic.sourceStartSeconds ?? null,
            sourceEndSeconds: topic.sourceEndSeconds ?? null,
            timelineStartSeconds: topic.timelineStartSeconds ?? null,
            timelineEndSeconds: topic.timelineEndSeconds ?? null,
            detail: `topic (${topic.basis}): ${topic.title}`
          }],
          sourceReferences: []
        });
      }

      for (const hl of understanding.highlights ?? []) {
        const mappedAction =
          hl.kind === 'highlight' ? 'add_highlight' : hl.kind === 'chapter' ? 'add_chapter' : 'add_callout';
        makeRec({
          category: 'presentation',
          type: `${hl.kind}_opportunity`,
          actionType: mappedAction,
          title: `Graphic opportunity: ${hl.title}`,
          description: hl.reason,
          severity: 'info',
          confidence: { level: 'uncalibrated', score: null, basis: `highlight-from-${hl.basis}` },
          findingKind: 'requires_review',
          startTime: hl.timelineStartSeconds,
          endTime: hl.timelineEndSeconds,
          rationale: 'Visual callouts or emphasis can draw viewer attention during key moments.',
          evidence: [{
            kind: 'highlight',
            refId: hl.id,
            sourceId: null,
            streamId: null,
            sourceStartSeconds: null,
            sourceEndSeconds: null,
            timelineStartSeconds: hl.timelineStartSeconds ?? null,
            timelineEndSeconds: hl.timelineEndSeconds ?? null,
            detail: `highlight (${hl.basis}): ${hl.reason}`
          }],
          sourceReferences: []
        });
      }

      // E. Timeline and synchronization
      if (project?.sync?.results) {
        for (const [streamId, sr] of Object.entries(project.sync.results)) {
          const state = classifySyncVerification(sr);
          if (state === 'manual_unverified' || state === 'needs_review' || state === 'unaligned') {
            const sev = state === 'unaligned' ? 'high' : 'medium';
            makeRec({
              category: 'timeline_sync',
              type: 'sync_uncertainty',
              actionType: 'review_sync',
              title: `Verify alignment for ${sr.mediaName ?? streamId} #${sr.streamIndex ?? 0}`,
              description: `Stream synchronization state is "${state}" (offset ${sr.offsetSeconds ?? 'none'}s).`,
              severity: sev,
              confidence: { level: 'high', score: 0.9, basis: 'sync-verification-provenance' },
              findingKind: 'verified',
              startTime: typeof sr.offsetSeconds === 'number' ? Math.max(0, sr.offsetSeconds) : null,
              endTime: null,
              rationale: 'Unverified or ambiguous synchronization offsets can cause audible/visual drift if used in final edits.',
              evidence: [{
                kind: 'sync_record',
                refId: streamId,
                sourceId: sr.mediaId ?? null,
                streamId,
                sourceStartSeconds: null,
                sourceEndSeconds: null,
                timelineStartSeconds: typeof sr.offsetSeconds === 'number' ? sr.offsetSeconds : null,
                timelineEndSeconds: null,
                detail: `verificationState=${state}, method=${sr.method ?? 'unknown'}, offset=${sr.offsetSeconds ?? 'null'}`
              }],
              sourceReferences: lookupRef(streamLookup, sr.mediaId, streamId)
            });
          }
        }
      }

      if (project?.edl?.segments && project.edl.segments.length > 1) {
        for (let i = 1; i < project.edl.segments.length; i++) {
          const prev = project.edl.segments[i - 1];
          const cur = project.edl.segments[i];
          const gap = cur.timelineIn - prev.timelineOut;
          if (Math.abs(gap) > 0.05) {
            makeRec({
              category: 'timeline_sync',
              type: 'timeline_discontinuity',
              actionType: 'review_transition',
              title: `Timeline ${gap > 0 ? 'gap' : 'overlap'} between ${prev.id} and ${cur.id}`,
              description: `Detected ${roundSec(Math.abs(gap))}s ${gap > 0 ? 'gap' : 'overlap'} at ${roundSec(prev.timelineOut)}s.`,
              severity: gap < 0 ? 'high' : 'medium',
              confidence: { level: 'high', score: 0.95, basis: 'edl-boundary-arithmetic' },
              findingKind: 'verified',
              startTime: Math.min(prev.timelineOut, cur.timelineIn),
              endTime: Math.max(prev.timelineOut, cur.timelineIn),
              rationale: 'Unintended gaps or overlaps affect continuity and render validation.',
              evidence: [{
                kind: 'edl_boundary',
                refId: `${prev.id}->${cur.id}`,
                sourceId: null,
                streamId: null,
                sourceStartSeconds: null,
                sourceEndSeconds: null,
                timelineStartSeconds: Math.min(prev.timelineOut, cur.timelineIn),
                timelineEndSeconds: Math.max(prev.timelineOut, cur.timelineIn),
                detail: `prev.out=${prev.timelineOut}, cur.in=${cur.timelineIn}, delta=${roundSec(gap)}s`
              }],
              sourceReferences: []
            });
          }
        }
      }

      return recs;
    }
  };
}

/**
 * Validates a recommendation record strictly against the engine contract.
 */
export function validateEngineRecommendation(rec) {
  const errors = [];
  if (!rec || typeof rec !== 'object') return ['Recommendation must be an object.'];
  for (const key of ['id', 'projectId', 'type', 'title', 'description', 'rationale', 'status', 'createdAt']) {
    if (!rec[key] || typeof rec[key] !== 'string') errors.push(`${key} must be a non-empty string.`);
  }
  if (!ENGINE_CATEGORIES.includes(rec.category)) errors.push(`Invalid category "${rec.category}".`);
  if (!ENGINE_SEVERITIES.includes(rec.severity)) errors.push(`Invalid severity "${rec.severity}".`);
  if (!ENGINE_FINDING_KINDS.includes(rec.findingKind)) errors.push(`Invalid findingKind "${rec.findingKind}".`);
  if (!rec.confidence || !ENGINE_CONFIDENCE_LEVELS.includes(rec.confidence.level)) {
    errors.push('confidence.level is required and must be valid.');
  } else if (rec.confidence.score !== null) {
    if (typeof rec.confidence.score !== 'number' || !Number.isFinite(rec.confidence.score) || rec.confidence.score < 0 || rec.confidence.score > 1) {
      errors.push('confidence.score must be null or in [0, 1].');
    }
  }
  if (!Array.isArray(rec.evidence) || rec.evidence.length === 0) {
    errors.push('evidence must contain at least one item.');
  }
  if (!Array.isArray(rec.sourceReferences)) errors.push('sourceReferences must be an array.');
  if (rec.autoApply !== false) errors.push('autoApply must be false.');
  return errors;
}

const engineProviderRegistry = new Map();
registerRecommendationProvider(createDeterministicRecommendationProvider());

export function registerRecommendationProvider(provider) {
  if (!provider || typeof provider.id !== 'string' || typeof provider.generate !== 'function') {
    throw new RecommendationEngineError('Provider must define id and generate().', 400, 'INVALID_PROVIDER');
  }
  engineProviderRegistry.set(provider.id, provider);
}

export function getRecommendationProvider(id = 'deterministic') {
  return engineProviderRegistry.get(id) ?? null;
}

export function listRecommendationProviders() {
  return Array.from(engineProviderRegistry.values()).map(p => ({
    id: p.id,
    kind: p.kind,
    label: p.label
  }));
}

/**
 * Loads persisted engine recommendations for a specific project (`workspace/<projectId>/recommendations.json`).
 */
export async function loadProjectRecommendations(workspaceDir, projectId) {
  if (!projectId) return null;
  try {
    const raw = JSON.parse(await fs.readFile(recommendationsFilePath(workspaceDir, projectId), 'utf8'));
    if (!raw || raw.projectId !== projectId) return null;
    return raw;
  } catch {
    return null;
  }
}

export async function saveProjectRecommendations(workspaceDir, projectId, doc) {
  const dir = path.join(workspaceDir, projectId);
  await fs.mkdir(dir, { recursive: true });
  const fp = recommendationsFilePath(workspaceDir, projectId);
  const tmp = `${fp}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
  await fs.rename(tmp, fp);
  return doc;
}

/**
 * Runs the provider-independent recommendation engine against content understanding / intelligence,
 * deduplicates against existing saved recommendations, persists separately from `project.edl`,
 * and NEVER modifies EDL or synchronization data.
 */
export async function runRecommendationEngine({
  project,
  understanding = null,
  intelligence = null,
  workspaceDir = null,
  providerId = 'deterministic',
  provider = null,
  persist = true
}) {
  if (!project?.id) {
    throw new RecommendationEngineError('Project ID is required.', 400, 'NO_PROJECT');
  }

  const active = provider ?? getRecommendationProvider(providerId);
  if (!active) {
    throw new RecommendationEngineError(
      `Unknown recommendation provider "${providerId}". Available: ${Array.from(engineProviderRegistry.keys()).join(', ')}.`,
      400,
      'UNKNOWN_PROVIDER'
    );
  }

  // Require real understanding OR usable intelligence — never invent analysis from nothing
  let inputUnderstanding = understanding;
  if (!inputUnderstanding) {
    if (!intelligence) {
      throw new RecommendationEngineError(
        'No content understanding or intelligence data is available for this project. Run audio/visual intelligence or provide an understanding document first.',
        400,
        'INTELLIGENCE_UNAVAILABLE'
      );
    }
    const hasAudioData =
      (intelligence.transcription?.segments?.length ?? 0) > 0 ||
      (intelligence.silence?.pauses?.length ?? 0) > 0 ||
      (intelligence.silence?.speechIntervals?.length ?? 0) > 0;
    const hasVisualData = (intelligence.visualAnalysis?.events?.length ?? 0) > 0;
    const hasPipelineError =
      intelligence.silence?.status === 'failed' || intelligence.transcription?.status === 'failed';
    if (!hasAudioData && !hasVisualData && !hasPipelineError) {
      throw new RecommendationEngineError(
        'Intelligence sidecar is incomplete (no transcript, silence, or visual events recorded).',
        400,
        'INTELLIGENCE_INCOMPLETE'
      );
    }
    const mapped = mapExistingIntelligenceToUnified(intelligence);
    inputUnderstanding = {
      ...createEmptyUnifiedDocument({
        projectId: project.id,
        provider: { id: 'intelligence-sidecar', kind: 'deterministic', label: 'Existing FFmpeg Sidecar', capabilities: {} },
        realFfmpegMerged: true,
        mockDataIncluded: false
      }),
      ...mapped
    };
  }

  const uCheck = validateUnderstandingDocument(inputUnderstanding);
  if (!uCheck.valid) {
    throw new RecommendationEngineError(
      `Invalid content understanding input: ${uCheck.errors.join('; ')}`,
      400,
      'INVALID_UNDERSTANDING_INPUT'
    );
  }

  const generated = await active.generate({ project, understanding: inputUnderstanding, intelligence });
  if (!Array.isArray(generated)) {
    throw new RecommendationEngineError('Provider generate() must return an array of recommendations.', 500, 'INVALID_PROVIDER_OUTPUT');
  }

  const validationErrors = [];
  for (let i = 0; i < generated.length; i++) {
    const errs = validateEngineRecommendation(generated[i]);
    if (errs.length > 0) validationErrors.push(`recommendations[${i}]: ${errs.join('; ')}`);
  }
  if (validationErrors.length > 0) {
    throw new RecommendationEngineError(
      `Recommendation validation failed: ${validationErrors.join('; ')}`,
      500,
      'INVALID_RECOMMENDATION_OUTPUT'
    );
  }

  // Deduplicate cleanly by deterministic ID while preserving any prior user status
  const existingDoc = workspaceDir ? await loadProjectRecommendations(workspaceDir, project.id) : null;
  const byId = new Map();
  for (const prev of existingDoc?.recommendations ?? []) {
    if (prev?.id && prev.projectId === project.id) byId.set(prev.id, prev);
  }

  let addedCount = 0;
  let duplicateCount = 0;
  for (const rec of generated) {
    if (byId.has(rec.id)) {
      duplicateCount++;
      continue;
    }
    byId.set(rec.id, rec);
    addedCount++;
  }

  const mergedRecommendations = Array.from(byId.values()).sort(
    (a, b) => (a.startTime ?? -1) - (b.startTime ?? -1) || a.id.localeCompare(b.id)
  );

  const doc = {
    schemaVersion: RECOMMENDATION_ENGINE_SCHEMA_VERSION,
    projectId: project.id,
    updatedAt: new Date().toISOString(),
    provider: { id: active.id, kind: active.kind, label: active.label },
    guarantees: {
      noAutoApply: true,
      readOnlyOnEdl: true,
      requiresExplicitApproval: true
    },
    stats: {
      total: mergedRecommendations.length,
      generatedThisRun: generated.length,
      addedThisRun: addedCount,
      duplicatesSkipped: duplicateCount
    },
    recommendations: mergedRecommendations
  };

  if (persist && workspaceDir) {
    await saveProjectRecommendations(workspaceDir, project.id, doc);
  }

  return doc;
}

/**
 * Adapts engine recommendations into Milestone 5's `buildProposedEdl` without duplicating
 * approval or application logic. Strictly enforces approvedRecommendationIds.
 */
export function convertRecommendationsToProposedEdl({
  project,
  baseEdl,
  recommendations = [],
  approvedRecommendationIds = []
}) {
  if (!Array.isArray(recommendations)) {
    throw new RecommendationEngineError('recommendations must be an array.', 400, 'INVALID_RECOMMENDATIONS');
  }
  const adapted = recommendations.map(r => ({
    id: r.id,
    actionType: r.actionType ?? mapTypeToAction(r.type),
    title: r.title,
    rationale: `${r.rationale}${r.evidence?.length ? ` [Evidence: ${r.evidence.map(e => e.refId).join(', ')}]` : ''}`,
    where: {
      timelineStartSeconds: r.startTime ?? 0,
      timelineEndSeconds: r.endTime ?? (r.startTime != null ? roundSec(r.startTime + 3) : 3)
    }
  }));

  return buildProposedEdl({
    project,
    baseEdl,
    recommendations: adapted,
    approvedRecommendationIds
  });
}

function mapTypeToAction(type) {
  switch (type) {
    case 'long_silence':
    case 'excessive_pause':
    case 'poor_pacing_density':
      return 'trim_pause';
    case 'freeze_frame':
      return 'trim_freeze';
    case 'black_frame':
      return 'review_black';
    case 'chapter_opportunity':
      return 'add_chapter';
    case 'callout_opportunity':
      return 'add_callout';
    case 'lower_third_opportunity':
      return 'add_lower_third';
    case 'highlight_opportunity':
      return 'add_highlight';
    case 'sync_uncertainty':
      return 'review_sync';
    default:
      return 'review_transition';
  }
}

function buildStreamLookup(project) {
  const map = new Map();
  for (const m of project?.media ?? []) {
    for (const s of m.streams ?? []) {
      map.set(s.id, {
        mediaId: m.id,
        streamId: s.id,
        streamIndex: s.streamIndex,
        label: s.sourceLabel || `${m.name} #${s.streamIndex}`
      });
    }
  }
  return map;
}

function lookupRef(map, mediaId, streamId) {
  if (streamId && map.has(streamId)) return [map.get(streamId)];
  if (!mediaId && !streamId) return [];
  return [{ mediaId: mediaId ?? null, streamId: streamId ?? null, streamIndex: null, label: null }];
}

function makeAudioEvidence(kind, ev, detail) {
  return {
    kind,
    refId: ev.id,
    sourceId: ev.sourceId ?? null,
    streamId: ev.streamId ?? null,
    sourceStartSeconds: ev.sourceStartSeconds ?? null,
    sourceEndSeconds: ev.sourceEndSeconds ?? null,
    timelineStartSeconds: ev.timelineStartSeconds ?? null,
    timelineEndSeconds: ev.timelineEndSeconds ?? null,
    detail
  };
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}

function roundSecOrNull(val) {
  if (val == null || !Number.isFinite(Number(val))) return null;
  return roundSec(Number(val));
}
