import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTENT_UNDERSTANDING_FLAG_ENV,
  UNDERSTAND_SCHEMA_VERSION,
  createEmptyUnifiedDocument,
  getContentProvider,
  isContentUnderstandingEnabled,
  listContentProviders,
  mapExistingIntelligenceToUnified,
  registerContentProvider,
  understandProjectContent,
  validateUnderstandingDocument
} from '../server/content-intel.mjs';

test('feature flag defaults to disabled and accepts explicit truthy values', () => {
  assert.equal(isContentUnderstandingEnabled({}), false);
  assert.equal(isContentUnderstandingEnabled({ [CONTENT_UNDERSTANDING_FLAG_ENV]: '0' }), false);
  assert.equal(isContentUnderstandingEnabled({ [CONTENT_UNDERSTANDING_FLAG_ENV]: 'false' }), false);
  assert.equal(isContentUnderstandingEnabled({ [CONTENT_UNDERSTANDING_FLAG_ENV]: '1' }), true);
  assert.equal(isContentUnderstandingEnabled({ [CONTENT_UNDERSTANDING_FLAG_ENV]: 'true' }), true);
});

test('mock provider returns deterministic schema-valid results without mutating project/EDL/sync', async () => {
  const project = {
    id: 'p-mock',
    name: 'Demo Tutorial',
    media: [{ id: 'm1', name: 'scr.mp4', durationSeconds: 20, streams: [{ id: 'v1' }] }],
    edl: { version: 24, edlHash: 'abc', totalDurationSeconds: 20 },
    sync: { status: 'complete', results: { v1: { offsetSeconds: 0 } } }
  };
  const projSnap = JSON.stringify(project);

  const a = await understandProjectContent({ project, providerId: 'mock' });
  const b = await understandProjectContent({ project, providerId: 'mock' });

  assert.equal(a.schemaVersion, UNDERSTAND_SCHEMA_VERSION);
  assert.equal(a.provider.id, 'mock');
  assert.equal(a.provider.kind, 'mock');
  assert.equal(a.provenance.mockDataIncluded, true);
  assert.equal(a.provenance.realFfmpegMerged, false);
  assert.equal(validateUnderstandingDocument(a).valid, true);

  // Deterministic across runs (ignoring generatedAt)
  assert.deepEqual({ ...a, generatedAt: 'x' }, { ...b, generatedAt: 'x' });
  assert.ok(a.shotBoundaries.length > 0);
  assert.ok(a.ocrText.length > 0);
  assert.ok(a.captions.length > 0);
  assert.ok(a.audioEvents.length > 0);
  assert.ok(a.topics.length === 2);
  assert.ok(a.highlights.length > 0);

  // Project, EDL, and sync strictly untouched
  assert.equal(JSON.stringify(project), projSnap);
});

