import { spawn } from 'node:child_process';

/**
 * Pure local Synchronization Engine for FramePilot.
 * - Independent of production category and Primary/Secondary priority.
 * - Never modifies source files or uploads media anywhere.
 * - Uses FFprobe metadata, same-source stream association, and FFmpeg + FFT
 *   normalized cross-correlation for real audio waveform alignment.
 */

export const SYNC_STATUS = {
  REFERENCE: 'reference',
  SYNCHRONIZED: 'synchronized',
  NEEDS_REVIEW: 'needs_review',
  NOT_SYNCHRONIZED: 'not_synchronized'
};

export const SYNC_METHOD = {
  REFERENCE: 'reference',
  AUDIO_WAVEFORM: 'audio-waveform',
  SAME_SOURCE: 'same-source',
  TIMECODE: 'timecode',
  METADATA_TIMESTAMP: 'metadata-timestamp',
  MANUAL: 'manual',
  NONE: 'none'
};

export const DEFAULT_DRIFT_THRESHOLDS = {
  windowDurationSeconds: 20,
  maxWindows: 6,
  minOverlapForDriftSeconds: 30,
  minWindowCount: 2,
  minWindowZScore: 7.0,
  minWindowCorrelation: 0.2,
  maxSearchDeltaSeconds: 1.0,
  negligibleDriftMs: 15,
  significantDriftMs: 40,
  significantDriftPpm: 25,
  maxResidualSpreadMs: 25
};

/**
 * Selects the synchronization reference stream using strict priority:
 * 1. Explicitly designated syncReference stream (if enabled/eligible).
 * 2. Primary Audio stream (enabled).
 * 3. Primary Video stream (prefers Screen Primary, then Presenter Primary).
 * Does NOT alter any stream's category or priority.
 */
export function selectSyncReference(project) {
  const entries = collectActiveEligibleStreams(project);
  if (entries.length === 0) return null;

  const explicit = entries.find(e => Boolean(e.stream.syncReference));
  if (explicit) {
    return { ...explicit, mode: 'explicit' };
  }

  const primaryAudio = entries.find(
    e => e.stream.type === 'audio' && e.stream.category === 'audio' && e.stream.priority === 'primary'
  );
  if (primaryAudio) {
    return { ...primaryAudio, mode: 'primary-audio' };
  }

  const screenPrimary = entries.find(
    e => e.stream.type === 'video' && e.stream.category === 'screen' && e.stream.priority === 'primary'
  );
  if (screenPrimary) {
    return { ...screenPrimary, mode: 'primary-video' };
  }

  const presenterPrimary = entries.find(
    e => e.stream.type === 'video' && e.stream.category === 'presenter' && e.stream.priority === 'primary'
  );
  if (presenterPrimary) {
    return { ...presenterPrimary, mode: 'primary-video' };
  }

  const anyPrimaryVideo = entries.find(
    e => e.stream.type === 'video' && e.stream.priority === 'primary'
  );
  if (anyPrimaryVideo) {
    return { ...anyPrimaryVideo, mode: 'primary-video' };
  }

  // Fallback only if streams exist but none are classified as primary yet:
  // still pick nothing silently — require classification or explicit sync ref.
  return null;
}

/**
 * Checks if an existing saved sync result is stale due to a changed reference
 * or newly added/changed active streams.
 */
export function evaluateSyncStaleness(project) {
  const sync = project?.sync;
  if (!sync || !sync.lastRunAt) {
    return { stale: false, reason: null };
  }
  const ref = selectSyncReference(project);
  if (!ref) {
    return { stale: true, reason: 'No eligible synchronization reference is currently active.' };
  }
  if (sync.referenceStreamId !== ref.stream.id) {
    return {
      stale: true,
      reason: `Reference changed from ${sync.referenceSourceName ?? 'previous'} #${sync.referenceStreamIndex ?? '?'} to ${ref.media.name} #${ref.stream.streamIndex}.`
    };
  }
  const activeEntries = collectActiveEligibleStreams(project);
  const missing = activeEntries.filter(e => !sync.results?.[e.stream.id]);
  if (missing.length > 0) {
    return {
      stale: true,
      reason: `${missing.length} active stream(s) have no synchronization result yet.`
    };
  }
  return { stale: false, reason: null };
}

export function classifySyncVerification(syncRes) {
  if (!syncRes) return 'unaligned';
  if (syncRes.status === SYNC_STATUS.REFERENCE) return 'reference';
  if (syncRes.status === SYNC_STATUS.NOT_SYNCHRONIZED) return 'unaligned';
  if (syncRes.status === SYNC_STATUS.NEEDS_REVIEW) return 'needs_review';
  if (syncRes.manual || syncRes.method === SYNC_METHOD.MANUAL) return 'manual_unverified';
  if (syncRes.method === SYNC_METHOD.SAME_SOURCE) return 'inherited_same_source';
  if (syncRes.status === SYNC_STATUS.SYNCHRONIZED) return 'verified_auto';
  return 'unaligned';
}

export function extractInheritanceProvenance(syncRes, allSyncResults = {}) {
  if (!syncRes || syncRes.method !== SYNC_METHOD.SAME_SOURCE) return null;
  const ev = syncRes.evidence ?? {};
  const anchorStreamId = ev.anchorStreamId ?? syncRes.referenceStreamId ?? null;
  const anchorRes = anchorStreamId ? allSyncResults[anchorStreamId] ?? null : null;
  const anchorMethod = ev.anchorMethod ?? anchorRes?.method ?? null;
  const startTimeDeltaSeconds =
    typeof ev.startTimeDeltaSeconds === 'number' && Number.isFinite(ev.startTimeDeltaSeconds)
      ? ev.startTimeDeltaSeconds
      : null;
  let anchorVerified;
  if (typeof ev.anchorVerified === 'boolean') {
    anchorVerified = ev.anchorVerified;
  } else if (anchorRes) {
    anchorVerified =
      anchorRes.status === SYNC_STATUS.REFERENCE ||
      (anchorRes.status === SYNC_STATUS.SYNCHRONIZED &&
        !anchorRes.manual &&
        anchorRes.method !== SYNC_METHOD.MANUAL &&
        anchorRes.method !== SYNC_METHOD.NONE);
  } else {
    anchorVerified = false;
  }
  return {
    anchorStreamId,
    anchorMethod,
    startTimeDeltaSeconds,
    anchorVerified
  };
}

/**
 * Returns a read-only decorated copy of `syncState` with explicit verification
 * provenance (`verificationState`, `verifiedConfidence`, `inheritedFrom`, `drift`)
 * derived strictly from the saved results. Never mutates saved project data.
 */
