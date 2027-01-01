import type {
  AgentPlan,
  EdlDocument,
  EdlOverrides,
  EffectiveSyncReference,
  GraphicItem,
  GraphicPreviewResponse,
  GraphicSuggestResponse,
  HealthStatus,
  Media,
  Project,
  ProjectSummary,
  RenderJobStatus,
  RenderOptions,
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
    throw new Error(errMsg);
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
    })
};
