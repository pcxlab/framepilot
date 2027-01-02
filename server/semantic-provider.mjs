import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from './process-utils.mjs';
import { assessWhisperLanguageCompatibility } from './audio-intel.mjs';
import { resolveEventTimeMapping } from './editing-quality.mjs';
import {
  MAX_EXCERPT_LENGTH,
  SEMANTIC_CLASSIFICATIONS,
  SEMANTIC_ENVELOPE_VERSION,
  SEMANTIC_EVENT_TYPES,
  SEMANTIC_RELATION_TYPES,
  SEMANTIC_SCHEMA_VERSION,
  SEMANTIC_SUGGESTED_ACTIONS,
  computeSemanticInputFingerprint,
  saveProjectSemanticAnalysis,
  validateSemanticEnvelope,
  validateSemanticEvent
} from './semantic-events.mjs';

export const SEMANTIC_PROVIDER_ENV = Object.freeze({
  provider: 'FRAMEPILOT_SEMANTIC_PROVIDER',
  baseUrl: 'FRAMEPILOT_SEMANTIC_BASE_URL',
  model: 'FRAMEPILOT_SEMANTIC_MODEL',
  apiKey: 'FRAMEPILOT_SEMANTIC_API_KEY',
  allowExternal: 'FRAMEPILOT_SEMANTIC_ALLOW_EXTERNAL',
  timeoutMs: 'FRAMEPILOT_SEMANTIC_TIMEOUT_MS'
});

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;

const EVENT_TYPE_SET = new Set(SEMANTIC_EVENT_TYPES);
const CLASSIFICATION_SET = new Set(SEMANTIC_CLASSIFICATIONS);
const RELATION_SET = new Set(SEMANTIC_RELATION_TYPES);
const ACTION_SET = new Set(SEMANTIC_SUGGESTED_ACTIONS);

export class SemanticProviderError extends Error {
  constructor(message, statusCode = 400, code = 'SEMANTIC_PROVIDER_ERROR', details = null) {
    super(redactSensitiveText(String(message ?? 'Semantic provider error'), 500));
    this.name = 'SemanticProviderError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function isTruthyEnv(val) {
  const s = String(val ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function parseSafeTimeout(raw) {
  if (raw == null || raw === '') return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(n)));
}

function parseEndpoint(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, url: null, isLoopback: false, host: null, reason: 'Base URL is not configured.' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, url: null, isLoopback: false, host: null, reason: 'Base URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, url: null, isLoopback: false, host: null, reason: 'Only http:// and https:// base URLs are supported.' };
  }
  // Strip any accidental embedded credentials or query strings from reported host
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]';
  const cleanBase = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  return { valid: true, url: cleanBase, isLoopback, host: parsed.host, reason: null };
}

/**
 * Resolves safe, secret-free configuration status for the OpenAI-compatible HTTP semantic adapter.
 * Works for local/offline loopback servers (e.g., Ollama / LM Studio / llama.cpp) AND optional
 * external cloud APIs when explicit consent (`FRAMEPILOT_SEMANTIC_ALLOW_EXTERNAL=1`) is set.
 */