export function decorateSyncState(syncState) {
  if (!syncState || typeof syncState !== 'object') return syncState;
  const rawResults = syncState.results ?? {};
  const decoratedResults = {};
  for (const [streamId, res] of Object.entries(rawResults)) {
    const verificationState = classifySyncVerification(res);
    const inheritedFrom = extractInheritanceProvenance(res, rawResults);
    const verifiedConfidence =
      verificationState === 'manual_unverified' || verificationState === 'unaligned'
        ? null
        : verificationState === 'inherited_same_source' && inheritedFrom && !inheritedFrom.anchorVerified
          ? null
          : typeof res?.confidence === 'number'
            ? res.confidence
            : null;
    decoratedResults[streamId] = {
      ...res,
      verificationState,
      verifiedConfidence,
      ...(inheritedFrom ? { inheritedFrom } : {}),
      ...(res?.evidence?.drift ? { drift: res.evidence.drift } : {})
    };
  }
  return {
    ...syncState,
    status: deriveOverallSyncStatus(decoratedResults),
    results: decoratedResults
  };
}

export function deriveOverallSyncStatus(results) {
  const list = Object.values(results ?? {});
  if (list.length === 0) return 'idle';
  if (
    list.some(r => {
      const state = r.verificationState ?? classifySyncVerification(r);
      if (state === 'unaligned' || state === 'needs_review' || state === 'manual_unverified') {
        return true;
      }
      if (state === 'inherited_same_source') {
        const inh = r.inheritedFrom ?? extractInheritanceProvenance(r, results);
        return Boolean(inh && !inh.anchorVerified);
      }
      return false;
    })
  ) {
    return 'needs_review';
  }
  return 'complete';
}

/**
 * Applies a manual offset adjustment to a stream without altering classification.
 */
export function applyManualSyncOffset(project, streamId, { offsetSeconds, reset = false, note = null }) {
  const entries = collectActiveEligibleStreams(project);
  const target = entries.find(e => e.stream.id === streamId);
  if (!target) {
    throw new Error('Active audio or video stream not found for manual alignment.');
  }

  const ref = selectSyncReference(project);
  if (!project.sync) {
    project.sync = createEmptySyncState(ref);
  }
  if (!project.sync.results) {
    project.sync.results = {};
  }

  if (reset) {
    if (ref && ref.stream.id === streamId) {
      project.sync.results[streamId] = makeReferenceResult(target, ref);
    } else {
      delete project.sync.results[streamId];
      project.sync.stale = true;
      project.sync.staleReason = `Manual offset reset for ${target.media.name} #${target.stream.streamIndex}. Run synchronization to recalculate.`;
    }
    updateSyncTimelineBounds(project);
    project.sync.status = deriveOverallSyncStatus(project.sync.results);
    return project.sync;
  }

  const numeric = Number(offsetSeconds);
  if (!Number.isFinite(numeric)) {
    throw new Error('Offset must be a finite number of seconds.');
  }
  const rounded = roundOffset(numeric);
  if (ref && ref.stream.id === streamId && rounded !== 0) {
    throw new Error('The reference stream always has an offset of 0 seconds.');
  }

  const now = new Date().toISOString();
  const warnings = note && String(note).trim() ? [String(note).trim().slice(0, 240)] : [];

  project.sync.results[streamId] = {
    streamId,
    mediaId: target.media.id,
    mediaName: target.media.name,
    streamIndex: target.stream.streamIndex,
    type: target.stream.type,
    referenceStreamId: ref?.stream.id ?? null,
    offsetSeconds: rounded,
    status: ref && ref.stream.id === streamId ? SYNC_STATUS.REFERENCE : SYNC_STATUS.SYNCHRONIZED,
    confidence: 1,
    method: ref && ref.stream.id === streamId ? SYNC_METHOD.REFERENCE : SYNC_METHOD.MANUAL,
    manual: ref ? ref.stream.id !== streamId : true,
    warnings,
    evidence: { source: 'user-manual-adjustment' },
    updatedAt: now
  };

  project.sync.status = deriveOverallSyncStatus(project.sync.results);
  updateSyncTimelineBounds(project);
  return project.sync;
}

/**
 * Runs real synchronization across all active audio and video streams in a project.
 * Preserves existing manual adjustments when `preserveManual` is true (default).
 */
