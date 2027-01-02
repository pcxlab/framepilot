import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteJson } from './process-utils.mjs';
import { createEmptyUnifiedDocument, mapExistingIntelligenceToUnified, validateUnderstandingDocument } from './content-intel.mjs';
import { buildProposedEdl, evaluateSemanticTrimProtection } from './proposed-edl.mjs';
import {
  computeSemanticInputFingerprint,
  loadProjectSemanticAnalysis,
  validateSemanticEnvelope
} from './semantic-events.mjs';
import { classifySyncVerification } from './sync.mjs';
import {
  assessWhisperLanguageCompatibility,
  isSilenceDetectionEnabled,
  isWhisperTranscriptionEnabled
} from './audio-intel.mjs';
import { isVisualAnalysisEnabled } from './visual-intel.mjs';
import {
  EDITING_QUALITY_DIMENSIONS,
  EDITING_QUALITY_MODEL_VERSION,
  assessDeliberatePause,
  buildNoRecommendationReasons,
  computePriorityRanking,
  computeSafeTrimWindow,
  describeActionSupport,
  detectCompositionOverlapRisks,
  detectContextDependencies,
  detectNoisySceneBursts,
  detectRecommendationConflicts,
  detectRepetitionAndRecaps,
  resolveEventTimeMapping
} from './editing-quality.mjs';

export const RECOMMENDATION_ENGINE_SCHEMA_VERSION = '1.1.0';
export const ENGINE_CATEGORIES = ['pacing', 'audio', 'visual', 'presentation', 'timeline_sync'];
export const ENGINE_SEVERITIES = ['info', 'low', 'medium', 'high'];
export const ENGINE_FINDING_KINDS = ['verified', 'inferred', 'requires_review'];
export const ENGINE_CONFIDENCE_LEVELS = ['low', 'medium', 'high', 'uncalibrated'];
export const ENGINE_REVIEW_STATUSES = ['pending', 'reviewed', 'dismissed'];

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
/**
 * Resolves and validates semantic evidence for recommendation consumption.
 * Strictly read-only — never writes or mutates `semantic.json`.
 * Only a validated, complete, current, non-mock analysis matching the current
 * project fingerprint is marked `trusted: true`.
 */
export async function resolveTrustedSemanticState({
  semanticAnalysis = null,
  workspaceDir = null,
  project = null,
  intelligence = null
} = {}) {
  let loaded = semanticAnalysis;
  if (!loaded && workspaceDir && project?.id) {
    const currentFingerprint = computeSemanticInputFingerprint({ project, intelligence });
    loaded = await loadProjectSemanticAnalysis(workspaceDir, project.id, { currentFingerprint });
  }
  if (!loaded || loaded.state === 'missing') {
    return {
      trusted: false,
      state: 'missing',
      currentStatus: null,
      lastValidStatus: null,
      isMock: false,
      stale: false,
      staleReason: null,
      providerId: null,
      providerKind: null,
      analysisRunId: null,
      inputFingerprint: null,
      events: [],
      raw: loaded ?? { state: 'missing', current: null, lastValid: null, stale: false, staleReason: null, errors: [] }
    };
  }

  const current = loaded.current ?? null;
  const isMock = Boolean(current?.provider?.kind === 'mock' || current?.provider?.isMock === true);
  const envelopeCheck = current ? validateSemanticEnvelope(current) : { valid: false };
  const trusted =
    loaded.state === 'current' &&
    loaded.stale !== true &&
    Boolean(current) &&
    current.status === 'complete' &&
    envelopeCheck.valid &&
    !isMock;

  return {
    trusted,
    state: loaded.state,
    currentStatus: loaded.currentStatus ?? current?.status ?? null,
    lastValidStatus: loaded.lastValidStatus ?? loaded.lastValid?.status ?? null,
    isMock,
    stale: Boolean(loaded.stale),
    staleReason: loaded.staleReason ?? (isMock ? 'Mock-only semantic fixture is not treated as real semantic inference.' : null),
    providerId: current?.provider?.id ?? null,
    providerKind: current?.provider?.kind ?? null,
    analysisRunId: current?.analysisRunId ?? null,
    inputFingerprint: current?.inputFingerprint?.fingerprint ?? null,
    events: trusted ? current.semanticEvents ?? [] : [],
    raw: loaded
  };
}

function buildSemanticProvenance(ev, envelope) {
  const isMapped = ev.timeMappingStatus === 'mapped';
  return {
    eventId: ev.id,
    eventType: ev.eventType,
    classification: ev.classification,
    sourceId: ev.sourceId ?? null,
    streamId: ev.streamId ?? null,
    sourceStartSeconds: ev.sourceStartSeconds,
    sourceEndSeconds: ev.sourceEndSeconds,
    timelineStartSeconds: isMapped ? ev.timelineStartSeconds : null,
    timelineEndSeconds: isMapped ? ev.timelineEndSeconds : null,
    timeMappingStatus: ev.timeMappingStatus,
    transcriptRefs: ev.transcriptRefs ?? [],
    relatedEvents: ev.relatedEvents ?? [],
    hypotheses: ev.hypotheses ?? [],
    uncertaintyReasons: ev.uncertaintyReasons ?? [],
    providerId: ev.provenance?.providerId ?? envelope?.provider?.id ?? null,
    providerKind: ev.provenance?.providerKind ?? envelope?.provider?.kind ?? null,
    isMock: Boolean(envelope?.provider?.isMock || ev.provenance?.providerKind === 'mock'),
    analysisRunId: ev.provenance?.analysisRunId ?? envelope?.analysisRunId ?? null,
    inputFingerprint: ev.provenance?.inputFingerprint ?? envelope?.inputFingerprint?.fingerprint ?? null
  };
}

