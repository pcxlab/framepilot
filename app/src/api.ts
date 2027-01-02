import type {
  AgentPlan,
  AuditLogResponse,
  CaptionCollision,
  CaptionCue,
  CaptionStyle,
  EdlDocument,
  EdlOverrides,
  EffectiveSyncReference,
  EngineRecommendation,
  ExecutionJobRecord,
  ExecutionPlan,
  ExecutionValidationReport,
  FeatureRegistryEntry,
  FeatureRegistryResponse,
  GraphicItem,
  QaReport,
  GraphicPreviewResponse,
  GraphicSuggestResponse,
  HealthStatus,
  IntelligenceDocument,
  IntelligenceJobStatus,
  LocalImportResponse,
  LocalPickResponse,
  Media,
  MediaAvailabilityResponse,
  MediaDeletePreviewResponse,
  MediaDeleteResponse,
  MediaImportMode,
  MediaRelinkResponse,
  MediaUnlinkResponse,
  Project,
  ProjectArchiveResponse,
  ProjectDeletePreviewResponse,
  ProjectDeleteResponse,
  ProjectSummary,
  ProposedEdlDocument,
  RecommendationListResponse,
  RecommendationStatusResponse,
  RenderJobStatus,
  RenderOptions,
  SemanticAnalysisResponse,
  SemanticCancelResponse,
  SemanticRunResponse,
  SemanticStatusResponse,
  StorageDuplicatesResponse,
  StorageMediaReferencesResponse,
  StorageSummaryResponse,
  StreamPatch,
  StreamUpdateResponse,
  SyncState
} from './types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(response.ok ? 'Invalid JSON response from local server.' : text);
    }
  }
  if (!response.ok) {
    const errMsg =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `Request failed (${response.status})`;
    const errCode =
      data && typeof data === 'object' && 'code' in data && typeof (data as { code: unknown }).code === 'string'
        ? (data as { code: string }).code
        : undefined;
    const err = new Error(errMsg) as Error & { code?: string; statusCode?: number };
    if (errCode) err.code = errCode;
    err.statusCode = response.status;
    throw err;
  }
  return data as T;
}