export async function runProjectSynchronization(
  project,
  {
    preserveManual = true,
    detectDrift = true,
    driftThresholds = {},
    probeMetadata = probeSyncMetadata,
    extractEnvelope = extractAudioEnvelope,
    extractWindow = extractAudioWindowPcm
  } = {}
) {
  const ref = selectSyncReference(project);
  if (!ref) {
    throw new Error(
      'Cannot determine a synchronization reference. Designate a sync reference stream or classify a Primary Audio / Primary Video stream.'
    );
  }

  const activeEntries = collectActiveEligibleStreams(project);
  const existingResults = project.sync?.results ?? {};
  const previousRefId = project.sync?.referenceStreamId ?? null;
  const refChanged = previousRefId !== null && previousRefId !== ref.stream.id;
  const now = new Date().toISOString();

  // Gather per-file metadata (creation_time, timecode, encoder, exact start_time/duration)
  const uniqueMedia = new Map();
  for (const e of activeEntries) {
    if (!uniqueMedia.has(e.media.id)) uniqueMedia.set(e.media.id, e.media);
  }
  const metadataByMedia = new Map();
  await Promise.all(
    Array.from(uniqueMedia.values()).map(async media => {
      if (!media.path) {
        metadataByMedia.set(media.id, null);
        return;
      }
      try {
        metadataByMedia.set(media.id, await probeMetadata(media.path));
      } catch {
        metadataByMedia.set(media.id, null);
      }
    })
  );

  const results = {};

  // 1. Seed reference stream with exact 0 offset
  results[ref.stream.id] = makeReferenceResult(ref, ref, now);

  // 2. Preserve manual adjustments first (never silently overwrite them)
  const preservedManualIds = new Set();
  if (preserveManual) {
    for (const entry of activeEntries) {
      if (entry.stream.id === ref.stream.id) continue;
      const prev = existingResults[entry.stream.id];
      if (prev && prev.manual && typeof prev.offsetSeconds === 'number') {
        const warnings = [...(prev.warnings ?? [])];
        let status = prev.status || SYNC_STATUS.SYNCHRONIZED;
        if (refChanged && prev.referenceStreamId !== ref.stream.id) {
          status = SYNC_STATUS.NEEDS_REVIEW;
          const warnMsg = 'Manual offset was set against a different reference stream. Review or reset to auto.';
          if (!warnings.includes(warnMsg)) warnings.push(warnMsg);
        }
        results[entry.stream.id] = {
          ...prev,
          mediaName: entry.media.name,
          streamIndex: entry.stream.streamIndex,
          type: entry.stream.type,
          status,
          warnings,
          updatedAt: prev.updatedAt ?? now
        };
        preservedManualIds.add(entry.stream.id);
      }
    }
  }

  // Also seed same-source companion of reference with explicit anchorVerified: true
  for (const entry of activeEntries) {
    if (results[entry.stream.id]) continue;
    if (entry.media.id === ref.media.id) {
      const delta = computeStartTimeDelta(entry, ref, metadataByMedia.get(entry.media.id));
      results[entry.stream.id] = {
        streamId: entry.stream.id,
        mediaId: entry.media.id,
        mediaName: entry.media.name,
        streamIndex: entry.stream.streamIndex,
        type: entry.stream.type,
        referenceStreamId: ref.stream.id,
        offsetSeconds: roundOffset(delta),
        status: SYNC_STATUS.SYNCHRONIZED,
        confidence: 1,
        method: SYNC_METHOD.SAME_SOURCE,
        manual: false,
        warnings: [],
        evidence: {
          anchorStreamId: ref.stream.id,
          anchorMediaName: ref.media.name,
          anchorMethod: ref.mode === 'explicit' ? 'reference' : SYNC_METHOD.REFERENCE,
          startTimeDeltaSeconds: roundOffset(delta),
          anchorVerified: true
        },
        updatedAt: now
      };
    }
  }

  // 4. Identify reference audio stream (either the reference itself or a companion in the same file)
  const refAudioEntry =
    ref.stream.type === 'audio'
      ? ref
      : activeEntries.find(e => e.media.id === ref.media.id && e.stream.type === 'audio') ?? null;

  // 5. Audio waveform correlation for audio streams in other source files
  const envCache = new Map();
  const getEnv = async entry => {
    if (envCache.has(entry.stream.id)) return envCache.get(entry.stream.id);
    if (!entry.media.path) return null;
    const env = await extractEnvelope(entry.media.path, entry.stream.streamIndex);
    envCache.set(entry.stream.id, env);
    return env;
  };

  let refEnv = null;
  if (refAudioEntry && activeEntries.some(e => !results[e.stream.id] && e.stream.type === 'audio' && e.media.id !== refAudioEntry.media.id)) {
    try {
      refEnv = await getEnv(refAudioEntry);
    } catch {
      refEnv = null;
    }
  }

  for (const entry of activeEntries) {
    if (results[entry.stream.id]) continue;
    if (entry.stream.type !== 'audio') continue;

    if (!refAudioEntry || !refEnv) {
      // Try timestamp/timecode fallback honestly
      results[entry.stream.id] = alignByMetadataOrFail(entry, ref, metadataByMedia, now, [
        'No reference audio stream available for waveform correlation.'
      ]);
      continue;
    }

    try {
      const targetEnv = await getEnv(entry);
      if (!targetEnv || targetEnv.envelope.length < 20) {
        results[entry.stream.id] = alignByMetadataOrFail(entry, ref, metadataByMedia, now, [
          'Audio stream is too short or silent for waveform correlation.'
        ]);
        continue;
      }

      const refAnchorOffset = results[refAudioEntry.stream.id]?.offsetSeconds ?? 0;
      const coarse = correlateEnvelopes(refEnv, targetEnv);

      let finalOffset = refAnchorOffset + coarse.offsetSeconds;
      let fine = null;
      let drift = null;
      let method = SYNC_METHOD.AUDIO_WAVEFORM;
      const warnings = [];
      const mergedDriftThresholds = { ...DEFAULT_DRIFT_THRESHOLDS, ...driftThresholds };

      // Stage 2: refine around peak using bandpass-filtered PCM waveform cross-correlation
      if (coarse.zScore >= 3.5 && refAudioEntry.media.path && entry.media.path) {
        const refDuration = refAudioEntry.stream.durationSeconds ?? refAudioEntry.media.durationSeconds ?? refEnv.durationSeconds;
        const targetDuration = entry.stream.durationSeconds ?? entry.media.durationSeconds ?? targetEnv.durationSeconds;
        const overlapStart = Math.max(0, coarse.offsetSeconds);
        const overlapEnd = Math.min(refDuration, coarse.offsetSeconds + targetDuration);
        const overlapLen = overlapEnd - overlapStart;

        if (overlapLen >= 4) {
          // Pick loudest active speech window inside the overlapping region
          const windowDuration = Math.min(45, Math.max(8, overlapLen - 1));
          const refCenter = pickLoudestRegion(refEnv, overlapStart, overlapEnd, windowDuration);
          const refWinStart = Math.max(overlapStart, Math.min(overlapEnd - windowDuration, refCenter - windowDuration / 2));
          const targetWinStart = Math.max(0, refWinStart - coarse.offsetSeconds - 0.5);
          const targetWinDur = windowDuration + 1.0;

          try {
            const [refPcm, targetPcm] = await Promise.all([
              extractWindow(refAudioEntry.media.path, refAudioEntry.stream.streamIndex, refWinStart, windowDuration),
              extractWindow(entry.media.path, entry.stream.streamIndex, targetWinStart, targetWinDur)
            ]);
            if (refPcm && targetPcm && refPcm.samples.length >= 1000 && targetPcm.samples.length >= 1000) {
              fine = correlatePcmWindows(refPcm, targetPcm, refWinStart, targetWinStart, {
                expectedOffsetSeconds: coarse.offsetSeconds,
                maxDeltaSeconds: mergedDriftThresholds.maxSearchDeltaSeconds
              });
              if (fine && fine.zScore >= 5.0) {
                const diffFromCoarse = Math.abs(fine.offsetSeconds - coarse.offsetSeconds);
                if (diffFromCoarse <= 0.75) {
                  finalOffset = refAnchorOffset + fine.offsetSeconds;
                } else {
                  warnings.push(
                    `Coarse envelope (${coarse.offsetSeconds.toFixed(3)}s) and fine waveform (${fine.offsetSeconds.toFixed(3)}s) differed by ${diffFromCoarse.toFixed(3)}s; using coarse offset pending review.`
                  );
                }
              }
            }
          } catch {
            // Keep coarse envelope result cleanly
          }
        }

        // Stage 3: reusable multi-window drift detection across the overlapping duration
        if (detectDrift && overlapLen >= mergedDriftThresholds.minOverlapForDriftSeconds) {
          try {
            drift = await measureAudioDrift({
              refPath: refAudioEntry.media.path,
              refStreamIndex: refAudioEntry.stream.streamIndex,
              targetPath: entry.media.path,
              targetStreamIndex: entry.stream.streamIndex,
              overlapStart,
              overlapEnd,
              expectedOffsetSeconds: coarse.offsetSeconds,
              extractWindow,
              thresholds: mergedDriftThresholds
            });
          } catch {
            drift = null;
          }
        }
      }

      const bestZ = fine && fine.zScore > coarse.zScore ? fine.zScore : coarse.zScore;
      const bestCorr = fine ? Math.max(Math.abs(fine.correlation), coarse.correlation) : coarse.correlation;
      const confidence = computeWaveformConfidence({ coarse, fine });

      let status;
      if ((fine && fine.zScore >= 7 && Math.abs(fine.correlation) >= 0.12 && warnings.length === 0) ||
          (coarse.zScore >= 7.5 && coarse.correlation >= 0.25 && warnings.length === 0)) {
        status = SYNC_STATUS.SYNCHRONIZED;
      } else if (coarse.zScore >= 4.5 || (fine && fine.zScore >= 4.5)) {
        status = SYNC_STATUS.NEEDS_REVIEW;
        if (warnings.length === 0) {
          warnings.push('Moderate waveform correlation confidence. Verify alignment visually/audibly.');
        }
      } else {
        // Do NOT claim synchronization or emit arbitrary zero offset on weak match
        results[entry.stream.id] = {
          streamId: entry.stream.id,
          mediaId: entry.media.id,
          mediaName: entry.media.name,
          streamIndex: entry.stream.streamIndex,
          type: entry.stream.type,
          referenceStreamId: ref.stream.id,
          offsetSeconds: null,
          status: SYNC_STATUS.NOT_SYNCHRONIZED,
          confidence: roundConfidence(confidence),
          method: SYNC_METHOD.NONE,
          manual: false,
          warnings: [
            `Audio waveform correlation too weak to align reliably (peak z=${bestZ.toFixed(1)}, r=${bestCorr.toFixed(2)}). Manual alignment required.`
          ],
          evidence: {
            coarseOffsetSeconds: roundOffset(coarse.offsetSeconds),
            coarseCorrelation: roundCorrelation(coarse.correlation),
            coarseZScore: Number(coarse.zScore.toFixed(2)),
            fineOffsetSeconds: fine ? roundOffset(fine.offsetSeconds) : null,
            fineCorrelation: fine ? roundCorrelation(fine.correlation) : null,
            fineZScore: fine ? Number(fine.zScore.toFixed(2)) : null,
            polarityInverted: Boolean(fine && fine.correlation < 0)
          },
          updatedAt: now
        };
        continue;
      }

      if (drift) {
        if (drift.status === 'drift_detected' || drift.status === 'inconsistent') {
          status = SYNC_STATUS.NEEDS_REVIEW;
          warnings.push(drift.summary);
        }
      }

      const durDiff = Math.abs(
        (entry.stream.durationSeconds ?? entry.media.durationSeconds ?? 0) -
        (refAudioEntry.stream.durationSeconds ?? refAudioEntry.media.durationSeconds ?? 0)
      );
      if (durDiff > 30) {
        warnings.push(`Source duration differs from reference by ${formatSecondsBrief(durDiff)}.`);
      }

      results[entry.stream.id] = {
        streamId: entry.stream.id,
        mediaId: entry.media.id,
        mediaName: entry.media.name,
        streamIndex: entry.stream.streamIndex,
        type: entry.stream.type,
        referenceStreamId: ref.stream.id,
        offsetSeconds: roundOffset(finalOffset),
        status,
        confidence: roundConfidence(confidence),
        method,
        manual: false,
        warnings,
        evidence: {
          anchorStreamId: refAudioEntry.stream.id,
          coarseOffsetSeconds: roundOffset(coarse.offsetSeconds),
          coarseCorrelation: roundCorrelation(coarse.correlation),
          coarseZScore: Number(coarse.zScore.toFixed(2)),
          fineOffsetSeconds: fine ? roundOffset(fine.offsetSeconds) : null,
          fineCorrelation: fine ? roundCorrelation(fine.correlation) : null,
          fineZScore: fine ? Number(fine.zScore.toFixed(2)) : null,
          polarityInverted: Boolean(fine && fine.correlation < 0),
          refined: Boolean(fine && fine.zScore >= 5.0),
          drift
        },
        updatedAt: now
      };
    } catch (error) {
      results[entry.stream.id] = alignByMetadataOrFail(entry, ref, metadataByMedia, now, [
        `Waveform analysis failed: ${error?.message ?? 'unknown error'}`
      ]);
    }
  }

  // 6. Propagate alignment to companion video/audio streams in the same physical source file
  for (const entry of activeEntries) {
    if (results[entry.stream.id]) continue;
    const companion = activeEntries.find(
      other =>
        other.media.id === entry.media.id &&
        other.stream.id !== entry.stream.id &&
        results[other.stream.id] &&
        typeof results[other.stream.id].offsetSeconds === 'number' &&
        results[other.stream.id].status !== SYNC_STATUS.NOT_SYNCHRONIZED
    );
    if (companion) {
      const anchorResult = results[companion.stream.id];
      const delta = computeStartTimeDelta(entry, companion, metadataByMedia.get(entry.media.id));
      const anchorVerified =
        anchorResult.status === SYNC_STATUS.REFERENCE ||
        (anchorResult.status === SYNC_STATUS.SYNCHRONIZED &&
          !anchorResult.manual &&
          anchorResult.method !== SYNC_METHOD.MANUAL &&
          anchorResult.method !== SYNC_METHOD.NONE);
      const inheritedStatus = anchorVerified ? SYNC_STATUS.SYNCHRONIZED : SYNC_STATUS.NEEDS_REVIEW;
      const warnings = [...(anchorResult.warnings ?? [])];
      if (anchorResult.manual) {
        warnings.push(`Follows manually aligned companion stream ${companion.media.name} #${companion.stream.streamIndex} (not independently verified).`);
      }
      results[entry.stream.id] = {
        streamId: entry.stream.id,
        mediaId: entry.media.id,
        mediaName: entry.media.name,
        streamIndex: entry.stream.streamIndex,
        type: entry.stream.type,
        referenceStreamId: ref.stream.id,
        offsetSeconds: roundOffset(anchorResult.offsetSeconds + delta),
        status: inheritedStatus,
        confidence: anchorVerified ? anchorResult.confidence : 0,
        method: SYNC_METHOD.SAME_SOURCE,
        manual: false,
        warnings,
        evidence: {
          anchorStreamId: companion.stream.id,
          anchorMethod: anchorResult.method,
          startTimeDeltaSeconds: roundOffset(delta),
          anchorVerified
        },
        updatedAt: now
      };
    }
  }

  // 7. Remaining standalone video-only or unmatched streams: timecode -> metadata -> not_synchronized
  for (const entry of activeEntries) {
    if (results[entry.stream.id]) continue;
    results[entry.stream.id] = alignByMetadataOrFail(
      entry,
      ref,
      metadataByMedia,
      now,
      entry.stream.type === 'video'
        ? ['Video-only source has no audio stream for waveform correlation.']
        : ['No matching audio stream found for correlation.']
    );
  }

  const overallStatus = deriveOverallSyncStatus(results);

  project.sync = {
    version: 1,
    status: overallStatus,
    referenceStreamId: ref.stream.id,
    referenceSourceName: ref.media.name,
    referenceStreamIndex: ref.stream.streamIndex,
    referenceMode: ref.mode,
    lastRunAt: now,
    stale: false,
    staleReason: null,
    timelineDurationSeconds: 0,
    preservedManualCount: preservedManualIds.size,
    results
  };

  updateSyncTimelineBounds(project);
  return project.sync;
}