export function resolveOpenAiCompatibleConfig(env = process.env) {
  const endpoint = parseEndpoint(env?.[SEMANTIC_PROVIDER_ENV.baseUrl] ?? '');
  const model = typeof env?.[SEMANTIC_PROVIDER_ENV.model] === 'string' && env[SEMANTIC_PROVIDER_ENV.model].trim()
    ? env[SEMANTIC_PROVIDER_ENV.model].trim()
    : null;
  const apiKey = typeof env?.[SEMANTIC_PROVIDER_ENV.apiKey] === 'string' && env[SEMANTIC_PROVIDER_ENV.apiKey].trim()
    ? env[SEMANTIC_PROVIDER_ENV.apiKey].trim()
    : null;
  const allowExternal = isTruthyEnv(env?.[SEMANTIC_PROVIDER_ENV.allowExternal]);
  const timeoutMs = parseSafeTimeout(env?.[SEMANTIC_PROVIDER_ENV.timeoutMs]);

  const missingPrerequisites = [];
  if (!endpoint.valid) missingPrerequisites.push(`${SEMANTIC_PROVIDER_ENV.baseUrl} (${endpoint.reason})`);
  if (!model) missingPrerequisites.push(SEMANTIC_PROVIDER_ENV.model);

  const externalDataTransfer = endpoint.valid ? !endpoint.isLoopback : false;
  if (externalDataTransfer && !allowExternal) {
    missingPrerequisites.push(`${SEMANTIC_PROVIDER_ENV.allowExternal}=1 (required for non-loopback external data transfer)`);
  }
  if (externalDataTransfer && !apiKey) {
    missingPrerequisites.push(`${SEMANTIC_PROVIDER_ENV.apiKey} (required for external endpoint)`);
  }

  const configured = endpoint.valid && Boolean(model);
  const ready = configured && (!externalDataTransfer || (allowExternal && Boolean(apiKey)));

  return {
    id: 'openai-compatible',
    kind: endpoint.valid ? (endpoint.isLoopback ? 'local-llm' : 'cloud-llm') : 'local-llm',
    configured,
    ready,
    externalDataTransfer,
    externalConsentGranted: allowExternal,
    hasApiKey: Boolean(apiKey),
    baseUrlHost: endpoint.host,
    endpointUrl: endpoint.valid ? `${endpoint.url}/chat/completions` : null,
    model,
    timeoutMs,
    missingPrerequisites
  };
}

/**
 * Builds the minimal, secret-redacted prompt payload sent to a semantic provider.
 * Sends ONLY segment IDs, source bounds, and concise redacted transcript text — never full media.
 */
export function buildSemanticAnalysisMessages(transcriptSegments, { language = 'unknown' } = {}) {
  const compact = (transcriptSegments ?? []).map(seg => ({
    segmentId: seg.id,
    sourceId: seg.sourceId ?? null,
    streamId: seg.streamId ?? null,
    sourceStartSeconds: seg.sourceStartSeconds,
    sourceEndSeconds: seg.sourceEndSeconds,
    text: redactSensitiveText(String(seg.text ?? '').trim(), 600)
  }));

  const systemPrompt = [
    'You are FramePilot Semantic Evidence Analyzer.',
    'Analyze the provided timestamped transcript segments and return STRICT JSON ONLY matching: { "events": [ ... ] }.',
    'Do NOT invent transcript text, timestamps, segment IDs, or edits. Evidence only — never auto-apply.',
    `Allowed eventType values: ${SEMANTIC_EVENT_TYPES.join(', ')}.`,
    `Allowed classification values: ${SEMANTIC_CLASSIFICATIONS.join(', ')}.`,
    `Allowed relation values: ${SEMANTIC_RELATION_TYPES.join(', ')}.`,
    `Allowed suggestedAction.actionType values: ${SEMANTIC_SUGGESTED_ACTIONS.join(', ')}.`,
    'For each event include: id, eventType, classification, sourceStartSeconds, sourceEndSeconds, transcriptRefs ([{segmentId, excerpt}]), relatedEvents ([{eventId, relation}]), hypotheses ([{label, explanation}]), uncertaintyReasons (string[]), explanation, suggestedAction ({actionType, autoApply: false}).',
    'Prefer competing hypotheses and preserve corrections, retakes, meaningful pauses, and uncertain passages.',
    'Do NOT output numeric confidence scores; omit or set score to null.'
  ].join('\n');

  const userPrompt = JSON.stringify({
    declaredLanguage: language,
    segmentCount: compact.length,
    segments: compact
  });

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ];
}

function parseJsonFromContent(content) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new SemanticProviderError('Provider returned empty output.', 502, 'EMPTY_OUTPUT');
  }
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    throw new SemanticProviderError('Provider returned malformed JSON output.', 502, 'MALFORMED_OUTPUT');
  }
}

/**
 * Concrete vendor-neutral adapter for any OpenAI-compatible `/chat/completions` JSON endpoint
 * (supports loopback local servers like Ollama/LM Studio/llama.cpp and opt-in cloud APIs).
 */