export const api = {
  getHealth: () => request<HealthStatus>('/api/health'),

  getProject: () => request<Project>('/api/project'),

  getProjects: () => request<{ projects: ProjectSummary[]; activeProjectId: string }>('/api/projects'),

  createProject: (payload: { name: string; description?: string }) =>
    request<Project>('/api/project', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  updateProject: (payload: {
    name?: string;
    description?: string;
    agentState?: {
      instruction?: string;
      answers?: Record<string, string>;
      approvals?: Record<string, 'approved' | 'rejected'>;
    };
  }) =>
    request<Project>('/api/project', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  openProject: (projectId: string) =>
    request<Project>(`/api/projects/${encodeURIComponent(projectId)}/open`, {
      method: 'POST'
    }),

  archiveProject: (projectId: string, reason?: string) =>
    request<ProjectArchiveResponse>(`/api/projects/${encodeURIComponent(projectId)}/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reason ? { reason } : {})
    }),

  restoreProject: (projectId: string) =>
    request<ProjectArchiveResponse>(`/api/projects/${encodeURIComponent(projectId)}/restore`, {
      method: 'POST'
    }),

  previewDeleteProject: (projectId: string) =>
    request<ProjectDeletePreviewResponse>(`/api/projects/${encodeURIComponent(projectId)}/delete-preview`, {
      method: 'POST'
    }),

  deleteProject: (projectId: string, confirmationToken: string) =>
    request<ProjectDeleteResponse>(`/api/projects/${encodeURIComponent(projectId)}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmationToken })
    }),

  uploadMedia: (
    file: File,
    options: {
      onProgress?: (loadedBytes: number, totalBytes: number, phase: 'uploading' | 'probing') => void;
      signal?: AbortSignal;
    } = {}
  ) =>
    new Promise<Media>((resolve, reject) => {
      const { onProgress, signal } = options;
      if (signal?.aborted) {
        reject(new DOMException('Upload cancelled.', 'AbortError'));
        return;
      }

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/media/upload', true);
      xhr.timeout = 0; // Allow multi-gigabyte local streaming transfers without timeout.
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name));
      xhr.setRequestHeader('x-file-size', String(file.size));

      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', handleAbort);
      };

      const handleAbort = () => {
        xhr.abort();
      };

      if (signal) {
        signal.addEventListener('abort', handleAbort, { once: true });
      }

      xhr.upload.onprogress = event => {
        const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
        const loaded = Math.min(event.loaded, total);
        onProgress?.(loaded, total, loaded >= total && total > 0 ? 'probing' : 'uploading');
      };

      xhr.upload.onload = () => {
        onProgress?.(file.size, file.size, 'probing');
      };

      xhr.onload = () => {
        cleanup();
        const text = xhr.responseText ?? '';
        let data: unknown = null;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            if (xhr.status >= 200 && xhr.status < 300) {
              reject(new Error('Invalid JSON response from local server.'));
              return;
            }
          }
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data as Media);
          return;
        }
        const errMsg =
          data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
            ? (data as { error: string }).error
            : text || `Upload failed (${xhr.status})`;
        reject(new Error(errMsg));
      };

      xhr.onerror = () => {
        cleanup();
        reject(new Error('Network error while uploading media. Ensure the local FramePilot engine is running.'));
      };

      xhr.onabort = () => {
        cleanup();
        reject(new DOMException('Upload cancelled.', 'AbortError'));
      };

      xhr.ontimeout = () => {
        cleanup();
        reject(new Error('Upload timed out before completing.'));
      };

      // Stream the File blob directly from disk instead of loading it into RAM with file.arrayBuffer().
      xhr.send(file);
    }),

  updateStream: (mediaId: string, streamId: string, patch: StreamPatch) =>
    request<StreamUpdateResponse>(
      `/api/media/${encodeURIComponent(mediaId)}/streams/${encodeURIComponent(streamId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch)
      }
    ),

  createPlan: (instruction?: string) =>
    request<AgentPlan>('/api/agent/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(instruction !== undefined ? { instruction } : {})
    }),

  getSync: () =>
    request<{ sync: SyncState; effectiveReference: EffectiveSyncReference | null }>('/api/sync'),

  runSync: (preserveManual = true) =>
    request<{ sync: SyncState; effectiveReference: EffectiveSyncReference | null }>('/api/sync/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preserveManual })
    }),

  updateSyncOffset: (streamId: string, payload: { offsetSeconds?: number; reset?: boolean; note?: string | null }) =>
    request<{ sync: SyncState; effectiveReference: EffectiveSyncReference | null }>(
      `/api/sync/streams/${encodeURIComponent(streamId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      }
    ),

  getEdl: () =>
    request<{ edl: EdlDocument | null }>('/api/edl'),

  generateEdl: (payload: { instruction?: string; overrides?: EdlOverrides; resetOverrides?: boolean } = {}) =>
    request<{ edl: EdlDocument }>('/api/edl/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  updateEdl: (overrides: EdlOverrides) =>
    request<{ edl: EdlDocument }>('/api/edl', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ overrides })
    }),

  decideEdlApproval: (payload: { decision: 'approved' | 'rejected'; version: number; edlHash: string; note?: string | null }) =>
    request<{ edl: EdlDocument }>('/api/edl/approval', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  getRenderStatus: () =>
    request<{ activeRender: RenderJobStatus | null; defaults: Required<RenderOptions> }>('/api/render/status'),

  startRender: (options: RenderOptions = {}) =>
    request<{ job: RenderJobStatus }>('/api/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options)
    }),

  cancelRender: () =>
    request<{ activeRender: RenderJobStatus }>('/api/render/cancel', {
      method: 'POST'
    }),

  getExecutions: () =>
    request<{ projectId: string; activeJob: ExecutionJobRecord | null; jobs: ExecutionJobRecord[] }>('/api/executions'),

  previewExecutionPlan: (options: RenderOptions = {}) =>
    request<{ plan: ExecutionPlan }>('/api/executions/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options)
    }),

  startExecution: (options: RenderOptions = {}) =>
    request<{ job: ExecutionJobRecord }>('/api/executions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options)
    }),

  cancelExecution: (jobId: string) =>
    request<{ activeJob: ExecutionJobRecord }>(`/api/executions/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST'
    }),

  getExecutionValidation: (jobId: string) =>
    request<{ jobId: string; status: string; stage: string; validation: ExecutionValidationReport | null }>(
      `/api/executions/${encodeURIComponent(jobId)}/validation`
    ),

  getQaReports: () =>
    request<{ projectId: string; reports: QaReport[] }>('/api/qa'),

  getExecutionQa: (executionId: string) =>
    request<{ executionId: string; latest: QaReport | null; reports: QaReport[] }>(
      `/api/executions/${encodeURIComponent(executionId)}/qa`
    ),

  runQa: (executionId: string, samplingOptions: Record<string, unknown> = {}) =>
    request<{ report: QaReport }>('/api/qa/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionId, samplingOptions })
    }),

  decideQaApproval: (qaId: string, decision: 'approved' | 'rejected', note?: string | null) =>
    request<{ report: QaReport }>(`/api/qa/${encodeURIComponent(qaId)}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision, ...(note ? { note } : {}) })
    }),

  generateCaptions: (payload: { style?: Partial<CaptionStyle>; language?: string } = {}) =>
    request<{
      captions: CaptionCue[];
      unmappedCount: number;
      warnings: string[];
      collisions: CaptionCollision[];
    }>('/api/captions/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  validateCaptions: (captions: CaptionCue[], style?: Partial<CaptionStyle>) =>
    request<{
      valid: boolean;
      errors: string[];
      warnings: string[];
      normalized: CaptionCue[];
      collisions: CaptionCollision[];
    }>('/api/captions/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ captions, ...(style ? { style } : {}) })
    }),

  exportCaptions: (captions: CaptionCue[], format: 'srt' | 'vtt') =>
    request<{ format: 'srt' | 'vtt'; cueCount: number; content: string }>('/api/captions/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ captions, format })
    }),

  getAuditEvents: (limit = 40) =>
    request<AuditLogResponse>(`/api/audit?limit=${encodeURIComponent(String(limit))}`),

  getApprovalAudit: (limit = 40) =>
    request<AuditLogResponse>(`/api/audit/approvals?limit=${encodeURIComponent(String(limit))}`),

  reconcileExecutions: () =>
    request<{ projectId: string; reconciled: number; interruptedIds: string[]; corrupt: boolean; diagnostic: string | null }>(
      '/api/executions/reconcile',
      { method: 'POST' }
    ),

  suggestGraphics: () =>
    request<GraphicSuggestResponse>('/api/graphics/suggest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    }),

  previewGraphic: (graphic: GraphicItem, timelineSeconds?: number) =>
    request<GraphicPreviewResponse>('/api/graphics/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        typeof timelineSeconds === 'number' ? { graphic, timelineSeconds } : { graphic }
      )
    }),

  getIntelligence: () =>
    request<{ intelligence: IntelligenceDocument | null }>('/api/intelligence'),

  getIntelligenceStatus: () =>
    request<{
      activeJob: IntelligenceJobStatus | null;
      busyOtherProject?: boolean;
      modelAvailable: boolean;
      defaultModelFile: string;
    }>('/api/intelligence/status'),

  getFeatures: () =>
    request<FeatureRegistryResponse>('/api/features'),

  setFeatureEnabled: (
    featureId: 'silence-detection' | 'whisper-transcription' | 'visual-analysis',
    enabled: boolean
  ) =>
    request<FeatureRegistryResponse & { feature: FeatureRegistryEntry | null }>(
      `/api/features/${encodeURIComponent(featureId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled })
      }
    ),

  setSilenceDetectionEnabled: (enabled: boolean) =>
    request<FeatureRegistryResponse & { feature: FeatureRegistryEntry | null }>('/api/features/silence-detection', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled })
    }),

  runAudioIntelligence: (payload: Record<string, unknown> = {}) =>
    request<{ job: IntelligenceJobStatus }>('/api/intelligence/audio/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  runVisualIntelligence: (payload: Record<string, unknown> = {}) =>
    request<{ job: IntelligenceJobStatus }>('/api/intelligence/visual/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  cancelIntelligence: () =>
    request<{ activeJob: IntelligenceJobStatus }>('/api/intelligence/cancel', {
      method: 'POST'
    }),

  getSemanticStatus: () =>
    request<SemanticStatusResponse>('/api/intelligence/semantic/status'),

  getSemanticAnalysis: () =>
    request<SemanticAnalysisResponse>('/api/intelligence/semantic'),

  runSemanticAnalysis: (payload: { providerId?: string; timeoutMs?: number; analysisConfig?: Record<string, unknown> } = {}) =>
    request<SemanticRunResponse>('/api/intelligence/semantic/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  cancelSemanticAnalysis: () =>
    request<SemanticCancelResponse>('/api/intelligence/semantic/cancel', {
      method: 'POST'
    }),

  getRecommendStatus: () =>
    request<RecommendationStatusResponse>('/api/intelligence/recommend/status'),

  getRecommendations: () =>
    request<RecommendationListResponse>('/api/intelligence/recommendations'),

  runRecommendationEngine: () =>
    request<RecommendationListResponse>('/api/intelligence/recommend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ useEngine: true })
    }),

  updateRecommendationStatus: (
    recId: string,
    payload: { status: 'pending' | 'reviewed' | 'dismissed'; note?: string | null }
  ) =>
    request<{ projectId: string; recommendation: EngineRecommendation; updatedAt: string }>(
      `/api/intelligence/recommendations/${encodeURIComponent(recId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      }
    ),

  proposeFromRecommendations: (approvedRecommendationIds: string[], recommendations?: EngineRecommendation[]) =>
    request<{ proposal: ProposedEdlDocument; deduplicated?: boolean }>('/api/intelligence/recommendations/propose', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvedRecommendationIds, ...(recommendations ? { recommendations } : {}) })
    }),

  getProposals: () =>
    request<{ proposals: ProposedEdlDocument[] }>('/api/edl/proposals'),

  approveProposal: (
    proposalId: string,
    payload: { decision: 'approved' | 'rejected'; baseEdlHash: string; baseEdlVersion?: number | null; note?: string | null }
  ) =>
    request<{ proposal: ProposedEdlDocument }>(`/api/edl/proposals/${encodeURIComponent(proposalId)}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  applyProposal: (proposalId: string) =>
    request<{ edl: EdlDocument; proposal: ProposedEdlDocument }>(`/api/edl/proposals/${encodeURIComponent(proposalId)}/apply`, {
      method: 'POST'
    }),

  getStorageSummary: () => request<StorageSummaryResponse>('/api/storage/summary'),

  getStorageMediaReferences: () => request<StorageMediaReferencesResponse>('/api/storage/media-references'),

  getStorageDuplicates: () => request<StorageDuplicatesResponse>('/api/storage/duplicates'),

  pickLocalMediaFiles: (options?: { multiselect?: boolean }) =>
    request<LocalPickResponse>('/api/media/pick-local', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ multiselect: options?.multiselect ?? true })
    }),

  importLocalMedia: (payload: {
    mode: MediaImportMode;
    filePaths: string[];
    targetProjectId?: string;
  }) =>
    request<LocalImportResponse>('/api/media/import-local', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  getMediaAvailability: () =>
    request<MediaAvailabilityResponse>('/api/media/availability'),

  relinkMedia: (
    mediaId: string,
    payload: {
      filePath: string;
      confirmExternalTransition?: boolean;
      targetProjectId?: string;
    }
  ) =>
    request<MediaRelinkResponse>(`/api/media/${encodeURIComponent(mediaId)}/relink`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),

  unlinkMedia: (projectId: string, mediaId: string) =>
    request<MediaUnlinkResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/unlink`,
      { method: 'POST' }
    ),

  previewDeleteMedia: (projectId: string, mediaId: string) =>
    request<MediaDeletePreviewResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/delete-preview`,
      { method: 'POST' }
    ),

  deleteMedia: (projectId: string, mediaId: string, confirmationToken: string) =>
    request<MediaDeleteResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/delete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmationToken })
      }
    )
};