function alignByMetadataOrFail(entry, ref, metadataByMedia, now, baseWarnings = []) {
  const targetMeta = metadataByMedia.get(entry.media.id);
  const refMeta = metadataByMedia.get(ref.media.id);

  // Check SMPTE timecode tag match first
  const targetTc = parseTimecodeSeconds(targetMeta?.timecode, targetMeta?.fps);
  const refTc = parseTimecodeSeconds(refMeta?.timecode, refMeta?.fps);
  if (targetTc !== null && refTc !== null) {
    const tcOffset = targetTc - refTc;
    return {
      streamId: entry.stream.id,
      mediaId: entry.media.id,
      mediaName: entry.media.name,
      streamIndex: entry.stream.streamIndex,
      type: entry.stream.type,
      referenceStreamId: ref.stream.id,
      offsetSeconds: roundOffset(tcOffset),
      status: SYNC_STATUS.SYNCHRONIZED,
      confidence: 0.9,
      method: SYNC_METHOD.TIMECODE,
      manual: false,
      warnings: [...baseWarnings, 'Aligned using embedded timecode tags.'],
      evidence: {
        referenceTimecode: refMeta.timecode,
        targetTimecode: targetMeta.timecode,
        deltaSeconds: roundOffset(tcOffset)
      },
      updatedAt: now
    };
  }

  // Check container creation_time timestamp evidence (1s resolution, encoder-dependent)
  if (targetMeta?.creationTimeMs != null && refMeta?.creationTimeMs != null) {
    const deltaSeconds = (targetMeta.creationTimeMs - refMeta.creationTimeMs) / 1000;
    const sameEncoderFamily =
      Boolean(targetMeta.encoderFamily && refMeta.encoderFamily && targetMeta.encoderFamily === refMeta.encoderFamily);
    const maxDur = Math.max(entry.media.durationSeconds ?? 0, ref.media.durationSeconds ?? 0, 1);
    const durDiff = Math.abs((entry.media.durationSeconds ?? 0) - (ref.media.durationSeconds ?? 0));
    const plausibleOverlap = Math.abs(deltaSeconds) < maxDur * 1.25;

    if (sameEncoderFamily && plausibleOverlap && Math.abs(deltaSeconds) <= 600) {
      const warnings = [
        ...baseWarnings,
        `Estimated from container creation_time (${targetMeta.creationTimeIso} vs ${refMeta.creationTimeIso}, ${targetMeta.encoderFamily} encoder, 1-second resolution). Visual verification or manual adjustment is recommended.`
      ];
      if (durDiff > 2) {
        warnings.push(`Duration differs from reference by ${formatSecondsBrief(durDiff)}.`);
      }
      return {
        streamId: entry.stream.id,
        mediaId: entry.media.id,
        mediaName: entry.media.name,
        streamIndex: entry.stream.streamIndex,
        type: entry.stream.type,
        referenceStreamId: ref.stream.id,
        offsetSeconds: roundOffset(deltaSeconds),
        status: SYNC_STATUS.NEEDS_REVIEW,
        confidence: durDiff <= 2 ? 0.52 : 0.38,
        method: SYNC_METHOD.METADATA_TIMESTAMP,
        manual: false,
        warnings,
        evidence: {
          referenceCreationTime: refMeta.creationTimeIso,
          targetCreationTime: targetMeta.creationTimeIso,
          encoderFamily: targetMeta.encoderFamily,
          durationDifferenceSeconds: roundOffset(durDiff),
          deltaSeconds: roundOffset(deltaSeconds)
        },
        updatedAt: now
      };
    }

    return {
      streamId: entry.stream.id,
      mediaId: entry.media.id,
      mediaName: entry.media.name,
      streamIndex: entry.stream.streamIndex,
      type: entry.stream.type,
      referenceStreamId: ref.stream.id,
      offsetSeconds: null,
      status: SYNC_STATUS.NOT_SYNCHRONIZED,
      confidence: 0,
      method: SYNC_METHOD.NONE,
      manual: false,
      warnings: [
        ...baseWarnings,
        `Container creation_time exists (${targetMeta.creationTimeIso} vs ${refMeta.creationTimeIso}), but encoder families differ or timing is ambiguous (start vs finalization time). Manual alignment required.`
      ],
      evidence: {
        referenceCreationTime: refMeta.creationTimeIso,
        targetCreationTime: targetMeta.creationTimeIso,
        referenceEncoder: refMeta.encoderFamily ?? null,
        targetEncoder: targetMeta.encoderFamily ?? null
      },
      updatedAt: now
    };
  }

  return {
    streamId: entry.stream.id,
    mediaId: entry.media.id,
    mediaName: entry.media.name,
    streamIndex: entry.stream.streamIndex,
    type: entry.stream.type,
    referenceStreamId: ref.stream.id,
    offsetSeconds: null,
    status: SYNC_STATUS.NOT_SYNCHRONIZED,
    confidence: 0,
    method: SYNC_METHOD.NONE,
    manual: false,
    warnings: [
      ...baseWarnings,
      'No reliable embedded timecode or matching timestamp metadata found. Manual alignment required.'
    ],
    evidence: {},
    updatedAt: now
  };
}