export function createOpenAiCompatibleSemanticProvider() {
  return {
    id: 'openai-compatible',
    label: 'OpenAI-Compatible Semantic LLM Endpoint (local loopback or opt-in external)',
    capabilities: {
      semanticEvents: true,
      hypotheses: true,
      relatedEvents: true,
      calibratedConfidence: false,
      wordTimestamps: false,
      diarization: false,
      directEdlMutation: false
    },
    supportedLanguages: ['en', 'multilingual-model-dependent'],
    getStatus(env = process.env) {
      const cfg = resolveOpenAiCompatibleConfig(env);
      return {
        id: cfg.id,
        kind: cfg.kind,
        label: this.label,
        configured: cfg.configured,
        ready: cfg.ready,
        externalDataTransfer: cfg.externalDataTransfer,
        externalConsentGranted: cfg.externalConsentGranted,
        hasApiKey: cfg.hasApiKey,
        baseUrlHost: cfg.baseUrlHost,
        model: cfg.model,
        timeoutMs: cfg.timeoutMs,
        supportedLanguages: this.supportedLanguages,
        capabilities: this.capabilities,
        missingPrerequisites: cfg.missingPrerequisites
      };
    },
    async analyze({ transcriptSegments, language = 'unknown', signal, timeoutMs, env = process.env, fetchImpl = globalThis.fetch }) {
      const cfg = resolveOpenAiCompatibleConfig(env);
      if (!cfg.configured) {
        throw new SemanticProviderError(
          `Semantic provider "${this.id}" is not configured. Missing: ${cfg.missingPrerequisites.join('; ')}.`,
          503,
          'PROVIDER_UNCONFIGURED',
          { missingPrerequisites: cfg.missingPrerequisites }
        );
      }
      if (cfg.externalDataTransfer && (!cfg.externalConsentGranted || !cfg.hasApiKey)) {
        throw new SemanticProviderError(
          `External semantic endpoint blocked. Missing: ${cfg.missingPrerequisites.join('; ')}.`,
          403,
          'EXTERNAL_CONSENT_REQUIRED',
          { missingPrerequisites: cfg.missingPrerequisites }
        );
      }
      if (typeof fetchImpl !== 'function') {
        throw new SemanticProviderError('Fetch API is unavailable in this runtime.', 500, 'FETCH_UNAVAILABLE');
      }

      const apiKey = env?.[SEMANTIC_PROVIDER_ENV.apiKey];
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey && String(apiKey).trim()) {
        headers.Authorization = `Bearer ${String(apiKey).trim()}`;
      }

      const effectiveTimeout = parseSafeTimeout(timeoutMs ?? cfg.timeoutMs);
      const messages = buildSemanticAnalysisMessages(transcriptSegments, { language });

      let res;
      try {
        res = await fetchImpl(cfg.endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: cfg.model,
            temperature: 0,
            response_format: { type: 'json_object' },
            messages
          }),
          signal
        });
      } catch (err) {
        if (signal?.aborted) {
          const isTimeout = signal?.reason === 'timeout';
          throw new SemanticProviderError(
            isTimeout ? `Semantic provider timed out after ${effectiveTimeout}ms.` : 'Semantic analysis cancelled.',
            isTimeout ? 504 : 499,
            isTimeout ? 'TIMEOUT' : 'CANCELLED'
          );
        }
        throw new SemanticProviderError(
          `Unable to reach semantic provider host "${cfg.baseUrlHost}": ${redactSensitiveText(err?.message ?? 'network error', 200)}`,
          502,
          'PROVIDER_UNAVAILABLE'
        );
      }

      if (res.status === 401 || res.status === 403) {
        throw new SemanticProviderError(`Semantic provider authentication failed (HTTP ${res.status}).`, 401, 'AUTH_FAILED');
      }
      if (res.status === 429) {
        throw new SemanticProviderError('Semantic provider rate limited the request (HTTP 429).', 429, 'RATE_LIMITED');
      }
      if (!res.ok) {
        throw new SemanticProviderError(`Semantic provider returned HTTP ${res.status}.`, 502, 'PROVIDER_ERROR');
      }

      let data;
      try {
        data = await res.json();
      } catch {
        throw new SemanticProviderError('Semantic provider response body was not valid JSON.', 502, 'MALFORMED_OUTPUT');
      }

      const rawText = data?.choices?.[0]?.message?.content;
      const parsed = parseJsonFromContent(rawText);
      if (!parsed || !Array.isArray(parsed.events)) {
        throw new SemanticProviderError('Provider JSON must contain an "events" array.', 502, 'MALFORMED_OUTPUT');
      }

      return {
        provider: {
          id: this.id,
          kind: cfg.kind,
          model: data?.model ?? cfg.model,
          externalDataTransfer: cfg.externalDataTransfer
        },
        rawEvents: parsed.events
      };
    }
  };
}