test('partial custom provider keeps optional capabilities separate and merges real FFmpeg detections on opt-in', async () => {
  const provider = {
    id: 'test-topics-only',
    kind: 'local-llm',
    label: 'Topics Only Test Provider',
    capabilities: { topics: true, highlights: true },
    async understand({ project }) {
      const doc = createEmptyUnifiedDocument({ projectId: project.id, provider: this });
      doc.topics = [
        {
          id: 't1', title: 'Setup', summary: 'Initial setup.',
          sourceStartSeconds: 0, sourceEndSeconds: 10, timelineStartSeconds: 0, timelineEndSeconds: 10,
          basis: 'local-llm'
        }
      ];
      return doc;
    }
  };
  registerContentProvider(provider);
  assert.ok(getContentProvider('test-topics-only'));
  assert.ok(listContentProviders().some(p => p.id === 'test-topics-only' && p.capabilities.ocrText === false));

  const realIntelligence = {
    model: { engine: 'ffmpeg-whisper.cpp' },
    transcription: {
      segments: [{ id: 'tr-1', sourceId: 'm1', streamId: 'a1', text: 'Hello world', sourceStartSeconds: 0, sourceEndSeconds: 2, durationSeconds: 2, timelineStartSeconds: 5, timelineEndSeconds: 7 }]
    },
    silence: {
      pauses: [{ id: 'p-1', sourceId: 'm1', streamId: 'a1', sourceStartSeconds: 2, sourceEndSeconds: 3, durationSeconds: 1, timelineStartSeconds: 7, timelineEndSeconds: 8 }],
      speechIntervals: []
    },
    visualAnalysis: {
      events: [
        { id: 'v-1', sourceId: 'm1', streamId: 'v1', type: 'scene_change', sourceStartSeconds: 4, timelineStartSeconds: 4, score: 22.1, detectionMethod: 'ffmpeg-scdet' },
        { id: 'v-2', sourceId: 'm1', streamId: 'v1', type: 'freeze', sourceStartSeconds: 0, sourceEndSeconds: 3, durationSeconds: 3, timelineStartSeconds: 0, timelineEndSeconds: 3, detectionMethod: 'ffmpeg-freezedetect' },
        { id: 'v-3', sourceId: 'm1', streamId: 'v1', type: 'black_frame', sourceStartSeconds: 8, sourceEndSeconds: 9, durationSeconds: 1, timelineStartSeconds: 8, timelineEndSeconds: 9, detectionMethod: 'ffmpeg-blackdetect' }
      ]
    }
  };

  // Without mergeExistingFfmpeg: FFmpeg sections remain empty
  const unmerged = await understandProjectContent({
    project: { id: 'p2' },
    intelligence: realIntelligence,
    providerId: 'test-topics-only'
  });
  assert.equal(unmerged.captions.length, 0);
  assert.equal(unmerged.shotBoundaries.length, 0);
  assert.equal(unmerged.topics.length, 1);

  // With mergeExistingFfmpeg: real FFmpeg detections populate unsupported sections without running FFmpeg
  const merged = await understandProjectContent({
    project: { id: 'p2' },
    intelligence: realIntelligence,
    providerId: 'test-topics-only',
    options: { mergeExistingFfmpeg: true }
  });
  assert.equal(merged.provenance.realFfmpegMerged, true);
  assert.equal(merged.shotBoundaries.length, 1);
  assert.equal(merged.freezes.length, 1);
  assert.equal(merged.blacks.length, 1);
  assert.equal(merged.captions[0].text, 'Hello world');
  assert.equal(merged.audioEvents[0].eventType, 'pause');
  assert.equal(merged.topics[0].title, 'Setup');
  assert.equal(merged.ocrText.length, 0); // unsupported by both -> stays []

  // Direct mapper helper test
  const direct = mapExistingIntelligenceToUnified(realIntelligence);
  assert.equal(direct.shotBoundaries[0].score, 22.1);

  // Failed or stale transcriptions must NOT be mapped as active captions
  const failedMapped = mapExistingIntelligenceToUnified({
    ...realIntelligence,
    status: 'failed',
    transcription: { status: 'failed', segments: realIntelligence.transcription.segments }
  });
  assert.equal(failedMapped.captions.length, 0);

  const staleMapped = mapExistingIntelligenceToUnified({
    ...realIntelligence,
    stale: true,
    transcription: { status: 'ok', segments: realIntelligence.transcription.segments }
  });
  assert.equal(staleMapped.captions.length, 0);
});

test('understandProjectContent rejects unknown providers and invalid provider output', async () => {
  await assert.rejects(
    () => understandProjectContent({ project: { id: 'p' }, providerId: 'does-not-exist' }),
    err => err.code === 'UNKNOWN_PROVIDER'
  );

  const badProvider = {
    id: 'bad',
    kind: 'mock',
    label: 'Broken',
    capabilities: {},
    async understand() {
      return { schemaVersion: '0.0.1' };
    }
  };
  await assert.rejects(
    () => understandProjectContent({ project: { id: 'p' }, provider: badProvider }),
    err => err.code === 'INVALID_UNDERSTANDING_OUTPUT'
  );
});