/**
 * Computes evenly spaced analysis windows inside an overlapping interval [overlapStart, overlapEnd].
 * Generic and reusable across any recording duration or device.
 */
export function computeDriftWindows(overlapStart, overlapEnd, options = {}) {
  const cfg = { ...DEFAULT_DRIFT_THRESHOLDS, ...options };
  const overlapLen = overlapEnd - overlapStart;
  if (!Number.isFinite(overlapLen) || overlapLen < cfg.minOverlapForDriftSeconds) {
    return [];
  }
  const winDur = Math.min(cfg.windowDurationSeconds, Math.max(4, overlapLen / (cfg.maxWindows + 1)));
  const usableStart = overlapStart + Math.min(2, overlapLen * 0.05);
  const usableEnd = overlapEnd - winDur - Math.min(2, overlapLen * 0.05);
  if (usableEnd <= usableStart) {
    return [];
  }
  const count = Math.max(
    cfg.minWindowCount,
    Math.min(cfg.maxWindows, Math.floor((usableEnd - usableStart) / Math.max(winDur, 1)) + 1)
  );
  const step = count > 1 ? (usableEnd - usableStart) / (count - 1) : 0;
  const windows = [];
  for (let i = 0; i < count; i++) {
    const start = roundOffset(usableStart + i * step);
    windows.push({ refStart: start, duration: roundOffset(winDur) });
  }
  return windows;
}

/**
 * Reusable multi-window PCM drift analyzer built on top of `extractAudioWindowPcm`
 * and `correlatePcmWindows`. Returns linear drift (ms and ppm), residual spread,
 * per-window measurements, and honest status classification.
 */