// --- Provider registry ---
const semanticProviderRegistry = new Map();
registerSemanticProvider(createOpenAiCompatibleSemanticProvider());

export function registerSemanticProvider(provider) {
  if (!provider || typeof provider.id !== 'string' || !provider.id.trim() || typeof provider.analyze !== 'function') {
    throw new SemanticProviderError('Semantic provider must define id and analyze().', 400, 'INVALID_PROVIDER');
  }
  semanticProviderRegistry.set(provider.id.trim(), provider);
}

export function getSemanticProvider(id) {
  if (typeof id !== 'string' || !id.trim()) return null;
  return semanticProviderRegistry.get(id.trim()) ?? null;
}

export function listSemanticProviders(env = process.env) {
  return Array.from(semanticProviderRegistry.values()).map(p =>
    typeof p.getStatus === 'function'
      ? p.getStatus(env)
      : {
          id: p.id,
          kind: p.kind ?? 'unknown',
          label: p.label ?? p.id,
          configured: false,
          ready: false,
          externalDataTransfer: false,
          capabilities: p.capabilities ?? {},
          supportedLanguages: p.supportedLanguages ?? [],
          missingPrerequisites: []
        }
  );
}

export function resolveConfiguredProviderId(explicitId = null, env = process.env) {
  if (typeof explicitId === 'string' && explicitId.trim()) return explicitId.trim();
  if (typeof env?.[SEMANTIC_PROVIDER_ENV.provider] === 'string' && env[SEMANTIC_PROVIDER_ENV.provider].trim()) {
    return env[SEMANTIC_PROVIDER_ENV.provider].trim();
  }
  return null;
}

// --- Per-project active job tracking (isolated per projectId) ---
const activeJobsByProject = new Map();

export function getActiveSemanticJob(projectId) {
  const job = activeJobsByProject.get(projectId);
  if (!job) return null;
  return {
    analysisRunId: job.analysisRunId,
    projectId: job.projectId,
    providerId: job.providerId,
    status: job.status,
    startedAt: job.startedAt
  };
}

export function cancelActiveSemanticJob(projectId) {
  const job = activeJobsByProject.get(projectId);
  if (!job) return false;
  job.abortController.abort('cancelled');
  return true;
}

