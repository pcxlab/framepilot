import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteJson } from './process-utils.mjs';

export const SEMANTIC_SCHEMA_VERSION = '1.0.0';
export const SEMANTIC_ENVELOPE_VERSION = '1.0.0';
export const SEMANTIC_SIDECAR_FILENAME = 'semantic.json';
export const MAX_EXCERPT_LENGTH = 400;

export const SEMANTIC_EVENT_TYPES = Object.freeze([
  'topic_boundary',
  'repeated_explanation',
  'false_start',
  'restart_retake',
  'mistake_correction',
  'redundant_candidate',
  'meaningful_pause',
  'unnecessary_pause_candidate',
  'preserve_marker',
  'uncertain_interpretation'
]);

export const SEMANTIC_CLASSIFICATIONS = Object.freeze([
  'preserve',
  'review',
  'candidate_trim',
  'uncertain'
]);

export const SEMANTIC_TIME_MAPPING_STATUSES = Object.freeze([
  'mapped',
  'source_only_unmapped',
  'outside_edl_trim'
]);

export const SEMANTIC_RELATION_TYPES = Object.freeze([
  'retake_of',
  'correction_for',
  'original_take',
  'repeats',
  'contradicts',
  'overlaps_demo',
  'related_to'
]);

export const SEMANTIC_CONFIDENCE_LEVELS = Object.freeze([
  'low',
  'medium',
  'high',
  'uncalibrated'
]);

export const SEMANTIC_PROVIDER_KINDS = Object.freeze([
  'mock',
  'deterministic',
  'local-llm',
  'cloud-llm'
]);

export const SEMANTIC_ENVELOPE_STATUSES = Object.freeze([
  'complete',
  'partial',
  'failed',
  'stale'
]);

export const SEMANTIC_SUGGESTED_ACTIONS = Object.freeze([
  'none',
  'preserve',
  'review_repetition',
  'add_chapter',
  'trim_pause',
  'trim_freeze',
  'add_callout',
  'add_highlight',
  'review_content'
]);

export const SEMANTIC_LANGUAGE_COMPAT_STATES = Object.freeze([
  'english_only_unverified',
  'mismatch',
  'multilingual_configured',
  'unknown'
]);

const EVENT_TYPE_SET = new Set(SEMANTIC_EVENT_TYPES);
const CLASSIFICATION_SET = new Set(SEMANTIC_CLASSIFICATIONS);
const TIME_MAP_SET = new Set(SEMANTIC_TIME_MAPPING_STATUSES);
const RELATION_SET = new Set(SEMANTIC_RELATION_TYPES);
const CONFIDENCE_LEVEL_SET = new Set(SEMANTIC_CONFIDENCE_LEVELS);
const PROVIDER_KIND_SET = new Set(SEMANTIC_PROVIDER_KINDS);
const ENVELOPE_STATUS_SET = new Set(SEMANTIC_ENVELOPE_STATUSES);
const SUGGESTED_ACTION_SET = new Set(SEMANTIC_SUGGESTED_ACTIONS);
const LANG_COMPAT_SET = new Set(SEMANTIC_LANGUAGE_COMPAT_STATES);

