export const UNDERSTAND_SCHEMA_VERSION = '1.0.0';
export const CONTENT_UNDERSTANDING_FLAG_ENV = 'FRAMEPILOT_CONTENT_UNDERSTANDING';

export const UNDERSTANDING_CAPABILITIES = [
  'shotBoundaries',
  'freezes',
  'blacks',
  'ocrText',
  'captions',
  'audioEvents',
  'topics',
  'highlights'
];

export class ContentIntelError extends Error {
  constructor(message, statusCode = 400, code = 'CONTENT_INTEL_ERROR') {
    super(message);
    this.name = 'ContentIntelError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Feature flag gate. Content understanding endpoints are opt-in until real providers are approved.
 * Enable by setting `FRAMEPILOT_CONTENT_UNDERSTANDING=1` (or `true`).
 */
export function isContentUnderstandingEnabled(env = process.env) {
  const val = String(env?.[CONTENT_UNDERSTANDING_FLAG_ENV] ?? '').trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes' || val === 'on';
}

export function normalizeCapabilities(raw = {}) {
  const caps = {};
  for (const key of UNDERSTANDING_CAPABILITIES) {
    caps[key] = Boolean(raw[key]);
  }
  return caps;
}

/**
 * Returns an empty unified content-understanding document with every optional section initialized.
 */
export function createEmptyUnifiedDocument({ projectId, provider, realFfmpegMerged = false, mockDataIncluded = false, notes = [] }) {
  return {
    schemaVersion: UNDERSTAND_SCHEMA_VERSION,
    projectId: projectId ?? 'unknown',
    generatedAt: new Date().toISOString(),
    provider: {
      id: provider.id,
      kind: provider.kind,
      label: provider.label,
      capabilities: normalizeCapabilities(provider.capabilities)
    },
    shotBoundaries: [],
    freezes: [],
    blacks: [],
    ocrText: [],
    captions: [],
    audioEvents: [],
    topics: [],
    highlights: [],
    provenance: {
      realFfmpegMerged: Boolean(realFfmpegMerged),
      mockDataIncluded: Boolean(mockDataIncluded),
      notes: Array.isArray(notes) ? notes : []
    }
  };
}

/**
 * Maps already-persisted deterministic FFmpeg intelligence (`intelligence.json`)
 * into the unified schema WITHOUT running FFmpeg or mutating the sidecar/EDL/sync.
 */
export function mapExistingIntelligenceToUnified(intelligence) {
  const mapped = {
    shotBoundaries: [],
    freezes: [],
    blacks: [],
    captions: [],
    audioEvents: []
  };
  if (!intelligence || typeof intelligence !== 'object') return mapped;

  const va = intelligence.visualAnalysis;
  if (va && Array.isArray(va.events)) {
    for (const ev of va.events) {
      if (ev.type === 'scene_change') {
        mapped.shotBoundaries.push({
          id: ev.id,
          sourceId: ev.sourceId,
          streamId: ev.streamId,
          sourceTimeSeconds: ev.sourceStartSeconds,
          timelineTimeSeconds: ev.timelineStartSeconds ?? null,
          score: ev.score ?? null,
          method: ev.detectionMethod ?? 'ffmpeg-scdet'
        });
      } else if (ev.type === 'freeze') {
        mapped.freezes.push({
          id: ev.id,
          sourceId: ev.sourceId,
          streamId: ev.streamId,
          sourceStartSeconds: ev.sourceStartSeconds,
          sourceEndSeconds: ev.sourceEndSeconds,
          durationSeconds: ev.durationSeconds,
          timelineStartSeconds: ev.timelineStartSeconds ?? null,
          timelineEndSeconds: ev.timelineEndSeconds ?? null,
          method: ev.detectionMethod ?? 'ffmpeg-freezedetect'
        });
      } else if (ev.type === 'black_frame') {
        mapped.blacks.push({
          id: ev.id,
          sourceId: ev.sourceId,
          streamId: ev.streamId,
          sourceStartSeconds: ev.sourceStartSeconds,
          sourceEndSeconds: ev.sourceEndSeconds,
          durationSeconds: ev.durationSeconds,
          timelineStartSeconds: ev.timelineStartSeconds ?? null,
          timelineEndSeconds: ev.timelineEndSeconds ?? null,
          method: ev.detectionMethod ?? 'ffmpeg-blackdetect'
        });
      }
    }
  }

  const tr = intelligence.transcription;
  const trUsable =
    tr &&
    Array.isArray(tr.segments) &&
    !intelligence.stale &&
    intelligence.status !== 'failed' &&
    (typeof tr.status !== 'string' || tr.status === 'ok');
  if (trUsable) {
    for (const seg of tr.segments) {
      mapped.captions.push({
        id: seg.id,
        sourceId: seg.sourceId,
        streamId: seg.streamId,
        text: seg.text,
        sourceStartSeconds: seg.sourceStartSeconds,
        sourceEndSeconds: seg.sourceEndSeconds,
        durationSeconds: seg.durationSeconds,
        timelineStartSeconds: seg.timelineStartSeconds ?? null,
        timelineEndSeconds: seg.timelineEndSeconds ?? null,
        method: intelligence.model?.engine ?? 'ffmpeg-whisper.cpp'
      });
    }
  }

  const sil = intelligence.silence;
  if (sil) {
    for (const p of sil.pauses ?? []) {
      mapped.audioEvents.push({
        id: p.id,
        sourceId: p.sourceId,
        streamId: p.streamId,
        eventType: 'pause',
        sourceStartSeconds: p.sourceStartSeconds,
        sourceEndSeconds: p.sourceEndSeconds,
        durationSeconds: p.durationSeconds,
        timelineStartSeconds: p.timelineStartSeconds ?? null,
        timelineEndSeconds: p.timelineEndSeconds ?? null,
        method: 'ffmpeg-silencedetect'
      });
    }
    for (const s of sil.speechIntervals ?? []) {
      mapped.audioEvents.push({
        id: s.id,
        sourceId: s.sourceId,
        streamId: s.streamId,
        eventType: 'speech',
        sourceStartSeconds: s.sourceStartSeconds,
        sourceEndSeconds: s.sourceEndSeconds,
        durationSeconds: s.durationSeconds,
        timelineStartSeconds: s.timelineStartSeconds ?? null,
        timelineEndSeconds: s.timelineEndSeconds ?? null,
        method: 'ffmpeg-silencedetect-complement'
      });
    }
  }

  return mapped;
}

/**
 * Deterministic mock provider for tests and contract verification.
 * Never claims to be real AI analysis or FFmpeg detection.
 */
export function createMockContentProvider() {
  return {
    id: 'mock',
    kind: 'mock',
    label: 'Deterministic Mock Provider (testing only)',
    capabilities: {
      shotBoundaries: true,
      freezes: true,
      blacks: true,
      ocrText: true,
      captions: true,
      audioEvents: true,
      topics: true,
      highlights: true
    },
    async understand({ project, intelligence = null, options = {} }) {
      const duration = Math.max(
        1,
        Number(options.durationSeconds) ||
          Number(project?.edl?.totalDurationSeconds) ||
          Number(project?.media?.[0]?.durationSeconds) ||
          10
      );
      const firstMedia = project?.media?.[0] ?? { id: 'mock-source', streams: [{ id: 'mock-stream' }] };
      const sourceId = firstMedia.id;
      const streamId = firstMedia.streams?.[0]?.id ?? 'mock-stream';
      const cutAt = roundSec(duration / 2);
      const capEnd = roundSec(Math.min(duration, 3.0));
      const pauseStart = roundSec(Math.min(duration, capEnd));
      const pauseEnd = roundSec(Math.min(duration, pauseStart + Math.min(1.0, duration - pauseStart)));

      const base = createEmptyUnifiedDocument({
        projectId: project?.id ?? 'mock-project',
        provider: this,
        realFfmpegMerged: Boolean(options.mergeExistingFfmpeg && intelligence),
        mockDataIncluded: true,
        notes: ['Output includes deterministic mock entries intended strictly for contract verification and testing.']
      });

      base.shotBoundaries = [
        {
          id: 'mock-shot-0001',
          sourceId,
          streamId,
          sourceTimeSeconds: cutAt,
          timelineTimeSeconds: cutAt,
          score: null,
          method: 'mock'
        }
      ];
      base.freezes = [
        {
          id: 'mock-freeze-0001',
          sourceId,
          streamId,
          sourceStartSeconds: 0,
          sourceEndSeconds: roundSec(Math.min(duration, 2.0)),
          durationSeconds: roundSec(Math.min(duration, 2.0)),
          timelineStartSeconds: 0,
          timelineEndSeconds: roundSec(Math.min(duration, 2.0)),
          method: 'mock'
        }
      ];
      base.blacks = [];
      base.ocrText = [
        {
          id: 'mock-ocr-0001',
          sourceId,
          streamId,
          text: project?.name ? `${project.name} — Sample Screen Title` : 'Sample Screen Title',
          sourceTimeSeconds: 0.5,
          timelineTimeSeconds: 0.5,
          region: { x: 40, y: 40, width: 320, height: 64 },
          confidence: null,
          method: 'mock'
        }
      ];
      base.captions = [
        {
          id: 'mock-cap-0001',
          sourceId,
          streamId,
          text: 'Mock caption line for contract testing.',
          sourceStartSeconds: 0,
          sourceEndSeconds: capEnd,
          durationSeconds: capEnd,
          timelineStartSeconds: 0,
          timelineEndSeconds: capEnd,
          method: 'mock'
        }
      ];
      if (pauseEnd > pauseStart) {
        base.audioEvents = [
          {
            id: 'mock-aud-0001',
            sourceId,
            streamId,
            eventType: 'pause',
            sourceStartSeconds: pauseStart,
            sourceEndSeconds: pauseEnd,
            durationSeconds: roundSec(pauseEnd - pauseStart),
            timelineStartSeconds: pauseStart,
            timelineEndSeconds: pauseEnd,
            method: 'mock'
          }
        ];
      }
      base.topics = [
        {
          id: 'mock-topic-0001',
          title: 'Opening Overview',
          summary: 'Deterministic mock topic covering the first half of the recording.',
          sourceStartSeconds: 0,
          sourceEndSeconds: cutAt,
          timelineStartSeconds: 0,
          timelineEndSeconds: cutAt,
          basis: 'mock'
        },
        {
          id: 'mock-topic-0002',
          title: 'Main Walkthrough',
          summary: 'Deterministic mock topic covering the second half of the recording.',
          sourceStartSeconds: cutAt,
          sourceEndSeconds: roundSec(duration),
          timelineStartSeconds: cutAt,
          timelineEndSeconds: roundSec(duration),
          basis: 'mock'
        }
      ];
      base.highlights = [
        {
          id: 'mock-hl-0001',
          kind: 'callout',
          title: 'Key Step (Mock)',
          reason: 'Deterministic highlight placeholder for testing downstream workflows.',
          timelineStartSeconds: roundSec(Math.min(duration, 1.0)),
          timelineEndSeconds: roundSec(Math.min(duration, 4.0)),
          basis: 'mock'
        }
      ];

      return base;
    }
  };
}

/**
 * Validates that a provider output conforms strictly to the unified content-understanding contract.
 */
export function validateUnderstandingDocument(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object') {
    return { valid: false, errors: ['Understanding output must be an object.'] };
  }
  if (doc.schemaVersion !== UNDERSTAND_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion "${doc.schemaVersion}". Expected "${UNDERSTAND_SCHEMA_VERSION}".`);
  }
  if (!doc.projectId || typeof doc.projectId !== 'string') {
    errors.push('projectId must be a non-empty string.');
  }
  if (!doc.provider || typeof doc.provider.id !== 'string' || typeof doc.provider.kind !== 'string') {
    errors.push('provider must include id and kind.');
  }
  for (const field of UNDERSTANDING_CAPABILITIES) {
    if (!Array.isArray(doc[field])) {
      errors.push(`${field} must be an array (empty [] when unsupported by provider).`);
    }
  }
  if (!doc.provenance || typeof doc.provenance !== 'object') {
    errors.push('provenance object is required.');
  }
  return { valid: errors.length === 0, errors };
}

// Provider registry (deterministic mock pre-registered; future local/cloud providers register here)
const providerRegistry = new Map();
registerContentProvider(createMockContentProvider());

export function registerContentProvider(provider) {
  if (!provider || typeof provider.id !== 'string' || typeof provider.understand !== 'function') {
    throw new ContentIntelError('Provider must define id and understand() function.', 400, 'INVALID_PROVIDER');
  }
  providerRegistry.set(provider.id, {
    ...provider,
    capabilities: normalizeCapabilities(provider.capabilities)
  });
}

export function getContentProvider(id = 'mock') {
  return providerRegistry.get(id) ?? null;
}

export function listContentProviders() {
  return Array.from(providerRegistry.values()).map(p => ({
    id: p.id,
    kind: p.kind,
    label: p.label,
    capabilities: p.capabilities
  }));
}

/**
 * Executes a registered (or custom-injected) content-understanding provider without touching
 * project state, EDLs, sync records, or running FFmpeg detection.
 */
export async function understandProjectContent({
  project,
  intelligence = null,
  providerId = 'mock',
  provider = null,
  options = {}
}) {
  const activeProvider = provider ?? getContentProvider(providerId);
  if (!activeProvider) {
    throw new ContentIntelError(
      `Unknown content understanding provider "${providerId}". Available: ${Array.from(providerRegistry.keys()).join(', ')}.`,
      400,
      'UNKNOWN_PROVIDER'
    );
  }
  if (typeof activeProvider.understand !== 'function') {
    throw new ContentIntelError('Provider must implement understand().', 400, 'INVALID_PROVIDER');
  }

  const normalized = await activeProvider.understand({ project, intelligence, options });

  // Optionally merge already-computed real FFmpeg detections WITHOUT overwriting provider sections or running FFmpeg
  if (options.mergeExistingFfmpeg && intelligence) {
    const ffmpegData = mapExistingIntelligenceToUnified(intelligence);
    if (ffmpegData.shotBoundaries.length > 0 && !activeProvider.capabilities?.shotBoundaries) {
      normalized.shotBoundaries = ffmpegData.shotBoundaries;
    }
    if (ffmpegData.freezes.length > 0 && !activeProvider.capabilities?.freezes) {
      normalized.freezes = ffmpegData.freezes;
    }
    if (ffmpegData.blacks.length > 0 && !activeProvider.capabilities?.blacks) {
      normalized.blacks = ffmpegData.blacks;
    }
    if (ffmpegData.captions.length > 0 && !activeProvider.capabilities?.captions) {
      normalized.captions = ffmpegData.captions;
    }
    if (ffmpegData.audioEvents.length > 0 && !activeProvider.capabilities?.audioEvents) {
      normalized.audioEvents = ffmpegData.audioEvents;
    }
    normalized.provenance.realFfmpegMerged = true;
  }

  const check = validateUnderstandingDocument(normalized);
  if (!check.valid) {
    throw new ContentIntelError(
      `Provider "${activeProvider.id}" returned invalid understanding schema: ${check.errors.join('; ')}`,
      500,
      'INVALID_UNDERSTANDING_OUTPUT'
    );
  }

  return normalized;
}

function roundSec(val) {
  return Number(Number(val).toFixed(3));
}