function normalizeProviderEvents({
  rawEvents,
  transcriptById,
  project,
  providerMeta,
  analysisRunId,
  analyzedAt,
  inputFingerprint,
  langCompatStatus,
  calibratedConfidence = false
}) {
  const validEvents = [];
  const rejectedEvents = [];
  const seenIds = new Set();

  for (let i = 0; i < rawEvents.length; i++) {
    const raw = rawEvents[i];
    if (!raw || typeof raw !== 'object') {
      rejectedEvents.push({ index: i, code: 'INVALID_EVENT', reason: 'Event entry must be an object.' });
      continue;
    }

    // Never allow provider to force autoApply=true
    if (raw.suggestedAction?.autoApply === true) {
      rejectedEvents.push({ index: i, code: 'AUTO_APPLY_FORBIDDEN', reason: 'Provider attempted to enable suggestedAction.autoApply.' });
      continue;
    }

    // Match referenced transcript segment for source/stream identity
    const firstRefId = Array.isArray(raw.transcriptRefs) && raw.transcriptRefs[0]?.segmentId
      ? String(raw.transcriptRefs[0].segmentId)
      : null;
    const matchedSeg = firstRefId ? transcriptById.get(firstRefId) ?? null : null;

    const sourceId = raw.sourceId ?? matchedSeg?.sourceId ?? null;
    const streamId = raw.streamId ?? matchedSeg?.streamId ?? null;
    const srcStart = raw.sourceStartSeconds ?? matchedSeg?.sourceStartSeconds;
    const srcEnd = raw.sourceEndSeconds ?? matchedSeg?.sourceEndSeconds;

    // Resolve canonical timeline mapping ONLY when valid; never fabricate timeline coords
    let timeMappingStatus = 'source_only_unmapped';
    let tlStart = null;
    let tlEnd = null;
    if (
      project?.edl?.segments?.length &&
      sourceId &&
      typeof srcStart === 'number' &&
      Number.isFinite(srcStart) &&
      typeof srcEnd === 'number' &&
      Number.isFinite(srcEnd)
    ) {
      const m = resolveEventTimeMapping(
        { sourceId, streamId, sourceStartSeconds: srcStart, sourceEndSeconds: srcEnd },
        { project, kind: 'interval' }
      );
      if (
        (m.status === 'mapped_edl' || m.status === 'mapped_edl_clipped') &&
        typeof m.timelineStartSeconds === 'number' &&
        typeof m.timelineEndSeconds === 'number'
      ) {
        timeMappingStatus = 'mapped';
        tlStart = m.timelineStartSeconds;
        tlEnd = m.timelineEndSeconds;
      } else if (m.status === 'outside_edl_trim') {
        timeMappingStatus = 'outside_edl_trim';
      }
    }

    const safeRefs = Array.isArray(raw.transcriptRefs)
      ? raw.transcriptRefs
          .filter(r => r && typeof r.segmentId === 'string' && r.segmentId.trim())
          .map(r => ({
            segmentId: r.segmentId.trim(),
            excerpt: r.excerpt != null ? redactSensitiveText(String(r.excerpt), MAX_EXCERPT_LENGTH) : null
          }))
      : [];

    const safeRelated = Array.isArray(raw.relatedEvents)
      ? raw.relatedEvents.filter(r => r && typeof r.eventId === 'string' && RELATION_SET.has(r.relation))
      : [];

    const uncertaintyReasons = Array.isArray(raw.uncertaintyReasons)
      ? raw.uncertaintyReasons.filter(u => typeof u === 'string' && u.trim()).map(u => u.trim())
      : [];
    if (langCompatStatus === 'english_only_unverified' && !uncertaintyReasons.some(u => /english-only/i.test(u))) {
      uncertaintyReasons.push('Source transcript comes from an English-only Whisper model without automatic language detection.');
    }

    // Confidence stays uncalibrated unless provider explicitly documents calibration
    const confidence =
      calibratedConfidence && raw.confidence && typeof raw.confidence === 'object'
        ? raw.confidence
        : { level: 'uncalibrated', score: null, basis: `${providerMeta.id}-uncalibrated` };

    const candidate = {
      schemaVersion: SEMANTIC_SCHEMA_VERSION,
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `sem-${analysisRunId.slice(0, 6)}-${String(i + 1).padStart(4, '0')}`,
      eventType: EVENT_TYPE_SET.has(raw.eventType) ? raw.eventType : raw.eventType,
      classification: CLASSIFICATION_SET.has(raw.classification) ? raw.classification : raw.classification,
      sourceId,
      streamId,
      sourceStartSeconds: srcStart,
      sourceEndSeconds: srcEnd,
      timelineStartSeconds: tlStart,
      timelineEndSeconds: tlEnd,
      timeMappingStatus,
      transcriptRefs: safeRefs,
      relatedEvents: safeRelated,
      hypotheses: Array.isArray(raw.hypotheses) ? raw.hypotheses : [],
      confidence,
      uncertaintyReasons,
      explanation: typeof raw.explanation === 'string' ? redactSensitiveText(raw.explanation.trim(), 600) : '',
      suggestedAction: {
        actionType: ACTION_SET.has(raw.suggestedAction?.actionType) ? raw.suggestedAction.actionType : 'none',
        autoApply: false
      },
      provenance: {
        providerId: providerMeta.id,
        providerKind: providerMeta.kind,
        model: providerMeta.model ?? null,
        analysisRunId,
        analyzedAt,
        inputFingerprint: inputFingerprint.fingerprint,
        transcriptLanguageCompatibility: langCompatStatus
      },
      stale: false
    };

    if (seenIds.has(candidate.id)) {
      rejectedEvents.push({ index: i, code: 'DUPLICATE_EVENT_ID', reason: `Duplicate event id "${candidate.id}".` });
      continue;
    }

    const evCheck = validateSemanticEvent(candidate, { index: i, expectedAnalysisRunId: analysisRunId });
    if (!evCheck.valid) {
      rejectedEvents.push({ index: i, code: evCheck.errors[0]?.code ?? 'INVALID_EVENT', reason: evCheck.errors.map(e => e.message).join('; ') });
      continue;
    }

    seenIds.add(candidate.id);
    validEvents.push(candidate);
  }

  return { validEvents, rejectedEvents };
}