export async function measureAudioDrift({
  refPath,
  refStreamIndex,
  targetPath,
  targetStreamIndex,
  overlapStart,
  overlapEnd,
  expectedOffsetSeconds,
  extractWindow = extractAudioWindowPcm,
  thresholds = {}
}) {
  const cfg = { ...DEFAULT_DRIFT_THRESHOLDS, ...thresholds };
  const planned = computeDriftWindows(overlapStart, overlapEnd, cfg);
  if (planned.length < cfg.minWindowCount) {
    return {
      status: 'insufficient_evidence',
      measuredSpanSeconds: 0,
      windowCount: 0,
      reliableWindowCount: 0,
      driftMs: null,
      driftPpm: null,
      maxResidualMs: null,
      confidence: 0,
      startOffsetSeconds: null,
      endOffsetSeconds: null,
      windows: [],
      summary: `Overlap (${Math.max(0, overlapEnd - overlapStart).toFixed(1)}s) is shorter than minimum drift window (${cfg.minOverlapForDriftSeconds}s).`
    };
  }

  const windowResults = [];
  const reliable = [];

  for (const win of planned) {
    const targetStart = win.refStart - expectedOffsetSeconds - cfg.maxSearchDeltaSeconds / 2;
    const targetDur = win.duration + cfg.maxSearchDeltaSeconds;
    if (targetStart < 0) continue;

    try {
      const [refPcm, targetPcm] = await Promise.all([
        extractWindow(refPath, refStreamIndex, win.refStart, win.duration),
        extractWindow(targetPath, targetStreamIndex, targetStart, targetDur)
      ]);
      if (!refPcm || !targetPcm || refPcm.samples.length < 1000 || targetPcm.samples.length < 1000) {
        windowResults.push({
          refStart: win.refStart,
          duration: win.duration,
          offsetSeconds: null,
          correlation: null,
          zScore: null,
          reliable: false
        });
        continue;
      }
      const res = correlatePcmWindows(refPcm, targetPcm, win.refStart, targetStart, {
        expectedOffsetSeconds,
        maxDeltaSeconds: cfg.maxSearchDeltaSeconds
      });
      const isReliable =
        res.zScore >= cfg.minWindowZScore &&
        Math.abs(res.correlation) >= cfg.minWindowCorrelation;
      const entry = {
        refStart: win.refStart,
        duration: win.duration,
        centerSeconds: roundOffset(win.refStart + win.duration / 2),
        offsetSeconds: roundOffset(res.offsetSeconds),
        correlation: roundCorrelation(res.correlation),
        zScore: Number(res.zScore.toFixed(2)),
        reliable: isReliable
      };
      windowResults.push(entry);
      if (isReliable) reliable.push(entry);
    } catch {
      windowResults.push({
        refStart: win.refStart,
        duration: win.duration,
        offsetSeconds: null,
        correlation: null,
        zScore: null,
        reliable: false
      });
    }
  }

  if (reliable.length < cfg.minWindowCount) {
    return {
      status: 'insufficient_evidence',
      measuredSpanSeconds: 0,
      windowCount: windowResults.length,
      reliableWindowCount: reliable.length,
      driftMs: null,
      driftPpm: null,
      maxResidualMs: null,
      confidence: 0,
      startOffsetSeconds: reliable[0]?.offsetSeconds ?? null,
      endOffsetSeconds: reliable[reliable.length - 1]?.offsetSeconds ?? null,
      windows: windowResults,
      summary: `Insufficient reliable windows (${reliable.length}/${windowResults.length}) to measure audio drift.`
    };
  }

  // Ordinary least-squares linear regression: offset(t) = intercept + slope * t
  const n = reliable.length;
  let sumX = 0;
  let sumY = 0;
  for (const w of reliable) {
    sumX += w.centerSeconds;
    sumY += w.offsetSeconds;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let den = 0;
  for (const w of reliable) {
    const dx = w.centerSeconds - meanX;
    num += dx * (w.offsetSeconds - meanY);
    den += dx * dx;
  }
  const slope = den > 0 ? num / den : 0;
  const intercept = meanY - slope * meanX;
  const firstT = reliable[0].centerSeconds;
  const lastT = reliable[n - 1].centerSeconds;
  const spanSec = Math.max(0, lastT - firstT);
  const driftMs = slope * spanSec * 1000;
  const driftPpm = slope * 1e6;

  let maxResidualMs = 0;
  for (const w of reliable) {
    const predicted = intercept + slope * w.centerSeconds;
    const residualMs = Math.abs((w.offsetSeconds - predicted) * 1000);
    if (residualMs > maxResidualMs) maxResidualMs = residualMs;
  }

  const startOffset = roundOffset(intercept + slope * firstT);
  const endOffset = roundOffset(intercept + slope * lastT);
  const avgCorr = reliable.reduce((acc, w) => acc + Math.abs(w.correlation), 0) / n;
  const coverage = Math.min(1, reliable.length / Math.max(1, windowResults.length));
  const confidence = roundConfidence(
    Math.min(0.99, coverage * 0.55 + Math.min(1, avgCorr / 0.65) * 0.45)
  );

  let status = 'negligible';
  let summary;
  if (maxResidualMs > cfg.maxResidualSpreadMs) {
    status = 'inconsistent';
    summary = `Inconsistent multi-window offsets (max residual ${maxResidualMs.toFixed(1)} ms > ${cfg.maxResidualSpreadMs} ms). Review alignment manually.`;
  } else if (Math.abs(driftMs) >= cfg.significantDriftMs || Math.abs(driftPpm) >= cfg.significantDriftPpm) {
    status = 'drift_detected';
    summary = `Audio drift detected: ${driftMs >= 0 ? '+' : ''}${driftMs.toFixed(1)} ms over ${spanSec.toFixed(0)}s (${driftPpm.toFixed(1)} ppm). Review long-form sync.`;
  } else {
    summary = `Consistent alignment across ${n} windows (${spanSec.toFixed(0)}s span): drift ${driftMs >= 0 ? '+' : ''}${driftMs.toFixed(2)} ms (${driftPpm.toFixed(2)} ppm), max residual ${maxResidualMs.toFixed(2)} ms.`;
  }

  return {
    status,
    measuredSpanSeconds: roundOffset(spanSec),
    windowCount: windowResults.length,
    reliableWindowCount: reliable.length,
    driftMs: Number(driftMs.toFixed(2)),
    driftPpm: Number(driftPpm.toFixed(2)),
    maxResidualMs: Number(maxResidualMs.toFixed(2)),
    confidence,
    startOffsetSeconds: startOffset,
    endOffsetSeconds: endOffset,
    windows: windowResults,
    summary
  };
}

/**
 * Pure-JS normalized FFT cross-correlation on 100 Hz onset/energy envelopes.
 * Exported for direct unit testing with synthetic shifted signals.
 */
export function correlateEnvelopes(refEnv, targetEnv) {
  const rate = refEnv.envelopeRate;
  const a = normalizeZeroMean(toOnsetEnvelope(refEnv.envelope));
  const b = normalizeZeroMean(toOnsetEnvelope(targetEnv.envelope));

  const corrLen = nextPowerOfTwo(a.length + b.length);
  const { lagSamples, correlation, zScore } = fftNormalizedCrossCorrelation(a, b, corrLen);
  return {
    offsetSeconds: lagSamples / rate,
    lagSamples,
    correlation,
    zScore
  };
}

/**
 * Pure-JS fine waveform FFT cross-correlation between two mono PCM windows.
 * `refWindowStart` and `targetWindowStart` are start times (seconds) within each stream.
 */
export function correlatePcmWindows(
  refPcm,
  targetPcm,
  refWindowStart = 0,
  targetWindowStart = 0,
  { expectedOffsetSeconds = null, maxDeltaSeconds = null } = {}
) {
  const rate = refPcm.sampleRate;
  const a = normalizeZeroMean(refPcm.samples);
  const b = normalizeZeroMean(targetPcm.samples);
  const corrLen = nextPowerOfTwo(a.length + b.length);
  let lagRange = null;
  if (
    expectedOffsetSeconds != null &&
    Number.isFinite(expectedOffsetSeconds) &&
    maxDeltaSeconds != null &&
    Number.isFinite(maxDeltaSeconds) &&
    maxDeltaSeconds > 0
  ) {
    const centerLag = (expectedOffsetSeconds - refWindowStart + targetWindowStart) * rate;
    const halfSpan = Math.ceil(maxDeltaSeconds * rate);
    lagRange = {
      minLag: Math.floor(centerLag - halfSpan),
      maxLag: Math.ceil(centerLag + halfSpan)
    };
  }
  const { lagSamples, correlation, zScore } = fftNormalizedCrossCorrelation(a, b, corrLen, {
    allowInvertedPolarity: true,
    lagRange
  });
  // Peak lag means target[0] aligns with ref[lagSamples]
  // i.e. (targetWindowStart + 0) + offsetSeconds = (refWindowStart + lagSamples / rate)
  const offsetSeconds = refWindowStart + lagSamples / rate - targetWindowStart;
  return {
    offsetSeconds,
    lagSamples,
    correlation,
    zScore
  };
}

function toOnsetEnvelope(raw) {
  // Gain-invariant log-compressed positive energy delta highlights speech
  // syllables & transients and suppresses constant room tone / noise floor
  // regardless of microphone gain (quiet USB interface vs loud phone mic).
  let peak = 0;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (v > peak) peak = v;
  }
  const scale = peak > 0 ? 15 / peak : 100;
  const out = new Float64Array(raw.length);
  let prev = 0;
  for (let i = 0; i < raw.length; i++) {
    const val = Math.log1p(Math.max(0, raw[i]) * scale);
    const diff = val - prev;
    out[i] = diff > 0 ? diff : diff * 0.15;
    prev = val;
  }
  return out;
}