export class SemanticEventsError extends Error {
  constructor(message, statusCode = 400, code = 'SEMANTIC_EVENTS_ERROR', details = null) {
    super(message);
    this.name = 'SemanticEventsError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function semanticFilePath(workspaceDir, projectId) {
  return path.join(workspaceDir, projectId, SEMANTIC_SIDECAR_FILENAME);
}

function sha16(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isValidIsoTimestamp(val) {
  if (!isNonEmptyString(val)) return false;
  const ms = Date.parse(val);
  return Number.isFinite(ms);
}

function makeErr(code, fieldPath, message) {
  return { code, path: fieldPath, message };
}

/**
 * Deterministic input fingerprint computed from existing lightweight metadata only.
 * Never hashes full large media files.
 */
export function computeSemanticInputFingerprint({
  project = null,
  intelligence = null,
  analysisConfig = null
} = {}) {
  const mediaSources = (project?.media ?? []).map(m => ({
    id: m.id ?? null,
    sizeBytes: m.sizeBytes ?? null,
    durationSeconds: m.durationSeconds ?? null,
    streams: (m.streams ?? []).map(s => ({
      id: s.id ?? null,
      streamIndex: s.streamIndex ?? null,
      type: s.type ?? null,
      enabled: s.enabled !== false,
      category: s.category ?? null,
      priority: s.priority ?? null,
      syncReference: Boolean(s.syncReference),
      durationSeconds: s.durationSeconds ?? null
    }))
  }));

  const syncResults = project?.sync?.results ?? {};
  const syncEntries = Object.keys(syncResults)
    .sort()
    .map(streamId => {
      const r = syncResults[streamId];
      return {
        streamId,
        offsetSeconds: typeof r?.offsetSeconds === 'number' && Number.isFinite(r.offsetSeconds) ? r.offsetSeconds : null,
        status: r?.status ?? null,
        verificationState: r?.verificationState ?? null,
        manual: Boolean(r?.manual)
      };
    });

  const transcriptSegments = (intelligence?.transcription?.segments ?? []).map(seg => ({
    id: seg.id ?? null,
    sourceId: seg.sourceId ?? null,
    streamId: seg.streamId ?? null,
    sourceStartSeconds: seg.sourceStartSeconds ?? null,
    sourceEndSeconds: seg.sourceEndSeconds ?? null,
    text: seg.text ?? ''
  }));

  const intelligenceSnapshot = intelligence
    ? {
        analyzedAt: intelligence.analyzedAt ?? null,
        status: intelligence.status ?? null,
        audioFingerprint: intelligence.audioSource?.fingerprint ?? null,
        audioStreamId: intelligence.audioSource?.streamId ?? null,
        modelFile: intelligence.model?.file ?? null,
        modelLanguage: intelligence.model?.language ?? null,
        transcriptionStatus: intelligence.transcription?.status ?? null,
        silenceStatus: intelligence.silence?.status ?? null,
        silencePauseCount: intelligence.silence?.pauses?.length ?? 0,
        visualStatus: intelligence.visualAnalysis?.status ?? null,
        visualAnalyzedAt: intelligence.visualAnalysis?.analyzedAt ?? null,
        visualEventCount: intelligence.visualAnalysis?.events?.length ?? 0,
        localizedStatus: intelligence.visualAnalysis?.localizedActivity?.status ?? null,
        localizedPreserved: Boolean(intelligence.visualAnalysis?.localizedActivity?.preservedFromPriorRun),
        localizedIntervalCount: intelligence.visualAnalysis?.localizedActivity?.intervals?.length ?? 0
      }
    : null;

  const edl = project?.edl ?? null;
  const edlVersion =
    edl && typeof edl.version === 'number' && Number.isInteger(edl.version) && edl.version >= 0
      ? edl.version
      : null;
  const edlHash = edl && isNonEmptyString(edl.edlHash) ? edl.edlHash.trim() : null;
  const edlIdentityAvailable = edlVersion !== null && edlHash !== null;
  const edlMappingSnapshot = edlIdentityAvailable
    ? { present: true, version: edlVersion, edlHash }
    : { present: Boolean(edl), version: edlVersion, edlHash: null };

  const components = {
    schema: sha16({ schemaVersion: SEMANTIC_SCHEMA_VERSION, analysisConfig: analysisConfig ?? null }),
    sources: sha16(mediaSources),
    sync: sha16(syncEntries),
    transcript: sha16(transcriptSegments),
    intelligence: sha16(intelligenceSnapshot),
    edlMapping: sha16(edlMappingSnapshot)
  };

  const limitations = [
    'Large media file contents are not hashed; source identity relies on metadata (id, sizeBytes, durationSeconds, stream metadata).',
    'Transcript fingerprint covers segment IDs, source timestamps, and text only; FFmpeg 9.0.2 whisper does not provide word timestamps or token logprobs.'
  ];
  if (!edlIdentityAvailable) {
    limitations.push(
      'Canonical EDL identity (version + edlHash) is unavailable; timeline-mapped semantic evidence fails conservatively as stale until an EDL identity is established.'
    );
  }

  return {
    fingerprint: sha16(components),
    components,
    edlMapping: edlMappingSnapshot,
    edlIdentityAvailable,
    limitations
  };
}

/**
 * Checks whether an envelope contains any timeline-dependent events whose coordinates
 * depend on EDL mapping (`mapped` or `outside_edl_trim`).
 */
export function envelopeHasTimelineDependentEvents(envelope) {
  if (!envelope || !Array.isArray(envelope.semanticEvents)) return false;
  return envelope.semanticEvents.some(
    ev => ev?.timeMappingStatus === 'mapped' || ev?.timeMappingStatus === 'outside_edl_trim'
  );
}

/**
 * Evaluates whether a stored semantic envelope matches a freshly computed fingerprint.
 * Missing or malformed fingerprint metadata fails conservatively as stale.
 * Source-only unmapped events are NOT marked stale solely because an EDL is absent or changed.
 */
export function evaluateSemanticStaleness(envelope, currentFingerprintObj) {
  const storedFp = envelope?.inputFingerprint?.fingerprint ?? envelope?.inputFingerprint ?? null;
  const currentFp = currentFingerprintObj?.fingerprint ?? currentFingerprintObj ?? null;
  if (!isNonEmptyString(storedFp) || !isNonEmptyString(currentFp)) {
    return {
      stale: true,
      changedComponents: ['unknown'],
      reason: 'Missing input fingerprint metadata; treating semantic evidence as stale conservatively.'
    };
  }

  const hasTimelineDeps = envelopeHasTimelineDependentEvents(envelope);
  const storedComps = envelope?.inputFingerprint?.components ?? null;
  const curComps = currentFingerprintObj?.components ?? null;

  // Timeline-dependent events require a valid canonical EDL identity in current state
  if (hasTimelineDeps && currentFingerprintObj?.edlIdentityAvailable === false) {
    return {
      stale: true,
      changedComponents: ['edl_mapping_changed'],
      reason: 'Canonical EDL identity (version + edlHash) is unavailable for timeline-mapped semantic evidence (edl_mapping_changed).'
    };
  }

  if (storedFp === currentFp) {
    return { stale: false, changedComponents: [], reason: null };
  }

  const changed = [];
  if (storedComps && curComps && typeof storedComps === 'object' && typeof curComps === 'object') {
    for (const key of Object.keys({ ...storedComps, ...curComps })) {
      if (storedComps[key] !== curComps[key]) {
        changed.push(key === 'edlMapping' ? 'edl_mapping_changed' : key);
      }
    }
  }

  // If ONLY edlMapping changed and envelope contains solely source-only unmapped events, remain current
  if (
    changed.length === 1 &&
    changed[0] === 'edl_mapping_changed' &&
    !hasTimelineDeps &&
    envelope?.semanticEvents?.length > 0
  ) {
    return { stale: false, changedComponents: [], reason: null };
  }

  return {
    stale: true,
    changedComponents: changed,
    reason: changed.length > 0
      ? `Semantic analysis inputs changed (${changed.join(', ')}).`
      : 'Semantic analysis input fingerprint no longer matches current project evidence.'
  };
}

/**
 * Strictly validates a single semantic event record without mutating or repairing it.
 */
export function validateSemanticEvent(
  event,
  {
    index = 0,
    expectedAnalysisRunId = null,
    expectedSourceIds = null
  } = {}
) {
  const errors = [];
  const p = `semanticEvents[${index}]`;
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { valid: false, errors: [makeErr('INVALID_EVENT', p, 'Event must be an object.')] };
  }

  if (event.schemaVersion !== SEMANTIC_SCHEMA_VERSION) {
    errors.push(makeErr('UNSUPPORTED_SCHEMA_VERSION', `${p}.schemaVersion`, `Unsupported schemaVersion "${event.schemaVersion}". Expected "${SEMANTIC_SCHEMA_VERSION}".`));
  }
  if (!isNonEmptyString(event.id) || !/^[a-zA-Z0-9._:-]+$/.test(event.id)) {
    errors.push(makeErr('INVALID_ID', `${p}.id`, 'Event id must be a non-empty stable identifier.'));
  }
  if (!EVENT_TYPE_SET.has(event.eventType)) {
    errors.push(makeErr('UNKNOWN_EVENT_TYPE', `${p}.eventType`, `Unknown eventType "${event.eventType}".`));
  }
  if (!CLASSIFICATION_SET.has(event.classification)) {
    errors.push(makeErr('INVALID_CLASSIFICATION', `${p}.classification`, `Invalid classification "${event.classification}".`));
  }

  // Source / stream identity
  if (event.sourceId !== null && event.sourceId !== undefined && !isNonEmptyString(event.sourceId)) {
    errors.push(makeErr('INVALID_SOURCE_ID', `${p}.sourceId`, 'sourceId must be a non-empty string or null.'));
  }
  if (event.streamId !== null && event.streamId !== undefined && !isNonEmptyString(event.streamId)) {
    errors.push(makeErr('INVALID_STREAM_ID', `${p}.streamId`, 'streamId must be a non-empty string or null.'));
  }
  if (expectedSourceIds && expectedSourceIds.size > 0 && isNonEmptyString(event.sourceId) && !expectedSourceIds.has(event.sourceId)) {
    errors.push(makeErr('SOURCE_MISMATCH', `${p}.sourceId`, `Event sourceId "${event.sourceId}" is inconsistent with declared analysis sources.`));
  }

  // Source timestamps (immutable)
  const sStart = event.sourceStartSeconds;
  const sEnd = event.sourceEndSeconds;
  if (typeof sStart !== 'number' || !Number.isFinite(sStart) || sStart < 0) {
    errors.push(makeErr('INVALID_TIME_RANGE', `${p}.sourceStartSeconds`, 'sourceStartSeconds must be a finite number >= 0.'));
  }
  if (typeof sEnd !== 'number' || !Number.isFinite(sEnd) || sEnd < 0) {
    errors.push(makeErr('INVALID_TIME_RANGE', `${p}.sourceEndSeconds`, 'sourceEndSeconds must be a finite number >= 0.'));
  }
  if (typeof sStart === 'number' && typeof sEnd === 'number' && Number.isFinite(sStart) && Number.isFinite(sEnd) && sEnd < sStart) {
    errors.push(makeErr('REVERSED_TIME_RANGE', `${p}.sourceEndSeconds`, 'sourceEndSeconds must be >= sourceStartSeconds.'));
  }

  // Time mapping status & optional canonical timeline timestamps (never fabricate when unmapped)
  if (!TIME_MAP_SET.has(event.timeMappingStatus)) {
    errors.push(makeErr('INVALID_TIME_MAPPING', `${p}.timeMappingStatus`, `Invalid timeMappingStatus "${event.timeMappingStatus}".`));
  }
  const tStart = event.timelineStartSeconds;
  const tEnd = event.timelineEndSeconds;
  if (event.timeMappingStatus === 'source_only_unmapped' || event.timeMappingStatus === 'outside_edl_trim') {
    if (tStart !== null || tEnd !== null) {
      errors.push(makeErr('FABRICATED_TIMELINE_TIME', `${p}.timelineStartSeconds`, `Unmapped/outside-trim event must keep timelineStartSeconds and timelineEndSeconds as null.`));
    }
  } else if (event.timeMappingStatus === 'mapped') {
    if (typeof tStart !== 'number' || !Number.isFinite(tStart) || tStart < 0) {
      errors.push(makeErr('INVALID_TIMELINE_MAPPING', `${p}.timelineStartSeconds`, 'Mapped event requires finite timelineStartSeconds >= 0.'));
    }
    if (typeof tEnd !== 'number' || !Number.isFinite(tEnd) || tEnd < 0) {
      errors.push(makeErr('INVALID_TIMELINE_MAPPING', `${p}.timelineEndSeconds`, 'Mapped event requires finite timelineEndSeconds >= 0.'));
    }
    if (typeof tStart === 'number' && typeof tEnd === 'number' && Number.isFinite(tStart) && Number.isFinite(tEnd) && tEnd < tStart) {
      errors.push(makeErr('REVERSED_TIMELINE_RANGE', `${p}.timelineEndSeconds`, 'timelineEndSeconds must be >= timelineStartSeconds.'));
    }
  }

  // Transcript references (references + short excerpts only)
  if (!Array.isArray(event.transcriptRefs)) {
    errors.push(makeErr('INVALID_TRANSCRIPT_REFS', `${p}.transcriptRefs`, 'transcriptRefs must be an array.'));
  } else {
    event.transcriptRefs.forEach((ref, rIdx) => {
      const rp = `${p}.transcriptRefs[${rIdx}]`;
      if (!ref || typeof ref !== 'object' || !isNonEmptyString(ref.segmentId) || !/^[a-zA-Z0-9._:-]+$/.test(ref.segmentId)) {
        errors.push(makeErr('INVALID_TRANSCRIPT_REF_ID', `${rp}.segmentId`, 'Transcript reference requires a valid segmentId.'));
      }
      if (ref?.excerpt !== undefined && ref?.excerpt !== null) {
        if (typeof ref.excerpt !== 'string' || ref.excerpt.length > MAX_EXCERPT_LENGTH) {
          errors.push(makeErr('INVALID_EXCERPT', `${rp}.excerpt`, `Excerpt must be a string <= ${MAX_EXCERPT_LENGTH} characters.`));
        }
      }
    });
  }

  // Related event references
  if (!Array.isArray(event.relatedEvents)) {
    errors.push(makeErr('INVALID_RELATED_EVENTS', `${p}.relatedEvents`, 'relatedEvents must be an array.'));
  } else {
    event.relatedEvents.forEach((rel, rIdx) => {
      const rp = `${p}.relatedEvents[${rIdx}]`;
      if (!rel || typeof rel !== 'object' || !isNonEmptyString(rel.eventId)) {
        errors.push(makeErr('INVALID_RELATED_EVENT_ID', `${rp}.eventId`, 'Related event reference requires eventId.'));
      }
      if (!RELATION_SET.has(rel?.relation)) {
        errors.push(makeErr('UNKNOWN_RELATION_TYPE', `${rp}.relation`, `Unknown relation "${rel?.relation}".`));
      }
    });
  }

  // Hypotheses (supports ambiguous / competing interpretations)
  if (!Array.isArray(event.hypotheses) || event.hypotheses.length === 0) {
    errors.push(makeErr('INVALID_HYPOTHESES', `${p}.hypotheses`, 'hypotheses must be a non-empty array.'));
  } else {
    event.hypotheses.forEach((hyp, hIdx) => {
      const hp = `${p}.hypotheses[${hIdx}]`;
      if (!hyp || typeof hyp !== 'object' || !isNonEmptyString(hyp.label) || !isNonEmptyString(hyp.explanation)) {
        errors.push(makeErr('INVALID_HYPOTHESIS', hp, 'Each hypothesis must include non-empty label and explanation.'));
      }
    });
  }

  // Confidence
  const conf = event.confidence;
  if (!conf || typeof conf !== 'object') {
    errors.push(makeErr('INVALID_CONFIDENCE', `${p}.confidence`, 'confidence object is required.'));
  } else {
    if (!CONFIDENCE_LEVEL_SET.has(conf.level)) {
      errors.push(makeErr('INVALID_CONFIDENCE_LEVEL', `${p}.confidence.level`, `Invalid confidence.level "${conf.level}".`));
    }
    if (conf.score !== null && conf.score !== undefined) {
      if (typeof conf.score !== 'number' || !Number.isFinite(conf.score) || conf.score < 0 || conf.score > 1) {
        errors.push(makeErr('INVALID_CONFIDENCE_SCORE', `${p}.confidence.score`, 'confidence.score must be null or a finite number within [0, 1].'));
      }
    }
    if (!isNonEmptyString(conf.basis)) {
      errors.push(makeErr('MISSING_CONFIDENCE_BASIS', `${p}.confidence.basis`, 'confidence.basis is required.'));
    }
  }

  // Uncertainty reasons & explanation
  if (!Array.isArray(event.uncertaintyReasons) || event.uncertaintyReasons.some(u => typeof u !== 'string')) {
    errors.push(makeErr('INVALID_UNCERTAINTY_REASONS', `${p}.uncertaintyReasons`, 'uncertaintyReasons must be an array of strings.'));
  }
  if (!isNonEmptyString(event.explanation)) {
    errors.push(makeErr('MISSING_EXPLANATION', `${p}.explanation`, 'Event explanation must be a non-empty string.'));
  }

  // Suggested action — strictly separated from evidence, autoApply MUST be false
  const sa = event.suggestedAction;
  if (!sa || typeof sa !== 'object') {
    errors.push(makeErr('INVALID_SUGGESTED_ACTION', `${p}.suggestedAction`, 'suggestedAction object is required.'));
  } else {
    if (!SUGGESTED_ACTION_SET.has(sa.actionType)) {
      errors.push(makeErr('UNKNOWN_SUGGESTED_ACTION', `${p}.suggestedAction.actionType`, `Unknown suggestedAction.actionType "${sa.actionType}".`));
    }
    if (sa.autoApply !== false) {
      errors.push(makeErr('AUTO_APPLY_FORBIDDEN', `${p}.suggestedAction.autoApply`, 'suggestedAction.autoApply must strictly be false.'));
    }
  }

  // Provenance
  const prov = event.provenance;
  if (!prov || typeof prov !== 'object') {
    errors.push(makeErr('MISSING_PROVENANCE', `${p}.provenance`, 'provenance object is required.'));
  } else {
    if (!isNonEmptyString(prov.providerId)) {
      errors.push(makeErr('MISSING_PROVENANCE', `${p}.provenance.providerId`, 'provenance.providerId is required.'));
    }
    if (!PROVIDER_KIND_SET.has(prov.providerKind)) {
      errors.push(makeErr('INVALID_PROVIDER_KIND', `${p}.provenance.providerKind`, `Invalid provenance.providerKind "${prov.providerKind}".`));
    }
    if (!isNonEmptyString(prov.analysisRunId)) {
      errors.push(makeErr('MISSING_PROVENANCE', `${p}.provenance.analysisRunId`, 'provenance.analysisRunId is required.'));
    } else if (expectedAnalysisRunId && prov.analysisRunId !== expectedAnalysisRunId) {
      errors.push(makeErr('ANALYSIS_RUN_MISMATCH', `${p}.provenance.analysisRunId`, `Event analysisRunId "${prov.analysisRunId}" does not match envelope "${expectedAnalysisRunId}".`));
    }
    if (!isValidIsoTimestamp(prov.analyzedAt)) {
      errors.push(makeErr('INVALID_TIMESTAMP', `${p}.provenance.analyzedAt`, 'provenance.analyzedAt must be a valid ISO timestamp.'));
    }
    if (!isNonEmptyString(prov.inputFingerprint)) {
      errors.push(makeErr('MISSING_FINGERPRINT', `${p}.provenance.inputFingerprint`, 'provenance.inputFingerprint is required.'));
    }
    if (!LANG_COMPAT_SET.has(prov.transcriptLanguageCompatibility)) {
      errors.push(makeErr('INVALID_LANGUAGE_COMPAT', `${p}.provenance.transcriptLanguageCompatibility`, `Invalid transcriptLanguageCompatibility "${prov.transcriptLanguageCompatibility}".`));
    }
  }

  if (typeof event.stale !== 'boolean') {
    errors.push(makeErr('INVALID_STALE_FLAG', `${p}.stale`, 'event.stale must be a boolean.'));
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Strictly validates a full semantic analysis envelope and cross-event invariants.
 */
export function validateSemanticEnvelope(envelope, { expectedSourceIds = null } = {}) {
  const errors = [];
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { valid: false, errors: [makeErr('INVALID_ENVELOPE', '', 'Envelope must be an object.')] };
  }
  if (envelope.envelopeVersion !== SEMANTIC_ENVELOPE_VERSION) {
    errors.push(makeErr('UNSUPPORTED_ENVELOPE_VERSION', 'envelopeVersion', `Unsupported envelopeVersion "${envelope.envelopeVersion}". Expected "${SEMANTIC_ENVELOPE_VERSION}".`));
  }
  if (envelope.schemaVersion !== SEMANTIC_SCHEMA_VERSION) {
    errors.push(makeErr('UNSUPPORTED_SCHEMA_VERSION', 'schemaVersion', `Unsupported schemaVersion "${envelope.schemaVersion}". Expected "${SEMANTIC_SCHEMA_VERSION}".`));
  }
  if (!isNonEmptyString(envelope.projectId)) {
    errors.push(makeErr('MISSING_PROJECT_ID', 'projectId', 'projectId is required.'));
  }
  if (!isNonEmptyString(envelope.analysisRunId)) {
    errors.push(makeErr('MISSING_ANALYSIS_RUN_ID', 'analysisRunId', 'analysisRunId is required.'));
  }
  if (!ENVELOPE_STATUS_SET.has(envelope.status)) {
    errors.push(makeErr('INVALID_ENVELOPE_STATUS', 'status', `Invalid status "${envelope.status}".`));
  }
  if (!envelope.provider || typeof envelope.provider !== 'object' || !isNonEmptyString(envelope.provider.id) || !PROVIDER_KIND_SET.has(envelope.provider.kind)) {
    errors.push(makeErr('INVALID_PROVIDER', 'provider', 'provider must include non-empty id and valid kind.'));
  }
  if (!envelope.inputFingerprint || typeof envelope.inputFingerprint !== 'object' || !isNonEmptyString(envelope.inputFingerprint.fingerprint)) {
    errors.push(makeErr('MISSING_FINGERPRINT', 'inputFingerprint', 'inputFingerprint object with fingerprint string is required.'));
  }
  if (!isValidIsoTimestamp(envelope.createdAt) || !isValidIsoTimestamp(envelope.updatedAt)) {
    errors.push(makeErr('INVALID_TIMESTAMP', 'createdAt', 'createdAt and updatedAt must be valid ISO timestamps.'));
  }
  if (!Array.isArray(envelope.semanticEvents)) {
    errors.push(makeErr('INVALID_EVENTS_ARRAY', 'semanticEvents', 'semanticEvents must be an array.'));
    return { valid: false, errors };
  }

  const seenIds = new Set();
  for (let i = 0; i < envelope.semanticEvents.length; i++) {
    const ev = envelope.semanticEvents[i];
    if (isNonEmptyString(ev?.id)) {
      if (seenIds.has(ev.id)) {
        errors.push(makeErr('DUPLICATE_EVENT_ID', `semanticEvents[${i}].id`, `Duplicate semantic event id "${ev.id}".`));
      } else {
        seenIds.add(ev.id);
      }
    }
    const evCheck = validateSemanticEvent(ev, {
      index: i,
      expectedAnalysisRunId: isNonEmptyString(envelope.analysisRunId) ? envelope.analysisRunId : null,
      expectedSourceIds: expectedSourceIds ? new Set(expectedSourceIds) : null
    });
    if (!evCheck.valid) errors.push(...evCheck.errors);
  }

  // Self-referential related event check
  for (let i = 0; i < envelope.semanticEvents.length; i++) {
    const ev = envelope.semanticEvents[i];
    for (let r = 0; r < (ev?.relatedEvents ?? []).length; r++) {
      const rel = ev.relatedEvents[r];
      if (rel?.eventId === ev?.id) {
        errors.push(makeErr('SELF_REFERENCE', `semanticEvents[${i}].relatedEvents[${r}].eventId`, `Event "${ev.id}" cannot reference itself.`));
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      eventCount: envelope.semanticEvents.length,
      errorCount: errors.length
    }
  };
}

/**
 * Reads and validates the per-project `semantic.json` sidecar strictly read-only.
 * Never creates or mutates files, and never exposes invalid/unvalidated events as current trusted evidence.
 */
export async function loadProjectSemanticAnalysis(workspaceDir, projectId, { currentFingerprint = null } = {}) {
  if (!isNonEmptyString(projectId)) {
    return { state: 'missing', current: null, lastValid: null, stale: false, staleReason: null, errors: [] };
  }
  const fp = semanticFilePath(workspaceDir, projectId);
  let rawText;
  try {
    rawText = await fs.readFile(fp, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { state: 'missing', current: null, lastValid: null, stale: false, staleReason: null, errors: [] };
    }
    return {
      state: 'corrupt',
      current: null,
      lastValid: null,
      stale: false,
      staleReason: null,
      errors: [makeErr('READ_ERROR', '', `Unable to read semantic sidecar: ${err.message}`)]
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      state: 'corrupt',
      current: null,
      lastValid: null,
      stale: false,
      staleReason: null,
      errors: [makeErr('MALFORMED_JSON', '', `Semantic sidecar contains invalid JSON: ${err.message}`)]
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      state: 'corrupt',
      current: null,
      lastValid: null,
      stale: false,
      staleReason: null,
      errors: [makeErr('INVALID_SIDECAR', '', 'Semantic sidecar root must be an object.')]
    };
  }

  // Support both wrapped `{ current, lastValid }` storage and legacy bare envelope shape
  const rawCurrent = 'current' in parsed ? parsed.current : parsed;
  const rawLastValid = 'lastValid' in parsed ? parsed.lastValid : null;

  const lastValidCheck = rawLastValid ? validateSemanticEnvelope(rawLastValid) : null;
  // Strict policy: lastValid may ONLY contain a validated COMPLETE analysis snapshot.
  const safeLastValid =
    lastValidCheck?.valid && rawLastValid?.status === 'complete' ? rawLastValid : null;

  if (!rawCurrent) {
    return {
      state: 'missing',
      current: null,
      currentStatus: null,
      lastValid: safeLastValid,
      lastValidStatus: safeLastValid?.status ?? null,
      stale: false,
      staleReason: null,
      errors: []
    };
  }

  if (
    rawCurrent.envelopeVersion !== undefined &&
    rawCurrent.envelopeVersion !== SEMANTIC_ENVELOPE_VERSION
  ) {
    return {
      state: 'unsupported_version',
      current: null,
      currentStatus: null,
      lastValid: safeLastValid,
      lastValidStatus: safeLastValid?.status ?? null,
      stale: true,
      staleReason: `Unsupported envelopeVersion "${rawCurrent.envelopeVersion}".`,
      errors: [makeErr('UNSUPPORTED_ENVELOPE_VERSION', 'envelopeVersion', `Unsupported envelopeVersion "${rawCurrent.envelopeVersion}".`)]
    };
  }

  const check = validateSemanticEnvelope(rawCurrent);
  if (!check.valid) {
    return {
      state: 'invalid',
      current: null,
      currentStatus: null,
      lastValid: safeLastValid,
      lastValidStatus: safeLastValid?.status ?? null,
      stale: true,
      staleReason: 'Stored semantic analysis failed schema validation and cannot be trusted as current evidence.',
      errors: check.errors
    };
  }

  if (rawCurrent.status === 'failed') {
    return {
      state: 'failed',
      current: rawCurrent,
      currentStatus: 'failed',
      lastValid: safeLastValid,
      lastValidStatus: safeLastValid?.status ?? null,
      stale: true,
      staleReason: rawCurrent.error || 'Latest semantic analysis failed.',
      errors: []
    };
  }

  if (currentFingerprint) {
    const freshness = evaluateSemanticStaleness(rawCurrent, currentFingerprint);
    if (freshness.stale) {
      return {
        state: 'stale',
        current: { ...rawCurrent, status: 'stale' },
        currentStatus: 'stale',
        lastValid: safeLastValid,
        lastValidStatus: safeLastValid?.status ?? null,
        stale: true,
        staleReason: freshness.reason,
        changedComponents: freshness.changedComponents,
        errors: []
      };
    }
  }

  const isPartial = rawCurrent.status === 'partial';
  return {
    state: rawCurrent.status === 'stale' ? 'stale' : isPartial ? 'partial' : 'current',
    current: rawCurrent,
    currentStatus: rawCurrent.status,
    lastValid: safeLastValid,
    lastValidStatus: safeLastValid?.status ?? null,
    stale: rawCurrent.status === 'stale',
    staleReason: rawCurrent.status === 'stale' ? 'Semantic envelope is marked stale.' : null,
    errors: []
  };
}

/**
 * Atomically persists a semantic analysis envelope in `workspace/<projectId>/semantic.json`.
 * Never overwrites or erases `lastValid` when saving a failed or invalid analysis attempt.
 */
export async function saveProjectSemanticAnalysis(workspaceDir, projectId, envelope, { expectedSourceIds = null } = {}) {
  if (!isNonEmptyString(projectId)) {
    throw new SemanticEventsError('projectId is required.', 400, 'MISSING_PROJECT_ID');
  }
  const fp = semanticFilePath(workspaceDir, projectId);
  await fs.mkdir(path.dirname(fp), { recursive: true });

  // Preserve any existing valid COMPLETE `lastValid` snapshot ONLY (never promote partial/failed/stale)
  let existingLastValid = null;
  try {
    const existing = JSON.parse(await fs.readFile(fp, 'utf8'));
    const candidate = existing && typeof existing === 'object' && 'lastValid' in existing ? existing.lastValid : existing;
    if (candidate && validateSemanticEnvelope(candidate).valid && candidate.status === 'complete') {
      existingLastValid = candidate;
    }
  } catch {
    // No existing valid sidecar yet
  }

  const check = validateSemanticEnvelope(envelope, { expectedSourceIds });
  if (!check.valid) {
    // Preserve lastValid and do NOT persist invalid events as trusted evidence
    if (existingLastValid) {
      const now = new Date().toISOString();
      const failureEnvelope = {
        envelopeVersion: SEMANTIC_ENVELOPE_VERSION,
        schemaVersion: SEMANTIC_SCHEMA_VERSION,
        projectId,
        analysisRunId: isNonEmptyString(envelope?.analysisRunId) ? envelope.analysisRunId : `failed-${Date.now()}`,
        status: 'failed',
        provider: envelope?.provider?.id && PROVIDER_KIND_SET.has(envelope?.provider?.kind)
          ? { id: envelope.provider.id, kind: envelope.provider.kind, model: envelope.provider.model ?? null }
          : { id: 'unknown', kind: 'mock', model: null },
        inputFingerprint: envelope?.inputFingerprint?.fingerprint ? envelope.inputFingerprint : { fingerprint: 'invalid-attempt', components: {} },
        createdAt: now,
        updatedAt: now,
        semanticEvents: [],
        validationSummary: { valid: false, eventCount: 0, errorCount: check.errors.length },
        error: `Rejected invalid semantic analysis (${check.errors.length} validation error(s)).`,
        validationErrors: check.errors
      };
      await atomicWriteJson(fp, { current: failureEnvelope, lastValid: existingLastValid });
    }
    throw new SemanticEventsError(
      `Semantic envelope failed validation (${check.errors.length} error(s)).`,
      400,
      'INVALID_SEMANTIC_ENVELOPE',
      check.errors
    );
  }

  const isComplete = envelope.status === 'complete';
  const stored = {
    current: {
      ...envelope,
      validationSummary: {
        valid: true,
        eventCount: envelope.semanticEvents.length,
        errorCount: 0
      }
    },
    lastValid: isComplete ? structuredClone(envelope) : existingLastValid
  };
  await atomicWriteJson(fp, stored);
  return stored;
}

/**
 * Synthetic deterministic mock fixture envelope covering ALL 10 semantic event types,
 * competing hypotheses, mistake->correction links, and an unmapped source-only event.
 * Clearly identified as mock — contains zero real user recording content.
 */
export function createSyntheticSemanticFixtures({
  projectId = 'synthetic-fixture-project',
  analysisRunId = 'mock-run-0001',
  inputFingerprint = null,
  analyzedAt = '2027-01-01T00:00:00.000Z'
} = {}) {
  const fp = inputFingerprint ?? computeSemanticInputFingerprint({ analysisConfig: { fixture: 'synthetic-8a1' } });
  const baseProv = {
    providerId: 'mock-semantic-fixture',
    providerKind: 'mock',
    model: null,
    analysisRunId,
    analyzedAt,
    inputFingerprint: fp.fingerprint,
    transcriptLanguageCompatibility: 'english_only_unverified'
  };

  const makeEv = (partial) => ({
    schemaVersion: SEMANTIC_SCHEMA_VERSION,
    sourceId: 'syn-media-1',
    streamId: 'syn-stream-1',
    timeMappingStatus: 'mapped',
    transcriptRefs: [],
    relatedEvents: [],
    hypotheses: [{ label: partial.eventType, explanation: partial.explanation, basis: 'mock-fixture' }],
    confidence: { level: 'uncalibrated', score: null, basis: 'mock-synthetic-fixture' },
    uncertaintyReasons: ['Synthetic mock fixture — not real AI inference.'],
    suggestedAction: { actionType: 'none', autoApply: false },
    provenance: { ...baseProv },
    stale: false,
    ...partial
  });

  const semanticEvents = [
    makeEv({
      id: 'sem-01-topic',
      eventType: 'topic_boundary',
      classification: 'review',
      sourceStartSeconds: 0,
      sourceEndSeconds: 2,
      timelineStartSeconds: 0,
      timelineEndSeconds: 2,
      transcriptRefs: [{ segmentId: 'tr-0001', excerpt: '[SYNTHETIC] Now let us start section two.' }],
      explanation: 'Synthetic topic transition marker.',
      suggestedAction: { actionType: 'add_chapter', autoApply: false }
    }),
    makeEv({
      id: 'sem-02-repeat',
      eventType: 'repeated_explanation',
      classification: 'review',
      sourceStartSeconds: 10,
      sourceEndSeconds: 14,
      timelineStartSeconds: 10,
      timelineEndSeconds: 14,
      transcriptRefs: [{ segmentId: 'tr-0002', excerpt: '[SYNTHETIC] Same concept restated.' }],
      hypotheses: [
        { label: 'redundant_restatement', explanation: 'Repeats prior phrasing.', basis: 'mock-fixture' },
        { label: 'intentional_reinforcement', explanation: 'May reinforce key point for learners.', basis: 'conservative-alternative' }
      ],
      explanation: 'Synthetic repeated explanation with competing reinforcement hypothesis.',
      suggestedAction: { actionType: 'review_repetition', autoApply: false }
    }),
    makeEv({
      id: 'sem-03-false-start',
      eventType: 'false_start',
      classification: 'review',
      sourceStartSeconds: 20,
      sourceEndSeconds: 22,
      timelineStartSeconds: 20,
      timelineEndSeconds: 22,
      transcriptRefs: [{ segmentId: 'tr-0003', excerpt: '[SYNTHETIC] So we open the-- wait.' }],
      relatedEvents: [{ eventId: 'sem-04-retake', relation: 'original_take' }],
      explanation: 'Synthetic abandoned phrase followed by clean retake.',
      suggestedAction: { actionType: 'review_content', autoApply: false }
    }),
    makeEv({
      id: 'sem-04-retake',
      eventType: 'restart_retake',
      classification: 'preserve',
      sourceStartSeconds: 22.5,
      sourceEndSeconds: 26,
      timelineStartSeconds: 22.5,
      timelineEndSeconds: 26,
      transcriptRefs: [{ segmentId: 'tr-0004', excerpt: '[SYNTHETIC] So we open the settings dialog.' }],
      relatedEvents: [{ eventId: 'sem-03-false-start', relation: 'retake_of' }],
      explanation: 'Synthetic clean retake linked to prior false start.',
      suggestedAction: { actionType: 'preserve', autoApply: false }
    }),
    makeEv({
      id: 'sem-05-mistake',
      eventType: 'mistake_correction',
      classification: 'review',
      sourceStartSeconds: 30,
      sourceEndSeconds: 35,
      timelineStartSeconds: 30,
      timelineEndSeconds: 35,
      transcriptRefs: [{ segmentId: 'tr-0005', excerpt: '[SYNTHETIC] Use port 80, sorry, port 443.' }],
      explanation: 'Synthetic spoken mistake followed by self-correction; preserve corrected value.',
      suggestedAction: { actionType: 'review_content', autoApply: false }
    }),
    makeEv({
      id: 'sem-06-redundant',
      eventType: 'redundant_candidate',
      classification: 'review',
      sourceStartSeconds: 40,
      sourceEndSeconds: 44,
      timelineStartSeconds: 40,
      timelineEndSeconds: 44,
      transcriptRefs: [{ segmentId: 'tr-0006', excerpt: '[SYNTHETIC] Restating the configuration flag.' }],
      explanation: 'Synthetic candidate redundant explanation requiring human check.',
      suggestedAction: { actionType: 'review_repetition', autoApply: false }
    }),
    makeEv({
      id: 'sem-07-meaningful-pause',
      eventType: 'meaningful_pause',
      classification: 'preserve',
      sourceStartSeconds: 48,
      sourceEndSeconds: 50,
      timelineStartSeconds: 48,
      timelineEndSeconds: 50,
      explanation: 'Synthetic emphasis pause after a question; must be preserved.',
      suggestedAction: { actionType: 'preserve', autoApply: false }
    }),
    makeEv({
      id: 'sem-08-unnecessary-pause',
      eventType: 'unnecessary_pause_candidate',
      classification: 'candidate_trim',
      sourceStartSeconds: 55,
      sourceEndSeconds: 58,
      timelineStartSeconds: 55,
      timelineEndSeconds: 58,
      explanation: 'Synthetic pause candidate (evidence only — does not bypass trim safety gates).',
      suggestedAction: { actionType: 'trim_pause', autoApply: false }
    }),
    makeEv({
      id: 'sem-09-preserve',
      eventType: 'preserve_marker',
      classification: 'preserve',
      sourceStartSeconds: 60,
      sourceEndSeconds: 65,
      timelineStartSeconds: 60,
      timelineEndSeconds: 65,
      transcriptRefs: [{ segmentId: 'tr-0007', excerpt: '[SYNTHETIC] Critical safety warning step.' }],
      explanation: 'Synthetic important teaching content marked to preserve.',
      suggestedAction: { actionType: 'preserve', autoApply: false }
    }),
    makeEv({
      id: 'sem-10-uncertain-unmapped',
      eventType: 'uncertain_interpretation',
      classification: 'uncertain',
      sourceStartSeconds: 70,
      sourceEndSeconds: 74,
      timelineStartSeconds: null,
      timelineEndSeconds: null,
      timeMappingStatus: 'source_only_unmapped',
      hypotheses: [
        { label: 'unmapped_side_comment', explanation: 'Could be an off-topic aside.', basis: 'mock-fixture' },
        { label: 'important_context', explanation: 'Could explain a prerequisite step.', basis: 'conservative-alternative' }
      ],
      explanation: 'Synthetic unmapped source-only uncertain interpretation with no fabricated timeline coords.',
      suggestedAction: { actionType: 'none', autoApply: false }
    })
  ];

  return {
    envelopeVersion: SEMANTIC_ENVELOPE_VERSION,
    schemaVersion: SEMANTIC_SCHEMA_VERSION,
    projectId,
    analysisRunId,
    status: 'complete',
    provider: {
      id: 'mock-semantic-fixture',
      kind: 'mock',
      model: null,
      isMock: true
    },
    inputFingerprint: fp,
    intelligenceRef: { analyzedAt: null, status: null },
    createdAt: analyzedAt,
    updatedAt: analyzedAt,
    semanticEvents,
    validationSummary: { valid: true, eventCount: semanticEvents.length, errorCount: 0 },
    error: null
  };
}