/**
 * Executes an explicit, provider-independent semantic analysis run for a single project.
 * Never mutates `project.edl` or `project.sync`, enforces per-project concurrency lock,
 * rechecks input fingerprint before saving, and preserves `lastValid` on partial/failed/stale runs.
 */
export async function runSemanticAnalysis({
  project,
  intelligence = null,
  workspaceDir,
  providerId = null,
  provider = null,
  signal = null,
  timeoutMs = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  analysisConfig = null,
  getLiveInputFingerprint = null
}) {
  if (!project?.id) {
    throw new SemanticProviderError('Project ID is required.', 400, 'NO_PROJECT');
  }
  if (!workspaceDir) {
    throw new SemanticProviderError('workspaceDir is required.', 400, 'NO_WORKSPACE');
  }

  // Per-project duplicate concurrent run protection
  if (activeJobsByProject.has(project.id)) {
    throw new SemanticProviderError(
      `Semantic analysis is already running for project "${project.id}". Wait or cancel it first.`,
      409,
      'JOB_ALREADY_RUNNING'
    );
  }

  const resolvedId = provider ? provider.id : resolveConfiguredProviderId(providerId, env);
  if (!resolvedId) {
    throw new SemanticProviderError(
      `No semantic provider selected or configured. Set ${SEMANTIC_PROVIDER_ENV.provider} or pass providerId explicitly.`,
      503,
      'PROVIDER_UNCONFIGURED'
    );
  }
  const activeProvider = provider ?? getSemanticProvider(resolvedId);
  if (!activeProvider) {
    throw new SemanticProviderError(
      `Unknown semantic provider "${resolvedId}".`,
      400,
      'UNKNOWN_PROVIDER'
    );
  }
  const status = typeof activeProvider.getStatus === 'function' ? activeProvider.getStatus(env) : { ready: true, kind: activeProvider.kind ?? 'deterministic', missingPrerequisites: [] };
  if (status.ready === false) {
    throw new SemanticProviderError(
      `Semantic provider "${activeProvider.id}" is not ready. Missing: ${(status.missingPrerequisites ?? []).join('; ')}.`,
      status.externalDataTransfer && !status.externalConsentGranted ? 403 : 503,
      status.externalDataTransfer && !status.externalConsentGranted ? 'EXTERNAL_CONSENT_REQUIRED' : 'PROVIDER_UNCONFIGURED',
      { missingPrerequisites: status.missingPrerequisites ?? [] }
    );
  }

  // Validate transcript prerequisites before calling provider
  const transcript = intelligence?.transcription ?? null;
  const segments = Array.isArray(transcript?.segments) ? transcript.segments : [];
  if (!intelligence || intelligence.stale === true) {
    throw new SemanticProviderError('Audio/visual intelligence is missing or stale. Run current transcription first.', 400, 'TRANSCRIPT_UNAVAILABLE');
  }
  if (!transcript || transcript.status !== 'ok' || segments.length === 0) {
    throw new SemanticProviderError(
      `Usable transcript unavailable (status="${transcript?.status ?? 'missing'}", segments=${segments.length}).`,
      400,
      'TRANSCRIPT_UNAVAILABLE'
    );
  }
  const langCompat =
    transcript.languageCompatibility ??
    assessWhisperLanguageCompatibility({
      modelFile: intelligence?.model?.file ?? null,
      language: intelligence?.model?.language ?? 'en'
    });
  if (langCompat.status === 'mismatch') {
    throw new SemanticProviderError(
      langCompat.warning || 'Configured Whisper model/language mismatch prevents reliable semantic analysis.',
      400,
      'UNSUPPORTED_LANGUAGE'
    );
  }
  const langCompatStatus = ['english_only_unverified', 'mismatch', 'multilingual_configured', 'unknown'].includes(langCompat.status)
    ? langCompat.status
    : 'unknown';

  const analysisRunId = randomUUID();
  const startedAt = new Date().toISOString();
  const startFingerprint = computeSemanticInputFingerprint({ project, intelligence, analysisConfig });
  const abortController = new AbortController();
  const effectiveTimeout = parseSafeTimeout(timeoutMs ?? status.timeoutMs);

  let timer = null;
  const onExternalAbort = () => abortController.abort('cancelled');
  if (signal) {
    if (signal.aborted) {
      throw new SemanticProviderError('Semantic analysis cancelled before start.', 499, 'CANCELLED');
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  timer = setTimeout(() => abortController.abort('timeout'), effectiveTimeout);
  timer.unref?.();

  activeJobsByProject.set(project.id, {
    analysisRunId,
    projectId: project.id,
    providerId: activeProvider.id,
    status: 'running',
    startedAt,
    abortController
  });

  const transcriptById = new Map(segments.map(s => [s.id, s]));

  const persistFailure = async (errMsg, code) => {
    const now = new Date().toISOString();
    const failEnv = {
      envelopeVersion: SEMANTIC_ENVELOPE_VERSION,
      schemaVersion: SEMANTIC_SCHEMA_VERSION,
      projectId: project.id,
      analysisRunId,
      status: 'failed',
      provider: {
        id: activeProvider.id,
        kind: status.kind === 'mock' ? 'mock' : (status.kind ?? 'local-llm'),
        model: status.model ?? null
      },
      inputFingerprint: startFingerprint,
      createdAt: startedAt,
      updatedAt: now,
      semanticEvents: [],
      validationSummary: { valid: true, eventCount: 0, errorCount: 0 },
      error: redactSensitiveText(`${code}: ${errMsg}`, 500)
    };
    await saveProjectSemanticAnalysis(workspaceDir, project.id, failEnv).catch(() => {});
    return failEnv;
  };

  try {
    const out = await activeProvider.analyze({
      project,
      intelligence,
      transcriptSegments: segments,
      language: intelligence?.model?.language ?? 'unknown',
      inputFingerprint: startFingerprint,
      analysisRunId,
      signal: abortController.signal,
      timeoutMs: effectiveTimeout,
      env,
      fetchImpl
    });

    if (abortController.signal.aborted) {
      const isTimeout = abortController.signal.reason === 'timeout';
      throw new SemanticProviderError(
        isTimeout ? `Semantic provider timed out after ${effectiveTimeout}ms.` : 'Semantic analysis cancelled.',
        isTimeout ? 504 : 499,
        isTimeout ? 'TIMEOUT' : 'CANCELLED'
      );
    }

    const providerMeta = {
      id: out?.provider?.id ?? activeProvider.id,
      kind: out?.provider?.kind ?? status.kind ?? 'local-llm',
      model: out?.provider?.model ?? status.model ?? null,
      externalDataTransfer: Boolean(out?.provider?.externalDataTransfer ?? status.externalDataTransfer)
    };
    if (providerMeta.kind === 'mock' || out?.provider?.isMock === true) {
      throw new SemanticProviderError('Mock provider output cannot be persisted as real semantic inference.', 400, 'MOCK_OUTPUT_REJECTED');
    }

    const rawEvents = Array.isArray(out?.rawEvents) ? out.rawEvents : [];
    const { validEvents, rejectedEvents } = normalizeProviderEvents({
      rawEvents,
      transcriptById,
      project,
      providerMeta,
      analysisRunId,
      analyzedAt: new Date().toISOString(),
      inputFingerprint: startFingerprint,
      langCompatStatus,
      calibratedConfidence: Boolean(activeProvider.capabilities?.calibratedConfidence)
    });

    // Recheck live input fingerprint BEFORE persisting to prevent stale write-back
    const latestFingerprint =
      typeof getLiveInputFingerprint === 'function'
        ? await getLiveInputFingerprint()
        : computeSemanticInputFingerprint({ project, intelligence, analysisConfig });
    if (latestFingerprint?.fingerprint !== startFingerprint.fingerprint) {
      const staleEnv = await persistFailure(
        'Project inputs changed while semantic analysis was running; discarding result to protect freshness.',
        'STALE_INPUT_DURING_ANALYSIS'
      );
      staleEnv.status = 'stale';
      throw new SemanticProviderError(
        'Project inputs changed during semantic analysis; result rejected and lastValid preserved.',
        409,
        'STALE_INPUT_DURING_ANALYSIS'
      );
    }

    const finishedAt = new Date().toISOString();
    const envStatus =
      rawEvents.length > 0 && validEvents.length === 0
        ? 'failed'
        : rejectedEvents.length > 0
          ? 'partial'
          : 'complete';

    const envelope = {
      envelopeVersion: SEMANTIC_ENVELOPE_VERSION,
      schemaVersion: SEMANTIC_SCHEMA_VERSION,
      projectId: project.id,
      analysisRunId,
      status: envStatus,
      provider: {
        id: providerMeta.id,
        kind: providerMeta.kind,
        model: providerMeta.model,
        externalDataTransfer: providerMeta.externalDataTransfer
      },
      inputFingerprint: startFingerprint,
      createdAt: startedAt,
      updatedAt: finishedAt,
      semanticEvents: validEvents,
      validationSummary: { valid: rejectedEvents.length === 0, eventCount: validEvents.length, errorCount: rejectedEvents.length },
      ...(rejectedEvents.length > 0 ? { rejectedEvents } : {}),
      error: envStatus === 'failed' ? 'All provider-returned semantic events failed schema validation.' : null
    };

    if (envStatus !== 'failed') {
      const check = validateSemanticEnvelope(envelope);
      if (!check.valid) {
        await persistFailure(`Envelope validation failed: ${check.errors.map(e => e.message).join('; ')}`, 'INVALID_ENVELOPE');
        throw new SemanticProviderError('Semantic envelope failed validation.', 502, 'INVALID_ENVELOPE', check.errors);
      }
    }

    const stored = await saveProjectSemanticAnalysis(workspaceDir, project.id, envelope);
    return { envelope: stored.current, lastValid: stored.lastValid, rejectedCount: rejectedEvents.length };
  } catch (err) {
    if (err instanceof SemanticProviderError) {
      if (err.code !== 'STALE_INPUT_DURING_ANALYSIS' && err.code !== 'INVALID_ENVELOPE') {
        await persistFailure(err.message, err.code);
      }
      throw err;
    }
    const isAbort = abortController.signal.aborted;
    const isTimeout = isAbort && abortController.signal.reason === 'timeout';
    const wrapped = new SemanticProviderError(
      isTimeout
        ? `Semantic provider timed out after ${effectiveTimeout}ms.`
        : isAbort
          ? 'Semantic analysis cancelled.'
          : redactSensitiveText(err?.message ?? 'Unexpected provider error.', 300),
      isTimeout ? 504 : isAbort ? 499 : 502,
      isTimeout ? 'TIMEOUT' : isAbort ? 'CANCELLED' : 'PROVIDER_ERROR'
    );
    await persistFailure(wrapped.message, wrapped.code);
    throw wrapped;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    activeJobsByProject.delete(project.id);
  }
}
