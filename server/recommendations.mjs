import {
  createEmptyUnifiedDocument,
  mapExistingIntelligenceToUnified,
  validateUnderstandingDocument
} from './content-intel.mjs';

export const RECOMMENDATIONS_SCHEMA_VERSION = '1.0.0';
export const RECOMMENDATIONS_FLAG_ENV = 'FRAMEPILOT_RECOMMENDATIONS';

export const RECOMMENDATION_SEVERITIES = ['info', 'low', 'medium', 'high'];
export const RECOMMENDATION_CATEGORIES = ['pacing', 'cleanup', 'structure', 'graphics', 'audio', 'visual'];
export const CONFIDENCE_LEVELS = ['low', 'medium', 'high', 'uncalibrated'];

export class RecommendationError extends Error {
  constructor(message, statusCode = 400, code = 'RECOMMENDATION_ERROR') {
    super(message);
    this.name = 'RecommendationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Feature flag gate. Recommendations are opt-in and strictly read-only.
 * Enable by setting `FRAMEPILOT_RECOMMENDATIONS=1` (or `true`).
 */
export function isRecommendationsEnabled(env = process.env) {
  const val = String(env?.[RECOMMENDATIONS_FLAG_ENV] ?? '').trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes' || val === 'on';
}

/**
 * Deterministic mock recommender for tests and contract verification.
 * Reads content-understanding output, never touches the EDL, never invokes external APIs,
 * and marks confidence honestly as `uncalibrated` (`score: null`).
 */
export function createMockRecommender() {
  return {
    id: 'mock',
    kind: 'mock',
    label: 'Deterministic Mock Recommender (testing only)',
    async recommend({ project, understanding }) {
      const recs = [];
      let n = 0;
      const nextId = () => `rec-${String(++n).padStart(4, '0')}`;

      for (const ev of understanding.audioEvents ?? []) {
        if (ev.eventType === 'pause' && (ev.durationSeconds ?? 0) >= 0.5) {
          recs.push({
            id: nextId(),
            category: 'pacing',
            actionType: 'trim_pause',
            severity: (ev.durationSeconds ?? 0) >= 2 ? 'medium' : 'low',
            title: `Consider tightening ${roundSec(ev.durationSeconds)}s pause`,
            rationale: 'Extended silence or pause may slow viewer pacing; review before cutting.',
            where: {
              timelineStartSeconds: ev.timelineStartSeconds ?? null,
              timelineEndSeconds: ev.timelineEndSeconds ?? null,
              durationSeconds: ev.durationSeconds ?? null,
              sourceId: ev.sourceId ?? null,
              streamId: ev.streamId ?? null
            },
            evidence: [
              {
                type: 'audioEvent',
                refId: ev.id,
                detail: `${ev.eventType} (${ev.method}) ${roundSec(ev.durationSeconds)}s`
              }
            ],
            confidence: {
              level: 'uncalibrated',
              score: null,
              basis: 'mock-deterministic-rule'
            },
            autoApply: false,
            suggestedPatch: null
          });
        }
      }

      for (const fr of understanding.freezes ?? []) {
        if ((fr.durationSeconds ?? 0) >= 1.5) {
          recs.push({
            id: nextId(),
            category: 'visual',
            actionType: 'trim_freeze',
            severity: (fr.durationSeconds ?? 0) >= 5 ? 'medium' : 'info',
            title: `Review static/frozen segment (${roundSec(fr.durationSeconds)}s)`,
            rationale: 'Visual frame remained unchanged; verify whether this is an intentional slide or a dead wait.',
            where: {
              timelineStartSeconds: fr.timelineStartSeconds ?? null,
              timelineEndSeconds: fr.timelineEndSeconds ?? null,
              durationSeconds: fr.durationSeconds ?? null,
              sourceId: fr.sourceId ?? null,
              streamId: fr.streamId ?? null
            },
            evidence: [
              {
                type: 'freeze',
                refId: fr.id,
                detail: `freeze (${fr.method}) ${roundSec(fr.durationSeconds)}s`
              }
            ],
            confidence: {
              level: 'uncalibrated',
              score: null,
              basis: 'mock-deterministic-rule'
            },
            autoApply: false,
            suggestedPatch: null
          });
        }
      }

      for (const blk of understanding.blacks ?? []) {
        recs.push({
          id: nextId(),
          category: 'cleanup',
          actionType: 'review_black',
          severity: (blk.durationSeconds ?? 0) >= 1 ? 'high' : 'medium',
          title: `Review black interval (${roundSec(blk.durationSeconds)}s)`,
          rationale: 'Unintended black frames can interrupt playback continuity.',
          where: {
            timelineStartSeconds: blk.timelineStartSeconds ?? null,
            timelineEndSeconds: blk.timelineEndSeconds ?? null,
            durationSeconds: blk.durationSeconds ?? null,
            sourceId: blk.sourceId ?? null,
            streamId: blk.streamId ?? null
          },
          evidence: [
            {
              type: 'black',
              refId: blk.id,
              detail: `black (${blk.method}) ${roundSec(blk.durationSeconds)}s`
            }
          ],
          confidence: {
            level: 'uncalibrated',
            score: null,
            basis: 'mock-deterministic-rule'
          },
          autoApply: false,
          suggestedPatch: null
        });
      }

      for (const topic of understanding.topics ?? []) {
        recs.push({
          id: nextId(),
          category: 'structure',
          actionType: 'add_chapter',
          severity: 'info',
          title: `Candidate chapter: ${topic.title}`,
          rationale: 'Topic boundaries can help viewers navigate longer recordings.',
          where: {
            timelineStartSeconds: topic.timelineStartSeconds ?? null,
            timelineEndSeconds: topic.timelineEndSeconds ?? null,
            durationSeconds:
              topic.timelineStartSeconds != null && topic.timelineEndSeconds != null
                ? roundSec(Math.max(0, topic.timelineEndSeconds - topic.timelineStartSeconds))
                : null,
            sourceId: null,
            streamId: null
          },
          evidence: [
            {
              type: 'topic',
              refId: topic.id,
              detail: `topic (${topic.basis}): ${topic.title}`
            }
          ],
          confidence: {
            level: 'uncalibrated',
            score: null,
            basis: 'mock-deterministic-rule'
          },
          autoApply: false,
          suggestedPatch: null
        });
      }

      for (const hl of understanding.highlights ?? []) {
        recs.push({
          id: nextId(),
          category: 'graphics',
          actionType: 'add_callout',
          severity: 'info',
          title: `Candidate graphic overlay: ${hl.title}`,
          rationale: 'Highlighted moment may benefit from a callout or visual cue for clarity.',
          where: {
            timelineStartSeconds: hl.timelineStartSeconds ?? null,
            timelineEndSeconds: hl.timelineEndSeconds ?? null,
            durationSeconds:
              hl.timelineStartSeconds != null && hl.timelineEndSeconds != null
                ? roundSec(Math.max(0, hl.timelineEndSeconds - hl.timelineStartSeconds))
                : null,
            sourceId: null,
            streamId: null
          },
          evidence: [
            {
              type: 'highlight',
              refId: hl.id,
              detail: `highlight (${hl.basis}): ${hl.reason}`
            }
          ],
          confidence: {
            level: 'uncalibrated',
            score: null,
            basis: 'mock-deterministic-rule'
          },
          autoApply: false,
          suggestedPatch: null
        });
      }

      return {
        schemaVersion: RECOMMENDATIONS_SCHEMA_VERSION,
        projectId: project?.id ?? understanding.projectId ?? 'unknown',
        generatedAt: new Date().toISOString(),
        recommender: {
          id: this.id,
          kind: this.kind,
          label: this.label
        },
        guarantees: {
          noAutoApply: true,
          readOnly: true,
          requiresUserApproval: true
        },
        recommendations: recs,
        provenance: {
          mockDataIncluded: true,
          understandingProviderId: understanding.provider?.id ?? null,
          notes: [
            'Generated by the deterministic mock recommender for testing and contract validation.',
            'No EDL, synchronization, or render changes are ever applied automatically.'
          ]
        }
      };
    }
  };
}

/**
 * Validates strict recommendations schema, confidence boundaries, evidence pointers,
 * and hard `no-auto-apply` guarantees.
 */
export function validateRecommendationsDocument(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object') {
    return { valid: false, errors: ['Recommendations output must be an object.'] };
  }
  if (doc.schemaVersion !== RECOMMENDATIONS_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion "${doc.schemaVersion}". Expected "${RECOMMENDATIONS_SCHEMA_VERSION}".`);
  }
  if (!doc.projectId || typeof doc.projectId !== 'string') {
    errors.push('projectId must be a non-empty string.');
  }
  if (!doc.recommender || typeof doc.recommender.id !== 'string' || typeof doc.recommender.kind !== 'string') {
    errors.push('recommender must define id and kind.');
  }
  if (
    !doc.guarantees ||
    doc.guarantees.noAutoApply !== true ||
    doc.guarantees.readOnly !== true ||
    doc.guarantees.requiresUserApproval !== true
  ) {
    errors.push('guarantees must enforce { noAutoApply: true, readOnly: true, requiresUserApproval: true }.');
  }
  if (!Array.isArray(doc.recommendations)) {
    errors.push('recommendations must be an array.');
    return { valid: false, errors };
  }

  for (let i = 0; i < doc.recommendations.length; i++) {
    const r = doc.recommendations[i];
    const p = `recommendations[${i}]`;
    if (!r || typeof r !== 'object') {
      errors.push(`${p}: must be an object.`);
      continue;
    }
    if (!r.id || typeof r.id !== 'string') errors.push(`${p}.id: required.`);
    if (!RECOMMENDATION_CATEGORIES.includes(r.category)) {
      errors.push(`${p}.category: invalid "${r.category}".`);
    }
    if (!RECOMMENDATION_SEVERITIES.includes(r.severity)) {
      errors.push(`${p}.severity: invalid "${r.severity}".`);
    }
    if (!r.title || typeof r.title !== 'string') errors.push(`${p}.title: required.`);
    if (!r.rationale || typeof r.rationale !== 'string') errors.push(`${p}.rationale: required.`);
    if (!r.where || typeof r.where !== 'object') errors.push(`${p}.where: required.`);
    if (!Array.isArray(r.evidence) || r.evidence.length === 0) {
      errors.push(`${p}.evidence: must contain at least one evidence pointer.`);
    } else {
      for (let e = 0; e < r.evidence.length; e++) {
        const ev = r.evidence[e];
        if (!ev || typeof ev.type !== 'string' || typeof ev.refId !== 'string' || typeof ev.detail !== 'string') {
          errors.push(`${p}.evidence[${e}]: must define type, refId, and detail.`);
        }
      }
    }
    if (!r.confidence || typeof r.confidence !== 'object') {
      errors.push(`${p}.confidence: required.`);
    } else {
      if (!CONFIDENCE_LEVELS.includes(r.confidence.level)) {
        errors.push(`${p}.confidence.level: invalid "${r.confidence.level}".`);
      }
      if (r.confidence.score !== null) {
        if (typeof r.confidence.score !== 'number' || !Number.isFinite(r.confidence.score) || r.confidence.score < 0 || r.confidence.score > 1) {
          errors.push(`${p}.confidence.score: must be null or a finite number in [0, 1].`);
        }
      }
    }
    if (r.autoApply !== false) {
      errors.push(`${p}.autoApply: MUST be false (no-auto-apply guarantee violated).`);
    }
  }

  return { valid: errors.length === 0, errors };
}

const recommenderRegistry = new Map();
registerRecommender(createMockRecommender());

export function registerRecommender(recommender) {
  if (!recommender || typeof recommender.id !== 'string' || typeof recommender.recommend !== 'function') {
    throw new RecommendationError('Recommender must define id and recommend().', 400, 'INVALID_RECOMMENDER');
  }
  recommenderRegistry.set(recommender.id, recommender);
}

export function getRecommender(id = 'mock') {
  return recommenderRegistry.get(id) ?? null;
}

export function listRecommenders() {
  return Array.from(recommenderRegistry.values()).map(r => ({
    id: r.id,
    kind: r.kind,
    label: r.label
  }));
}

/**
 * Generates strictly read-only, non-auto-applied editing recommendations from content understanding.
 * Never modifies project state, EDLs, synchronization records, or triggers FFmpeg.
 */
export async function generateRecommendations({
  project,
  understanding = null,
  intelligence = null,
  recommenderId = 'mock',
  recommender = null
}) {
  const active = recommender ?? getRecommender(recommenderId);
  if (!active) {
    throw new RecommendationError(
      `Unknown recommender "${recommenderId}". Available: ${Array.from(recommenderRegistry.keys()).join(', ')}.`,
      400,
      'UNKNOWN_RECOMMENDER'
    );
  }

  let inputDoc = understanding;
  if (!inputDoc) {
    const mapped = mapExistingIntelligenceToUnified(intelligence);
    const placeholder = createEmptyUnifiedDocument({
      projectId: project?.id ?? 'unknown',
      provider: { id: 'existing-ffmpeg', kind: 'deterministic', label: 'Existing FFmpeg Sidecar', capabilities: {} },
      realFfmpegMerged: Boolean(intelligence),
      mockDataIncluded: false
    });
    inputDoc = { ...placeholder, ...mapped };
  }

  const uCheck = validateUnderstandingDocument(inputDoc);
  if (!uCheck.valid) {
    throw new RecommendationError(
      `Invalid content understanding input: ${uCheck.errors.join('; ')}`,
      400,
      'INVALID_UNDERSTANDING_INPUT'
    );
  }

  const doc = await active.recommend({ project, understanding: inputDoc });
  const check = validateRecommendationsDocument(doc);
  if (!check.valid) {
    throw new RecommendationError(
      `Recommender "${active.id}" produced invalid output: ${check.errors.join('; ')}`,
      500,
      'INVALID_RECOMMENDATIONS_OUTPUT'
    );
  }

  return doc;
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}