function normalizeZeroMean(arr) {
  const out = new Float64Array(arr.length);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  const mean = arr.length ? sum / arr.length : 0;
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] - mean;
  return out;
}

function fftNormalizedCrossCorrelation(a, b, n, { allowInvertedPolarity = false, lagRange = null } = {}) {
  const reA = new Float64Array(n);
  const imA = new Float64Array(n);
  const reB = new Float64Array(n);
  const imB = new Float64Array(n);

  let normA = 0;
  for (let i = 0; i < a.length; i++) {
    reA[i] = a[i];
    normA += a[i] * a[i];
  }
  let normB = 0;
  for (let i = 0; i < b.length; i++) {
    reB[i] = b[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA * normB) || 1;

  fft(reA, imA, false);
  fft(reB, imB, false);

  // Multiply A * conj(B)
  const reC = new Float64Array(n);
  const imC = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    reC[i] = reA[i] * reB[i] + imA[i] * imB[i];
    imC[i] = imA[i] * reB[i] - reA[i] * imB[i];
  }
  fft(reC, imC, true);

  // Evaluate lags in valid overlap range: [-(b.length - 1), a.length - 1]
  // Require at least 15% of the shorter signal overlapping to reject edge spikes.
  const minOverlap = Math.max(10, Math.floor(Math.min(a.length, b.length) * 0.15));
  let minLag = -b.length + minOverlap;
  let maxLag = a.length - minOverlap;
  if (lagRange) {
    const boundedMin = Math.max(minLag, lagRange.minLag);
    const boundedMax = Math.min(maxLag, lagRange.maxLag);
    if (boundedMin <= boundedMax) {
      minLag = boundedMin;
      maxLag = boundedMax;
    }
  }

  let bestLag = 0;
  let bestVal = -Infinity;
  let bestRaw = 0;

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    const idx = lag >= 0 ? lag : n + lag;
    const val = reC[idx] / denom;
    const score = allowInvertedPolarity ? Math.abs(val) : val;
    if (score > bestVal) {
      bestVal = score;
      bestRaw = val;
      bestLag = lag;
    }
    sum += score;
    sumSq += score * score;
    count++;
  }

  const mean = count ? sum / count : 0;
  const variance = count ? Math.max(0, sumSq / count - mean * mean) : 0;
  const std = Math.sqrt(variance) || 1e-9;
  const zScore = (bestVal - mean) / std;

  return {
    lagSamples: bestLag,
    correlation: bestRaw,
    zScore: Number.isFinite(zScore) ? zScore : 0
  };
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT.
 */
function fft(re, im, inverse) {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function pickLoudestRegion(env, startSec, endSec, windowSec) {
  const rate = env.envelopeRate;
  const startIdx = Math.max(0, Math.floor(startSec * rate));
  const endIdx = Math.min(env.envelope.length, Math.floor(endSec * rate));
  const winLen = Math.max(1, Math.floor(windowSec * rate));
  if (endIdx - startIdx <= winLen) return (startSec + endSec) / 2;

  let energy = 0;
  for (let i = startIdx; i < startIdx + winLen; i++) energy += env.envelope[i];
  let bestEnergy = energy;
  let bestStart = startIdx;

  for (let i = startIdx + winLen; i < endIdx; i++) {
    energy += env.envelope[i] - env.envelope[i - winLen];
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestStart = i - winLen + 1;
    }
  }
  return (bestStart + winLen / 2) / rate;
}

function computeWaveformConfidence({ coarse, fine }) {
  const z = fine && fine.zScore >= 5 ? fine.zScore : coarse.zScore;
  const r = fine && fine.zScore >= 5 ? Math.max(Math.abs(fine.correlation), coarse.correlation) : coarse.correlation;
  const zScoreNorm = Math.min(1, Math.max(0, (z - 2.5) / 14));
  const rNorm = Math.min(1, Math.max(0, r / 0.65));
  return Math.min(0.99, Math.max(0, zScoreNorm * 0.68 + rNorm * 0.32));
}

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Extracts a compact 100 Hz RMS energy envelope using FFmpeg streaming pipe.
 * Memory stays tiny even for multi-hour recordings.
 */
export function extractAudioEnvelope(filePath, streamIndex, { sampleRate = 8000, hopMs = 10, timeoutMs = 120_000 } = {}) {
  const samplesPerHop = Math.max(1, Math.round((sampleRate * hopMs) / 1000));
  const envelopeRate = 1000 / hopMs;

  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-v', 'error',
        '-i', filePath,
        '-map', `0:${streamIndex}`,
        '-vn',
        '-af', 'highpass=f=180,lowpass=f=3500',
        '-ac', '1',
        '-ar', String(sampleRate),
        '-f', 's16le',
        'pipe:1'
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const envelope = [];
    let hopSumSq = 0;
    let hopCount = 0;
    let totalSamples = 0;
    let leftoverByte = null;
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Audio envelope extraction timed out after ${timeoutMs / 1000}s.`));
      }
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      let buf = chunk;
      if (leftoverByte !== null) {
        buf = Buffer.concat([Buffer.from([leftoverByte]), chunk]);
        leftoverByte = null;
      }
      if (buf.length % 2 === 1) {
        leftoverByte = buf[buf.length - 1];
        buf = buf.subarray(0, buf.length - 1);
      }
      for (let i = 0; i < buf.length; i += 2) {
        const sample = buf.readInt16LE(i) / 32768;
        hopSumSq += sample * sample;
        hopCount++;
        totalSamples++;
        if (hopCount >= samplesPerHop) {
          envelope.push(Math.sqrt(hopSumSq / hopCount));
          hopSumSq = 0;
          hopCount = 0;
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr += chunk.slice(0, 8192);
    });

    child.on('error', err => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Unable to start ffmpeg: ${err.message}`));
      }
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}`));
      }
      if (hopCount > 0) {
        envelope.push(Math.sqrt(hopSumSq / hopCount));
      }
      resolve({
        envelope: Float32Array.from(envelope),
        envelopeRate,
        durationSeconds: totalSamples / sampleRate
      });
    });
  });
}

/**
 * Extracts a short bandpass-filtered mono PCM window for fine waveform refinement.
 */
export function extractAudioWindowPcm(filePath, streamIndex, startSeconds, durationSeconds, { sampleRate = 8000, timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-v', 'error',
        '-ss', String(Math.max(0, startSeconds)),
        '-t', String(Math.max(0.5, durationSeconds)),
        '-i', filePath,
        '-map', `0:${streamIndex}`,
        '-vn',
        '-af', 'highpass=f=180,lowpass=f=3500',
        '-ac', '1',
        '-ar', String(sampleRate),
        '-f', 's16le',
        'pipe:1'
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const chunks = [];
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Audio window extraction timed out after ${timeoutMs / 1000}s.`));
      }
    }, timeoutMs);

    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk.slice(0, 4096); });
    child.on('error', err => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Unable to start ffmpeg: ${err.message}`));
      }
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}`));
      }
      const raw = Buffer.concat(chunks);
      const count = Math.floor(raw.length / 2);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        samples[i] = raw.readInt16LE(i * 2) / 32768;
      }
      resolve({ samples, sampleRate });
    });
  });
}