export function createDeterministicRecommendationProvider(options = {}) {
  const longSilenceThreshold = options.longSilenceSeconds ?? 2.0;
  const excessPauseThreshold = options.excessPauseSeconds ?? 0.8;
  const freezeThreshold = options.freezeSeconds ?? 2.5;
  const longFreezeThreshold = options.longFreezeSeconds ?? 6.0;
  const presenterGapThreshold = options.presenterGapSeconds ?? 5.0;
  const leadPadSeconds = options.leadingPadSeconds ?? 0.2;
  const trailPadSeconds = options.trailingPadSeconds ?? 0.2;
  const repetitionMinJaccard = options.repetitionMinJaccard ?? 0.6;

  return {
    id: 'deterministic',
    kind: 'deterministic',
    label: 'Deterministic Evidence-Backed Recommendation Engine (no external AI)',
    async generate({ project, understanding, intelligence, semanticState = null }) {
      const projectId = project?.id ?? understanding?.projectId ?? 'unknown';
      const now = new Date().toISOString();
      const recs = [];
      const streamLookup = buildStreamLookup(project);
      const speechEvents = (understanding.audioEvents ?? []).filter(e => e.eventType === 'speech');
      const captions = understanding.captions ?? [];
      const shots = understanding.shotBoundaries ?? [];
      const noisyBurstIds = detectNoisySceneBursts(shots, { project });
      const languageCompatibility =
        intelligence?.transcription?.languageCompatibility ??
        (intelligence?.model?.file
          ? assessWhisperLanguageCompatibility({
              modelFile: intelligence.model.file,
              language: intelligence.model.language ?? 'en'
            })
          : null);
      const semanticCaptions =
        languageCompatibility?.status === 'mismatch' ? [] : captions;
      const transcriptLanguageUncertain =
        languageCompatibility?.status === 'english_only_unverified' ||
        languageCompatibility?.status === 'mismatch';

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
        sourceReferences = [],
        timeMapping = null,
        safeTrimWindow = null,
        contextDependencies = [],
        deliberatePause = null,
        semanticProvenance = null,
        noisyVisualBurst = false,
        expectedEffect = null,
        risks = [],
        reviewGuidance = null
      }) => {
        const sTime = roundSecOrNull(startTime);
        const eTime = roundSecOrNull(endTime);
        const refIds = evidence.map(e => e.refId);
        const support = describeActionSupport(actionType);
        const combinedRisks = [...risks];
        const compRisks = detectCompositionOverlapRisks({
          actionType,
          startTime: sTime,
          endTime: eTime,
          edl: project?.edl ?? null
        });
        combinedRisks.push(...compRisks);

        if (timeMapping?.status === 'outside_edl_trim') {
          combinedRisks.push('Source event lies outside the active EDL trim range; no direct timeline edit applies.');
        } else if (timeMapping?.status === 'source_only_unmapped') {
          combinedRisks.push('Unmapped source timestamp: verify sync offset before acting on this item.');
        }
        if (contextDependencies.length > 0) {
          combinedRisks.push(`Nearby context dependency: ${contextDependencies.map(c => c.label).slice(0, 2).join('; ')}.`);
        }
        if (deliberatePause?.likelyDeliberate) {
          combinedRisks.push(...deliberatePause.reasons);
        }
        if (safeTrimWindow && safeTrimWindow.safe === false && (actionType === 'trim_pause' || actionType === 'trim_freeze')) {
          combinedRisks.push(safeTrimWindow.reason);
        }

        // Low/uncalibrated confidence or continuity uncertainty must always remain requires_review
        let effectiveFindingKind = findingKind;
        if (
          confidence?.level === 'low' ||
          confidence?.level === 'uncalibrated' ||
          contextDependencies.length > 0 ||
          deliberatePause?.likelyDeliberate ||
          noisyVisualBurst ||
          timeMapping?.status === 'source_only_unmapped' ||
          timeMapping?.status === 'outside_edl_trim' ||
          ((actionType === 'trim_pause' || actionType === 'trim_freeze') && safeTrimWindow?.safe === false)
        ) {
          if (effectiveFindingKind === 'verified' && (timeMapping?.status === 'source_only_unmapped' || timeMapping?.status === 'outside_edl_trim' || (actionType === 'trim_pause' && safeTrimWindow?.safe === false) || contextDependencies.length > 0 || deliberatePause?.likelyDeliberate)) {
            effectiveFindingKind = 'requires_review';
          } else if (effectiveFindingKind === 'inferred') {
            effectiveFindingKind = 'requires_review';
          }
        }

        recs.push({
          id: deterministicRecId({ projectId, category, type, startTime: sTime, endTime: eTime, refIds }),
          projectId,
          category,
          type,
          actionType,
          actionSupported: support.actionSupported,
          executionMode: support.executionMode,
          title,
          description,
          severity,
          confidence,
          findingKind: effectiveFindingKind,
          startTime: sTime,
          endTime: eTime,
          rationale,
          expectedEffect: expectedEffect ?? defaultExpectedEffect(actionType, support.directEdlPatch),
          risks: dedupeStrings(combinedRisks),
          contextDependencies,
          ...(deliberatePause ? { deliberatePause } : {}),
          ...(safeTrimWindow ? { safeTrimWindow } : {}),
          ...(semanticProvenance ? { semanticProvenance } : {}),
          ...(timeMapping ? { timeMapping } : {}),
          ...(noisyVisualBurst ? { noisyVisualBurst: true } : {}),
          conflictsWith: [],
          reviewGuidance:
            reviewGuidance ??
            defaultReviewGuidance({
              actionType,
              findingKind: effectiveFindingKind,
              safeTrimWindow,
              contextDependencies,
              deliberatePause,
              support
            }),
          evidence,
          sourceReferences,
          status: 'pending',
          autoApply: false,
          createdAt: now
        });
      };

      // A. Silence and pacing (with EDL time mapping, speech-boundary padding, deliberate-pause & context checks)
      const pauses = (understanding.audioEvents ?? []).filter(e => e.eventType === 'pause');
      for (const p of pauses) {
        const dur = Number(p.durationSeconds ?? 0);
        if (dur < excessPauseThreshold) continue;

        const timeMapping = resolveEventTimeMapping(p, { project, kind: 'interval' });
        const tlStart = timeMapping.timelineStartSeconds;
        const tlEnd = timeMapping.timelineEndSeconds;
        const mappedDur = tlStart != null && tlEnd != null && tlEnd > tlStart ? roundSec(tlEnd - tlStart) : dur;
        const isLong = mappedDur >= longSilenceThreshold;

        const safeTrimWindow = computeSafeTrimWindow({
          startTime: tlStart,
          endTime: tlEnd,
          speechIntervals: speechEvents,
          captions,
          project,
          leadingPadSeconds: leadPadSeconds,
          trailingPadSeconds: trailPadSeconds
        });
        const contextDependencies = detectContextDependencies({
          startTime: tlStart,
          endTime: tlEnd,
          captions: semanticCaptions,
          shotBoundaries: shots,
          noisyBurstIds,
          project
        });
        const deliberatePause = assessDeliberatePause({
          startTime: tlStart,
          endTime: tlEnd,
          captions: semanticCaptions,
          shotBoundaries: shots,
          noisyBurstIds,
          project
        });
        const extraLangRisks =
          transcriptLanguageUncertain && (deliberatePause.likelyDeliberate || contextDependencies.length > 0)
            ? ['Transcript cue comes from an English-only Whisper model without automatic language detection; verify spoken language manually.']
            : [];

        const baseTitle = isLong ? `Tighten ${roundSec(mappedDur)}s silence` : `Review ${roundSec(mappedDur)}s pause`;
        const title = deliberatePause.likelyDeliberate ? `${baseTitle} (possible deliberate pause)` : baseTitle;
        const severity =
          deliberatePause.likelyDeliberate || !safeTrimWindow.safe
            ? isLong
              ? 'low'
              : 'info'
            : isLong
              ? mappedDur >= 4.0
                ? 'high'
                : 'medium'
              : 'low';

        makeRec({
          category: 'pacing',
          type: isLong ? 'long_silence' : 'excessive_pause',
          actionType: 'trim_pause',
          title,
          description: deliberatePause.likelyDeliberate
            ? `Detected ${roundSec(mappedDur)}s silence, but nearby cues suggest it may be intentional.`
            : `Detected silence lasting ${roundSec(mappedDur)}s in the analyzed audio stream.`,
          severity,
          confidence: isLong
            ? { level: 'high', score: 0.85, basis: 'deterministic-silencedetect-duration' }
            : { level: 'medium', score: 0.65, basis: 'deterministic-silencedetect-threshold' },
          findingKind: isLong ? 'verified' : 'inferred',
          startTime: tlStart,
          endTime: tlEnd,
          rationale: deliberatePause.likelyDeliberate
            ? 'Pause follows a question, recap/reflection prompt, incomplete clause, or meaningful scene transition; retain if it aids comprehension.'
            : isLong
              ? 'Long silent intervals can stall tutorial pacing; trim only the safe interior window after verification.'
              : 'Multiple moderate pauses may reduce flow depending on speaking style.',
          evidence: [makeAudioEvidence('audioEvent', p, `silence/pause ${roundSec(dur)}s (${p.method})`, timeMapping)],
          sourceReferences: lookupRef(streamLookup, p.sourceId, p.streamId),
          timeMapping,
          safeTrimWindow,
          contextDependencies,
          deliberatePause,
          risks: extraLangRisks,
          expectedEffect: safeTrimWindow.safe
            ? `Would tighten up to ${safeTrimWindow.removableSeconds}s while keeping speech-boundary padding.`
            : 'Review only — no safe automatic cut range without risking speech clipping or continuity.'
        });
      }

      // Check overall pause-density pacing concern only when enough audio evidence exists
      if (pauses.length >= 4 && speechEvents.length > 0) {
        const totalPause = pauses.reduce((acc, p) => acc + Number(p.durationSeconds ?? 0), 0);
        const totalSpeech = speechEvents.reduce((acc, s) => acc + Number(s.durationSeconds ?? 0), 0);
        const total = totalPause + totalSpeech;
        if (total >= 15 && totalPause / total >= 0.35) {
          const firstMap = resolveEventTimeMapping(pauses[0], { project, kind: 'interval' });
          const lastMap = resolveEventTimeMapping(pauses[pauses.length - 1], { project, kind: 'interval' });
          makeRec({
            category: 'pacing',
            type: 'poor_pacing_density',
            actionType: 'trim_pause',
            title: `High pause density (${Math.round((totalPause / total) * 100)}% silence)`,
            description: `Cumulative silence accounts for ${roundSec(totalPause)}s across ${pauses.length} detected pauses.`,
            severity: 'medium',
            confidence: { level: 'medium', score: 0.6, basis: 'speech-to-silence-ratio' },
            findingKind: 'inferred',
            startTime: firstMap.timelineStartSeconds,
            endTime: lastMap.timelineEndSeconds,
            rationale: 'High silence ratio can indicate dead air or hesitant takes worth reviewing for pacing edits.',
            evidence: pauses.slice(0, 5).map(p => makeAudioEvidence('audioEvent', p, `pause ${roundSec(p.durationSeconds)}s`)),
            sourceReferences: lookupRef(streamLookup, pauses[0].sourceId, pauses[0].streamId),
            timeMapping: firstMap,
            risks: ['Macro pacing summary spans multiple pauses; review individual pause recommendations before trimming.']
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
              sourceReferences: [],
              expectedEffect: 'Flags silent gap for manual audio restoration or confirmation.'
            });
          }
        }
      }

      // C. Visual (with EDL mapping, speech/context protection on freezes, and noisy-burst detection on scdet)
      for (const fr of understanding.freezes ?? []) {
        const dur = Number(fr.durationSeconds ?? 0);
        if (dur < freezeThreshold) continue;
        const timeMapping = resolveEventTimeMapping(fr, { project, kind: 'interval' });
        const tlStart = timeMapping.timelineStartSeconds;
        const tlEnd = timeMapping.timelineEndSeconds;
        const safeTrimWindow = computeSafeTrimWindow({
          startTime: tlStart,
          endTime: tlEnd,
          speechIntervals: speechEvents,
          captions,
          project,
          leadingPadSeconds: leadPadSeconds,
          trailingPadSeconds: trailPadSeconds
        });
        const contextDependencies = detectContextDependencies({
          startTime: tlStart,
          endTime: tlEnd,
          captions: semanticCaptions,
          shotBoundaries: shots,
          noisyBurstIds,
          project
        });
        makeRec({
          category: 'visual',
          type: 'freeze_frame',
          actionType: 'trim_freeze',
          title: `Review static visual section (${roundSec(dur)}s)`,
          description: safeTrimWindow.speechOverlap
            ? `Frame remained static for ${roundSec(dur)}s while narration/speech appears active.`
            : `Frame remained virtually static for ${roundSec(dur)}s.`,
          severity: safeTrimWindow.speechOverlap ? 'info' : dur >= longFreezeThreshold ? 'medium' : 'low',
          confidence: { level: 'high', score: 0.8, basis: 'deterministic-freezedetect-duration' },
          findingKind: 'requires_review',
          startTime: tlStart,
          endTime: tlEnd,
          rationale: safeTrimWindow.speechOverlap
            ? 'Static frame overlaps spoken explanation (likely a slide, code view, or diagram). Do not trim without checking audio.'
            : 'Static sections may be intentional slides/reading time or idle waits; review in context.',
          evidence: [{
            kind: 'freeze',
            refId: fr.id,
            sourceId: fr.sourceId,
            streamId: fr.streamId,
            sourceStartSeconds: fr.sourceStartSeconds,
            sourceEndSeconds: fr.sourceEndSeconds,
            timelineStartSeconds: tlStart,
            timelineEndSeconds: tlEnd,
            detail: `freeze ${roundSec(dur)}s (${fr.method})`
          }],
          sourceReferences: lookupRef(streamLookup, fr.sourceId, fr.streamId),
          timeMapping,
          safeTrimWindow,
          contextDependencies,
          risks: safeTrimWindow.speechOverlap
            ? ['Cutting this static visual section would interrupt active narration.']
            : []
        });
      }

      for (const blk of understanding.blacks ?? []) {
        const dur = Number(blk.durationSeconds ?? 0);
        const timeMapping = resolveEventTimeMapping(blk, { project, kind: 'interval' });
        makeRec({
          category: 'visual',
          type: 'black_frame',
          actionType: 'review_black',
          title: `Inspect black section (${roundSec(dur)}s)`,
          description: `Black frames detected for ${roundSec(dur)}s.`,
          severity: dur >= 1.0 ? 'high' : 'medium',
          confidence: { level: 'high', score: 0.9, basis: 'deterministic-blackdetect' },
          findingKind: 'verified',
          startTime: timeMapping.timelineStartSeconds,
          endTime: timeMapping.timelineEndSeconds,
          rationale: 'Unintended black frames look like render errors or missing source coverage.',
          evidence: [{
            kind: 'black',
            refId: blk.id,
            sourceId: blk.sourceId,
            streamId: blk.streamId,
            sourceStartSeconds: blk.sourceStartSeconds,
            sourceEndSeconds: blk.sourceEndSeconds,
            timelineStartSeconds: timeMapping.timelineStartSeconds,
            timelineEndSeconds: timeMapping.timelineEndSeconds,
            detail: `black ${roundSec(dur)}s (${blk.method})`
          }],
          sourceReferences: lookupRef(streamLookup, blk.sourceId, blk.streamId),
          timeMapping,
          expectedEffect: 'Flags black frames for manual inspection before final render approval.'
        });
      }

      for (const sb of shots) {
        if (typeof sb.score === 'number' && sb.score >= 18) {
          const isNoisy = noisyBurstIds.has(sb.id);
          const timeMapping = resolveEventTimeMapping(sb, { project, kind: 'point' });
          makeRec({
            category: 'visual',
            type: 'scene_transition',
            actionType: 'review_transition',
            title: isNoisy
              ? `Rapid visual change burst (score ${roundSec(sb.score)})`
              : `Major visual change (score ${roundSec(sb.score)})`,
            description: isNoisy
              ? `Scene change at ${roundSec(timeMapping.timelineStartSeconds ?? sb.sourceTimeSeconds)}s occurred inside a rapid burst of visual updates.`
              : `Strong scene change detected at ${roundSec(timeMapping.timelineStartSeconds ?? sb.sourceTimeSeconds)}s.`,
            severity: 'info',
            confidence: isNoisy
              ? { level: 'low', score: Math.min(0.45, roundSec(sb.score / 80)), basis: 'ffmpeg-scdet-noisy-burst' }
              : { level: 'medium', score: Math.min(0.95, roundSec(sb.score / 50)), basis: 'ffmpeg-scdet-score' },
            findingKind: isNoisy ? 'requires_review' : 'inferred',
            startTime: timeMapping.timelineStartSeconds,
            endTime: timeMapping.timelineEndSeconds,
            rationale: isNoisy
              ? 'Clustered transitions often reflect scrolling, animation, or UI flicker rather than a real topic boundary.'
              : 'Significant screen/camera transitions often mark natural edit boundaries or chapter starts.',
            evidence: [{
              kind: 'shotBoundary',
              refId: sb.id,
              sourceId: sb.sourceId,
              streamId: sb.streamId,
              sourceStartSeconds: sb.sourceTimeSeconds,
              sourceEndSeconds: sb.sourceTimeSeconds,
              timelineStartSeconds: timeMapping.timelineStartSeconds,
              timelineEndSeconds: timeMapping.timelineEndSeconds,
              detail: `scdet score ${roundSec(sb.score)} (${sb.method})${isNoisy ? ' [rapid burst]' : ''}`
            }],
            sourceReferences: lookupRef(streamLookup, sb.sourceId, sb.streamId),
            timeMapping,
            noisyVisualBurst: isNoisy,
            risks: isNoisy ? ['Likely non-editorial visual churn (scroll/animation); confirm before placing a cut or chapter.'] : []
          });
        }
      }

      // D. Presentation (presenter gaps, chapters, highlights, and lexical repetition vs recap)
      if (project?.edl?.segments) {
        for (const seg of project.edl.segments) {
          const segDur = Number(seg.durationSeconds ?? (seg.timelineOut - seg.timelineIn));
          if (seg.video && seg.layout === 'screen-full' && !seg.presenter?.visible && segDur >= presenterGapThreshold) {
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

      // Lexical repetition vs deliberate recap (Unicode-safe, canonical timeline mapping, review-only)
      const repFindings = detectRepetitionAndRecaps(captions, {
        minJaccard: repetitionMinJaccard,
        project,
        language: intelligence?.model?.language ?? null
      });
      for (const rf of repFindings) {
        const curMap = resolveEventTimeMapping(rf.current, { project, kind: 'interval' });
        const contextDependencies = detectContextDependencies({
          startTime: curMap.timelineStartSeconds ?? rf.timelineStartSeconds,
          endTime: curMap.timelineEndSeconds ?? rf.timelineEndSeconds,
          captions: semanticCaptions,
          shotBoundaries: shots,
          noisyBurstIds,
          project
        });
        const isRecap = rf.kind === 'deliberate_recap';
        makeRec({
          category: 'presentation',
          type: isRecap ? 'deliberate_recap_note' : 'repetition_candidate',
          actionType: 'review_repetition',
          title: isRecap
            ? `Possible deliberate recap (${Math.round(rf.jaccard * 100)}% overlap)`
            : `Possible repeated explanation (${Math.round(rf.jaccard * 100)}% overlap)`,
          description: isRecap
            ? `Repeats ${rf.sharedTokens} terms from ${roundSec(rf.priorStartSeconds)}s with a recap cue ("${rf.current.text.slice(0, 60)}").`
            : `High lexical overlap (${rf.sharedTokens} shared terms) with earlier segment at ${roundSec(rf.priorStartSeconds)}s.`,
          severity: isRecap ? 'info' : 'low',
          confidence: { level: 'low', score: null, basis: 'lexical-token-overlap' },
          findingKind: 'requires_review',
          startTime: curMap.timelineStartSeconds ?? rf.timelineStartSeconds,
          endTime: curMap.timelineEndSeconds ?? rf.timelineEndSeconds,
          rationale: isRecap
            ? 'Recap cues often reinforce key takeaways intentionally; keep unless redundant.'
            : 'Lexical similarity cannot confirm whether this is a mistaken retake or an intentional clarification. Human review required.',
          evidence: [
            {
              kind: 'transcript_similarity',
              refId: rf.current.id ?? `rep-${roundSec(rf.timelineStartSeconds)}`,
              sourceId: rf.current.sourceId ?? null,
              streamId: rf.current.streamId ?? null,
              sourceStartSeconds: rf.current.sourceStartSeconds ?? null,
              sourceEndSeconds: rf.current.sourceEndSeconds ?? null,
              timelineStartSeconds: curMap.timelineStartSeconds ?? rf.timelineStartSeconds,
              timelineEndSeconds: curMap.timelineEndSeconds ?? rf.timelineEndSeconds,
              detail: `jaccard=${rf.jaccard}, shared=${rf.sharedTokens}, prior=${rf.prior.id ?? roundSec(rf.priorStartSeconds)}`
            }
          ],
          sourceReferences: lookupRef(streamLookup, rf.current.sourceId, rf.current.streamId),
          timeMapping: curMap,
          contextDependencies,
          risks: isRecap
            ? ['Removing a deliberate recap may weaken viewer comprehension of key takeaways.']
            : ['Lexical overlap only; verify manually before cutting to avoid removing added nuance or corrections.'],
          reviewGuidance: isRecap
            ? 'Confirm whether keeping this summary helps narrative closure.'
            : 'Compare both spoken segments side-by-side to distinguish a retake from an intentional clarification.'
        });
      }

      // E. Trusted semantic evidence (review-only mapping; never mutates EDL or bypasses trim gates)
      if (semanticState?.trusted && Array.isArray(semanticState.events) && semanticState.events.length > 0) {
        const semEnv = semanticState.raw?.current ?? null;
        for (const ev of semanticState.events) {
          const isMapped = ev.timeMappingStatus === 'mapped';
          const tlStart = isMapped ? ev.timelineStartSeconds : null;
          const tlEnd = isMapped ? ev.timelineEndSeconds : null;
          const semProv = buildSemanticProvenance(ev, semEnv);
          const firstRef = ev.transcriptRefs?.[0] ?? null;
          const excerptNote = firstRef?.excerpt ? ` Excerpt: "${firstRef.excerpt.slice(0, 120)}"` : '';
          const evidenceItem = {
            kind: 'semantic_event',
            refId: ev.id,
            sourceId: ev.sourceId ?? null,
            streamId: ev.streamId ?? null,
            sourceStartSeconds: ev.sourceStartSeconds,
            sourceEndSeconds: ev.sourceEndSeconds,
            timelineStartSeconds: tlStart,
            timelineEndSeconds: tlEnd,
            detail: `${ev.eventType} (${semProv.providerId}/${semProv.providerKind})${excerptNote}`
          };
          const commonFields = {
            startTime: tlStart,
            endTime: tlEnd,
            findingKind: 'requires_review',
            evidence: [evidenceItem],
            sourceReferences: ev.sourceId ? lookupRef(streamLookup, ev.sourceId, ev.streamId) : [],
            confidence: ev.confidence ?? { level: 'uncalibrated', score: null, basis: 'semantic-evidence' },
            semanticProvenance: semProv
          };

          if (ev.eventType === 'topic_boundary') {
            makeRec({
              ...commonFields,
              category: 'presentation',
              type: 'chapter_opportunity',
              actionType: 'add_chapter',
              title: `Topic boundary: ${ev.explanation.slice(0, 64)}`,
              description: `${ev.explanation}${excerptNote}`,
              severity: 'info',
              rationale: 'Review-only chapter marker suggestion derived from validated semantic evidence.',
              reviewGuidance: 'Confirm topic transition before adding manual chapter markers.'
            });
          } else if (ev.eventType === 'repeated_explanation' || ev.eventType === 'redundant_candidate') {
            makeRec({
              ...commonFields,
              category: 'presentation',
              type: ev.eventType,
              actionType: 'review_repetition',
              title: ev.eventType === 'repeated_explanation' ? 'Possible repeated explanation' : 'Candidate redundant explanation',
              description: `${ev.explanation}${excerptNote}`,
              severity: 'low',
              rationale: 'Similar wording alone never proves redundancy; competing hypotheses (including intentional reinforcement/recap) must be reviewed.',
              risks: ['Removing intentional reinforcement or clarification may harm comprehension.', ...(ev.uncertaintyReasons ?? [])],
              reviewGuidance: 'Compare competing hypotheses and related segments before deciding to trim.'
            });
          } else if (ev.eventType === 'false_start' || ev.eventType === 'restart_retake') {
            const linked = (ev.relatedEvents ?? []).map(r => `${r.relation}:${r.eventId}`).join(', ');
            makeRec({
              ...commonFields,
              category: 'presentation',
              type: ev.eventType,
              actionType: 'review_content',
              title: ev.eventType === 'false_start' ? 'Possible false start (review retake)' : 'Clean retake (preserve by default)',
              description: `${ev.explanation}${linked ? ` [Linked: ${linked}]` : ''}${excerptNote}`,
              severity: ev.eventType === 'false_start' ? 'low' : 'info',
              rationale: 'Clean retakes are preserved by default; false starts stay review-only until explicitly approved.',
              risks: ev.eventType === 'restart_retake' ? ['Do not remove clean retake take.'] : (ev.uncertaintyReasons ?? []),
              reviewGuidance: 'Verify the linked take pair before making any manual cut.'
            });
          } else if (ev.eventType === 'mistake_correction') {
            const linked = (ev.relatedEvents ?? []).map(r => `${r.relation}:${r.eventId}`).join(', ');
            makeRec({
              ...commonFields,
              category: 'presentation',
              type: 'mistake_correction',
              actionType: 'review_content',
              title: 'Mistake & correction detected (protect correction)',
              description: `${ev.explanation}${linked ? ` [Linked: ${linked}]` : ''}${excerptNote}`,
              severity: 'medium',
              rationale: 'The corrected explanation must be preserved by default; any superseded mistake requires explicit human review.',
              risks: ['Overlapping trims are blocked to protect the correction.', ...(ev.uncertaintyReasons ?? [])],
              reviewGuidance: linked
                ? 'Inspect linked mistake vs correction excerpts carefully before manual trimming.'
                : 'Relationship between mistake and correction is incomplete; review manually.'
            });
          } else if (ev.eventType === 'meaningful_pause' || ev.eventType === 'preserve_marker') {
            makeRec({
              ...commonFields,
              category: ev.eventType === 'meaningful_pause' ? 'pacing' : 'presentation',
              type: ev.eventType,
              actionType: 'review_content',
              findingKind: 'verified',
              title: ev.eventType === 'meaningful_pause' ? 'Protected meaningful pause' : 'Protected content marker',
              description: `${ev.explanation}${excerptNote}`,
              severity: 'info',
              rationale: 'Marked as preservation evidence; blocks overlapping automatic pause/freeze trims.',
              reviewGuidance: 'Keep intact unless you intentionally override preservation during manual editing.'
            });
          } else if (ev.eventType === 'unnecessary_pause_candidate') {
            makeRec({
              ...commonFields,
              category: 'pacing',
              type: 'unnecessary_pause_candidate',
              actionType: 'review_content',
              title: 'Semantic pause candidate (safety gates still required)',
              description: `${ev.explanation}${excerptNote}`,
              severity: 'info',
              rationale: 'Semantic classification alone never authorizes a trim; audio, visual, localized-activity, deliberate-pause, and sync gates remain mandatory.',
              risks: ev.uncertaintyReasons ?? [],
              reviewGuidance: 'Use the verified pause/freeze recommendation path after checking all safety gates.'
            });
          } else if (ev.eventType === 'uncertain_interpretation') {
            makeRec({
              ...commonFields,
              category: 'presentation',
              type: 'uncertain_interpretation',
              actionType: 'review_content',
              title: 'Uncertain semantic interpretation (review only)',
              description: `${ev.explanation}${excerptNote}`,
              severity: 'info',
              rationale: 'Ambiguous or conflicting interpretation; blocks overlapping automatic trims.',
              risks: ev.uncertaintyReasons ?? [],
              reviewGuidance: 'Review alternative hypotheses manually before taking any action.'
            });
          }
        }
      }

      // Apply semantic protection annotation to any trim_pause / trim_freeze recs
      if (semanticState?.trusted && Array.isArray(semanticState.events) && semanticState.events.length > 0) {
        for (const r of recs) {
          if (r.actionType !== 'trim_pause' && r.actionType !== 'trim_freeze') continue;
          const sCheck = evaluateSemanticTrimProtection({
            start: r.startTime,
            end: r.endTime,
            semanticAnalysis: semanticState.raw
          });
          if (sCheck.blocked) {
            r.findingKind = 'requires_review';
            r.semanticProtection = {
              blocked: true,
              code: sCheck.code,
              reason: sCheck.reason,
              blockingEvents: sCheck.blockingEvents
            };
            r.risks = [...(r.risks ?? []), sCheck.reason];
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
              sourceReferences: lookupRef(streamLookup, sr.mediaId, streamId),
              expectedEffect: 'Prevents premature cuts or renders against unverified alignment offsets.'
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

      // Cross-recommendation reconciliation: detect overlaps, contradictions, and sync blockers
      const conflictMap = detectRecommendationConflicts(recs);
      for (const rec of recs) {
        const conflicts = conflictMap.get(rec.id) ?? [];
        rec.conflictsWith = conflicts;
        if (conflicts.some(c => c.kind === 'blocked_by_sync')) {
          rec.findingKind = 'requires_review';
          rec.risks = dedupeStrings([...rec.risks, 'Overlaps an unverified/ambiguous sync range; resolve sync uncertainty before trimming.']);
        }
        rec.ranking = computePriorityRanking(rec);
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
  if (!ENGINE_REVIEW_STATUSES.includes(rec.status)) errors.push(`Invalid status "${rec.status}".`);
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
  await atomicWriteJson(fp, doc);
  return doc;
}

/**
 * Updates review status (`pending` | `reviewed` | `dismissed`) and optional note for one
 * project-scoped recommendation without touching EDL, sync, approvals, or deliverables.
 */
export async function updateRecommendationStatus(
  workspaceDir,
  projectId,
  recId,
  { status, note = undefined } = {}
) {
  if (!projectId) {
    throw new RecommendationEngineError('Project ID is required.', 400, 'NO_PROJECT');
  }
  if (!recId || typeof recId !== 'string') {
    throw new RecommendationEngineError('Recommendation ID is required.', 400, 'INVALID_RECOMMENDATION_ID');
  }
  if (!ENGINE_REVIEW_STATUSES.includes(status)) {
    throw new RecommendationEngineError(
      `Invalid recommendation status "${status}". Must be one of: ${ENGINE_REVIEW_STATUSES.join(', ')}.`,
      400,
      'INVALID_RECOMMENDATION_STATUS'
    );
  }
  const existing = await loadProjectRecommendations(workspaceDir, projectId);
  if (!existing || !Array.isArray(existing.recommendations)) {
    throw new RecommendationEngineError('Recommendation not found.', 404, 'RECOMMENDATION_NOT_FOUND');
  }
  const idx = existing.recommendations.findIndex(r => r.id === recId && r.projectId === projectId);
  if (idx === -1) {
    throw new RecommendationEngineError('Recommendation not found.', 404, 'RECOMMENDATION_NOT_FOUND');
  }

  const now = new Date().toISOString();
  const prev = existing.recommendations[idx];
  const normalizedNote =
    note === undefined
      ? (prev.reviewNote ?? null)
      : typeof note === 'string' && note.trim()
        ? note.trim().slice(0, 500)
        : null;

  const updatedRec = {
    ...prev,
    status,
    updatedAt: now,
    reviewedAt: status === 'pending' ? null : now,
    reviewNote: normalizedNote
  };

  const nextRecs = existing.recommendations.map((r, i) => (i === idx ? updatedRec : r));
  const nextDoc = {
    ...existing,
    updatedAt: now,
    recommendations: nextRecs
  };
  await saveProjectRecommendations(workspaceDir, projectId, nextDoc);
  return { recommendation: updatedRec, document: nextDoc };
}

/**
 * Summarizes upstream analysis completeness, staleness, and component failures truthfully
 * so recommendations generated from partial/stale inputs clearly surface those limits.
 */
export function summarizeUpstreamAnalysisStatus(intelligence, providedUnderstanding = false) {
  if (providedUnderstanding) {
    return {
      source: 'understanding',
      stale: false,
      partial: false,
      audioStatus: null,
      silenceStatus: null,
      transcriptionStatus: null,
      visualStatus: null,
      warnings: []
    };
  }
  const warnings = [];
  const audioStatus = intelligence?.status ?? null;
  const silenceStatus = intelligence?.silence?.status ?? null;
  const transcriptionStatus = intelligence?.transcription?.status ?? null;
  const visualStatus = intelligence?.visualAnalysis?.status ?? null;
  const audioStale = Boolean(intelligence?.stale);
  const visualStale = Boolean(intelligence?.visualAnalysis?.stale);
  const stale = audioStale || visualStale;

  if (audioStale) {
    warnings.push(`Audio intelligence is stale: ${intelligence.staleReason || 'source metadata changed.'}`);
  }
  if (visualStale) {
    warnings.push(`Visual analysis is stale: ${intelligence.visualAnalysis.staleReason || 'video source metadata changed.'}`);
  }
  if (silenceStatus === 'failed') {
    warnings.push(`Silence detection failed${intelligence.silence?.error ? `: ${intelligence.silence.error}` : '.'}`);
  }
  if (transcriptionStatus === 'failed') {
    warnings.push(`Whisper transcription failed${intelligence.transcription?.error ? `: ${intelligence.transcription.error}` : '.'}`);
  }
  if (visualStatus === 'failed' || visualStatus === 'partial') {
    warnings.push(`Visual analysis status is ${visualStatus}${intelligence.visualAnalysis?.error ? `: ${intelligence.visualAnalysis.error}` : '.'}`);
  }
  const languageCompatibility =
    intelligence?.transcription?.languageCompatibility ??
    (intelligence?.model?.file
      ? assessWhisperLanguageCompatibility({
          modelFile: intelligence.model.file,
          language: intelligence.model.language ?? 'en'
        })
      : null);
  if (languageCompatibility?.warning) {
    warnings.push(languageCompatibility.warning);
  }

  const partial =
    audioStatus === 'partial' ||
    visualStatus === 'partial' ||
    silenceStatus === 'failed' ||
    transcriptionStatus === 'failed' ||
    visualStatus === 'failed';

  return {
    source: 'intelligence_sidecar',
    stale,
    partial,
    audioStatus,
    silenceStatus,
    transcriptionStatus,
    visualStatus,
    languageCompatibility,
    warnings
  };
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
  semanticAnalysis = null,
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

  const semanticState = await resolveTrustedSemanticState({
    semanticAnalysis,
    workspaceDir,
    project,
    intelligence
  });

  const generated = await active.generate({ project, understanding: inputUnderstanding, intelligence, semanticState });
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

  const mergedRecommendations = Array.from(byId.values()).sort((a, b) => {
    const rankA = a.ranking?.priorityIndex ?? -1;
    const rankB = b.ranking?.priorityIndex ?? -1;
    if (rankB !== rankA) return rankB - rankA;
    return (a.startTime ?? Number.POSITIVE_INFINITY) - (b.startTime ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id);
  });

  const noRecommendationReasons =
    mergedRecommendations.length === 0
      ? buildNoRecommendationReasons({
          understanding: inputUnderstanding,
          project,
          silenceEnabled: isSilenceDetectionEnabled(project),
          whisperEnabled: isWhisperTranscriptionEnabled(project),
          visualEnabled: isVisualAnalysisEnabled(project)
        })
      : [];

  const conflictCount = mergedRecommendations.filter(r => (r.conflictsWith?.length ?? 0) > 0).length;
  const requiresReviewCount = mergedRecommendations.filter(r => r.findingKind === 'requires_review').length;
  const upstreamStatus = {
    ...summarizeUpstreamAnalysisStatus(intelligence, Boolean(understanding)),
    semantic: {
      state: semanticState.state,
      currentStatus: semanticState.currentStatus,
      lastValidStatus: semanticState.lastValidStatus,
      trusted: semanticState.trusted,
      isMock: semanticState.isMock,
      stale: semanticState.stale,
      staleReason: semanticState.staleReason,
      providerId: semanticState.providerId,
      providerKind: semanticState.providerKind,
      analysisRunId: semanticState.analysisRunId,
      inputFingerprint: semanticState.inputFingerprint
    }
  };

  const doc = {
    schemaVersion: RECOMMENDATION_ENGINE_SCHEMA_VERSION,
    projectId: project.id,
    updatedAt: new Date().toISOString(),
    provider: { id: active.id, kind: active.kind, label: active.label },
    upstreamStatus,
    qualityModel: {
      version: EDITING_QUALITY_MODEL_VERSION,
      rankingNote: 'priorityIndex (0-100) orders human review only; it is not an AI probability or subjective quality score.',
      dimensions: EDITING_QUALITY_DIMENSIONS
    },
    guarantees: {
      noAutoApply: true,
      readOnlyOnEdl: true,
      requiresExplicitApproval: true
    },
    stats: {
      total: mergedRecommendations.length,
      generatedThisRun: generated.length,
      addedThisRun: addedCount,
      duplicatesSkipped: duplicateCount,
      requiresReviewCount,
      conflictCount
    },
    noRecommendationReasons,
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
  approvedRecommendationIds = [],
  intelligence = null,
  semanticAnalysis = null,
  upstreamStatus = null
}) {
  if (!Array.isArray(recommendations)) {
    throw new RecommendationEngineError('recommendations must be an array.', 400, 'INVALID_RECOMMENDATIONS');
  }
  const adapted = recommendations.map(r => ({
    id: r.id,
    actionType: r.actionType ?? mapTypeToAction(r.type),
    title: r.title,
    rationale: `${r.rationale}${r.evidence?.length ? ` [Evidence: ${r.evidence.map(e => e.refId).join(', ')}]` : ''}`,
    evidence: r.evidence ?? [],
    confidence: r.confidence ?? null,
    findingKind: r.findingKind ?? null,
    safeTrimWindow: r.safeTrimWindow ?? null,
    deliberatePause: r.deliberatePause ?? null,
    contextDependencies: r.contextDependencies ?? [],
    timeMapping: r.timeMapping ?? null,
    risks: r.risks ?? [],
    expectedEffect: r.expectedEffect ?? null,
    reviewGuidance: r.reviewGuidance ?? null,
    where: {
      timelineStartSeconds: r.startTime ?? 0,
      timelineEndSeconds: r.endTime ?? (r.startTime != null ? roundSec(r.startTime + 3) : 3)
    }
  }));

  return buildProposedEdl({
    project,
    baseEdl,
    recommendations: adapted,
    approvedRecommendationIds,
    intelligence,
    semanticAnalysis,
    upstreamStatus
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
    case 'repetition_candidate':
    case 'deliberate_recap_note':
      return 'review_repetition';
    default:
      return 'review_transition';
  }
}

function dedupeStrings(items) {
  return [...new Set(items.filter(s => typeof s === 'string' && s.trim()))];
}

function defaultExpectedEffect(actionType, directEdlPatch) {
  if (directEdlPatch) {
    return `Adds a reviewable ${actionType.replace('add_', '').replace('_', ' ')} overlay inside the Proposed EDL (requires approval).`;
  }
  switch (actionType) {
    case 'trim_pause':
    case 'trim_freeze':
      return 'Review-only candidate for manual timeline tightening; does not rewrite synced segments automatically.';
    case 'review_black':
      return 'Flags potential black frames for manual inspection before rendering.';
    case 'review_sync':
      return 'Flags unverified alignment so offsets are confirmed before editing or rendering.';
    case 'review_repetition':
      return 'Highlights possible repeated narration for side-by-side human review.';
    case 'add_chapter':
      return 'Records a candidate chapter marker for manual review.';
    default:
      return 'Review-only editing note; no automatic EDL mutation occurs.';
  }
}

function defaultReviewGuidance({ actionType, findingKind, safeTrimWindow, contextDependencies, deliberatePause, support }) {
  if (!support.actionSupported) return 'Action is not supported by the current EDL/render pipeline.';
  if (deliberatePause?.likelyDeliberate) return 'Listen in context before removing — this pause may be intentional.';
  if (contextDependencies?.length > 0) return 'Check referenced prior/visual context before trimming nearby segments.';
  if ((actionType === 'trim_pause' || actionType === 'trim_freeze') && safeTrimWindow?.safe === false) {
    return 'Avoid automatic cut; inspect speech waveform and transcript boundaries manually.';
  }
  if (findingKind === 'requires_review') return 'Requires human judgment before approval or manual editing.';
  return support.directEdlPatch
    ? 'Select and create a Proposed EDL to review placement and approve explicitly.'
    : 'Review evidence and apply manually on the timeline if appropriate.';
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

function makeAudioEvidence(kind, ev, detail, timeMapping = null) {
  return {
    kind,
    refId: ev.id,
    sourceId: ev.sourceId ?? null,
    streamId: ev.streamId ?? null,
    sourceStartSeconds: ev.sourceStartSeconds ?? null,
    sourceEndSeconds: ev.sourceEndSeconds ?? null,
    timelineStartSeconds: timeMapping ? timeMapping.timelineStartSeconds : (ev.timelineStartSeconds ?? null),
    timelineEndSeconds: timeMapping ? timeMapping.timelineEndSeconds : (ev.timelineEndSeconds ?? null),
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
