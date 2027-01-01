import fs from 'node:fs/promises';
import path from 'node:path';
import { classifySyncVerification } from './sync.mjs';
import { atomicWriteJson } from './process-utils.mjs';

export const INTELLIGENCE_SCHEMA_VERSION = '1.0.0';

export function intelligenceFilePath(workspaceDir, projectId) {
  return path.join(workspaceDir, projectId, 'intelligence.json');
}

/**
 * Builds sync projection metadata from the current project sync state WITHOUT modifying sync records.
 */
export function extractStreamSyncMapping(project, streamId) {
  const syncState = project?.sync;
  const res = streamId ? syncState?.results?.[streamId] ?? null : null;
  if (!res || typeof res.offsetSeconds !== 'number' || !Number.isFinite(res.offsetSeconds)) {
    return {
      aligned: false,
      offsetSeconds: null,
      status: res?.status ?? 'missing',
      verificationState: classifySyncVerification(res),
      manual: Boolean(res?.manual),
      confidence: res?.confidence ?? 0,
      referenceStreamId: syncState?.referenceStreamId ?? null,
      note: 'No verified synchronization offset saved; timeline timestamps remain null until synchronized.'
    };
  }
  return {
    aligned: true,
    offsetSeconds: res.offsetSeconds,
    status: res.status,
    verificationState: classifySyncVerification(res),
    manual: Boolean(res.manual),
    confidence: res.confidence ?? 0,
    referenceStreamId: res.referenceStreamId ?? syncState?.referenceStreamId ?? null,
    note:
      classifySyncVerification(res) === 'manual_unverified'
        ? 'Timeline timestamps projected from a manually entered, unverified offset.'
        : null
  };
}

export async function saveProjectIntelligence(workspaceDir, projectId, data) {
  const dir = path.join(workspaceDir, projectId);
  await fs.mkdir(dir, { recursive: true });
  const fp = intelligenceFilePath(workspaceDir, projectId);
  // Preserve visualAnalysis when audio-only writers save without passing it
  let payload = data;
  if (data && !Object.prototype.hasOwnProperty.call(data, 'visualAnalysis')) {
    try {
      const existing = JSON.parse(await fs.readFile(fp, 'utf8'));
      if (existing?.visualAnalysis !== undefined) {
        payload = { ...data, visualAnalysis: existing.visualAnalysis };
      }
    } catch {
      // No existing sidecar yet
    }
  }
  await atomicWriteJson(fp, payload);
  return payload;
}