/**
 * Reads container creation_time, encoder, timecode, and stream start_time tags via FFprobe.
 */
export function probeSyncMetadata(filePath, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=start_time,duration:format_tags=creation_time,encoder,timecode:stream=index,codec_type,start_time,duration,avg_frame_rate:stream_tags=creation_time,timecode',
        '-of', 'json',
        filePath
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`FFprobe metadata read timed out after ${timeoutMs / 1000}s.`));
      }
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk.slice(0, 4096); });
    child.on('error', err => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `FFprobe exited with code ${code}`));
      try {
        const parsed = JSON.parse(stdout);
        const fmtTags = parsed.format?.tags ?? {};
        const streams = parsed.streams ?? [];
        const videoStream = streams.find(s => s.codec_type === 'video');
        const creationTimeIso =
          fmtTags.creation_time ??
          streams.find(s => s.tags?.creation_time)?.tags?.creation_time ??
          null;
        const parsedMs = creationTimeIso ? Date.parse(creationTimeIso) : NaN;
        const timecode =
          fmtTags.timecode ??
          streams.find(s => s.tags?.timecode)?.tags?.timecode ??
          null;
        const encoder = fmtTags.encoder ?? '';
        const encoderFamily = encoder
          ? encoder.split(/[\s/]+/)[0].toLowerCase()
          : null;
        const fps = parseFrameRate(videoStream?.avg_frame_rate);
        const streamStartTimes = {};
        for (const s of streams) {
          const val = Number(s.start_time);
          if (Number.isFinite(val)) streamStartTimes[s.index] = val;
        }
        resolve({
          creationTimeIso,
          creationTimeMs: Number.isFinite(parsedMs) ? parsedMs : null,
          timecode,
          encoderFamily,
          encoder: encoder || null,
          fps,
          streamStartTimes
        });
      } catch {
        reject(new Error('Invalid JSON from FFprobe sync metadata inspection.'));
      }
    });
  });
}

function parseTimecodeSeconds(tc, fps) {
  if (!tc || typeof tc !== 'string') return null;
  const match = tc.trim().match(/^(\d{2}):(\d{2}):(\d{2})[:;](\d{2})$/);
  if (!match) return null;
  const [, hh, mm, ss, ff] = match;
  const rate = fps && fps > 0 ? fps : 30;
  return Number(hh) * 3600 + Number(mm) * 60 + Number(ss) + Number(ff) / rate;
}

function parseFrameRate(raw) {
  if (!raw || raw === '0/0') return null;
  const parts = String(raw).split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return num / den;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function computeStartTimeDelta(targetEntry, anchorEntry, fileMeta) {
  const targetStart =
    fileMeta?.streamStartTimes?.[targetEntry.stream.streamIndex] ??
    targetEntry.stream.startTimeSeconds ??
    0;
  const anchorStart =
    fileMeta?.streamStartTimes?.[anchorEntry.stream.streamIndex] ??
    anchorEntry.stream.startTimeSeconds ??
    0;
  return targetStart - anchorStart;
}

function makeReferenceResult(entry, ref, now = new Date().toISOString()) {
  return {
    streamId: entry.stream.id,
    mediaId: entry.media.id,
    mediaName: entry.media.name,
    streamIndex: entry.stream.streamIndex,
    type: entry.stream.type,
    referenceStreamId: ref.stream.id,
    offsetSeconds: 0,
    status: SYNC_STATUS.REFERENCE,
    confidence: 1,
    method: SYNC_METHOD.REFERENCE,
    manual: false,
    warnings: [],
    evidence: { selectionMode: ref.mode },
    updatedAt: now
  };
}

export function createEmptySyncState(ref = null) {
  return {
    version: 1,
    status: 'idle',
    referenceStreamId: ref?.stream.id ?? null,
    referenceSourceName: ref?.media.name ?? null,
    referenceStreamIndex: ref?.stream.streamIndex ?? null,
    referenceMode: ref?.mode ?? null,
    lastRunAt: null,
    stale: false,
    staleReason: null,
    timelineDurationSeconds: 0,
    preservedManualCount: 0,
    results: {}
  };
}

function updateSyncTimelineBounds(project) {
  const sync = project.sync;
  if (!sync?.results) return;
  const entries = collectActiveEligibleStreams(project);
  let maxEnd = 0;
  let minStart = 0;
  for (const e of entries) {
    const r = sync.results[e.stream.id];
    if (!r || typeof r.offsetSeconds !== 'number') continue;
    const dur = e.stream.durationSeconds ?? e.media.durationSeconds ?? 0;
    minStart = Math.min(minStart, r.offsetSeconds);
    maxEnd = Math.max(maxEnd, r.offsetSeconds + dur);
  }
  sync.timelineStartSeconds = roundOffset(minStart);
  sync.timelineDurationSeconds = roundOffset(Math.max(0, maxEnd - minStart));
}

function collectActiveEligibleStreams(project) {
  return (project?.media ?? []).flatMap(media =>
    (media.streams ?? [])
      .filter(stream => stream.enabled !== false && (stream.type === 'audio' || stream.type === 'video'))
      .map(stream => ({ media, stream }))
  );
}

function roundOffset(n) {
  return Math.round(n * 1000) / 1000;
}

function roundConfidence(n) {
  return Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000;
}

function roundCorrelation(n) {
  return Math.round(Math.max(-1, Math.min(1, n)) * 1000) / 1000;
}

function formatSecondsBrief(sec) {
  const abs = Math.abs(sec);
  if (abs >= 60) {
    const m = Math.floor(abs / 60);
    const s = Math.round(abs % 60);
    return `${m}m ${s}s`;
  }
  return `${abs.toFixed(1)}s`;
}
