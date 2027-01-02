import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import type {
  AgentPlan,
  EdlDocument,
  EdlOverrides,
  EffectiveSyncReference,
  HealthStatus,
  MediaAvailabilityItem,
  Project,
  ProjectSummary,
  RenderJobStatus,
  RenderOptions,
  StreamPatch,
  SyncState,
  UploadProgressState,
  WorkspaceView
} from './types';
import { computeInventoryStats } from './format';
import { Sidebar } from './components/Sidebar';
import { PageHeader } from './components/PageHeader';
import { ProjectsView } from './components/ProjectsView';
import { AgentCenter } from './components/AgentCenter';
import { MediaInventoryPanel } from './components/MediaInventoryPanel';
import { SynchronizationView } from './components/SynchronizationView';
import { EdlView } from './components/EdlView';
import { IntelligenceView } from './components/IntelligenceView';
import { DeliverablesView } from './components/DeliverablesView';
import { AlertIcon, CheckIcon } from './components/Icons';
import type {
  EditingIntelligenceFocusTarget,
  EdlRangeFocusTarget,
  IntelTabKey
} from './intelligencePresentation';

const SIDEBAR_COLLAPSED_KEY = 'framepilot.sidebarCollapsed';

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

export default function App() {
  const [view, setView] = useState<WorkspaceView>('workspace');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readSidebarCollapsed);
  const [project, setProject] = useState<Project | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [plan, setPlan] = useState<AgentPlan | null>(null);
  const [sync, setSync] = useState<SyncState | null>(null);
  const [edl, setEdl] = useState<EdlDocument | null>(null);
  const [effectiveReference, setEffectiveReference] = useState<EffectiveSyncReference | null>(null);
  const [syncRunning, setSyncRunning] = useState(false);
  const [renderJob, setRenderJob] = useState<RenderJobStatus | null>(null);
  const [startingRender, setStartingRender] = useState(false);
  const [lastIntelTab, setLastIntelTab] = useState<IntelTabKey>('overview');
  const [intelFocus, setIntelFocus] = useState<EditingIntelligenceFocusTarget | null>(null);
  const [edlFocus, setEdlFocus] = useState<EdlRangeFocusTarget | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  const renderPollFailuresRef = useRef(0);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [availabilityByMediaId, setAvailabilityByMediaId] = useState<Record<string, MediaAvailabilityItem>>({});
  const [uploadState, setUploadState] = useState<UploadProgressState | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [toast, setToast] = useState<{ kind: 'info' | 'ok' | 'error'; text: string } | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');

  const showToast = useCallback((text: string, kind: 'info' | 'ok' | 'error' = 'info') => {
    setToast({ kind, text });
  }, []);

  const refreshProjectsList = useCallback(async () => {
    try {
      const data = await api.getProjects();
      setProjects(data.projects);
    } catch {
      // Non-fatal; active project remains usable
    }
  }, []);

  const refreshSync = useCallback(async () => {
    try {
      const [syncData, edlData] = await Promise.all([api.getSync(), api.getEdl()]);
      setSync(syncData.sync);
      setEffectiveReference(syncData.effectiveReference);
      setEdl(edlData.edl);
    } catch {
      // Non-fatal
    }
  }, []);

  const refreshAvailability = useCallback(async () => {
    try {
      const data = await api.getMediaAvailability();
      const map: Record<string, MediaAvailabilityItem> = {};
      for (const item of data.items) {
        if (item.mediaId) map[item.mediaId] = item;
      }
      setAvailabilityByMediaId(map);
    } catch {
      // Non-fatal; older servers may not expose /api/media/availability
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      try {
        const [proj, projList, healthData, syncData, edlData, renderData] = await Promise.all([
          api.getProject(),
          api.getProjects(),
          api.getHealth(),
          api.getSync(),
          api.getEdl(),
          api.getRenderStatus().catch(() => ({ activeRender: null, defaults: null }))
        ]);
        if (cancelled) return;
        setProject(proj);
        activeProjectIdRef.current = proj.id;
        setPlan(proj.agentState?.lastPlan ?? null);
        setSync(syncData.sync);
        setEffectiveReference(syncData.effectiveReference);
        setEdl(edlData.edl);
        setRenderJob(renderData.activeRender);
        setProjects(projList.projects);
        setHealth(healthData);
        setDraftName(proj.name);
        void refreshAvailability();
        if (!healthData.ffprobe) {
          showToast('ffprobe was not detected on PATH. Media inspection requires FFmpeg/FFprobe.', 'error');
        }
      } catch (err) {
        if (!cancelled) {
          showToast((err as Error).message || 'Could not reach local FramePilot API.', 'error');
        }
      }
    }
    void boot();
    return () => { cancelled = true; };
  }, [showToast]);

  const stats = useMemo(() => computeInventoryStats(project), [project]);
  const needsAttention = Boolean(
    stats.sources > 0 &&
      (!stats.classificationReady || plan?.approvals?.some(a => a.status === 'pending' && a.canAct))
  );

  async function handleCreateProject(name: string, description: string) {
    setBusy(true);
    try {
      const created = await api.createProject({ name, description });
      activeProjectIdRef.current = created.id;
      setRenderJob(null);
      setProject(created);
      setPlan(null);
      setSync(created.sync ?? null);
      setEdl(null);
      setEffectiveReference(null);
      setLastIntelTab('overview');
      setIntelFocus(null);
      setEdlFocus(null);
      setDraftName(created.name);
      await Promise.all([refreshProjectsList(), refreshSync(), refreshAvailability()]);
      setView('workspace');
      showToast(`Created project “${created.name}”.`, 'ok');
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenProject(projectId: string) {
    setBusy(true);
    try {
      const loaded = await api.openProject(projectId);
      activeProjectIdRef.current = loaded.id;
      setRenderJob(null);
      setProject(loaded);
      setPlan(loaded.agentState?.lastPlan ?? null);
      setLastIntelTab('overview');
      setIntelFocus(null);
      setEdlFocus(null);
      setDraftName(loaded.name);
      await Promise.all([refreshProjectsList(), refreshSync(), refreshAvailability()]);
      setView('workspace');
      showToast(`Opened “${loaded.name}”.`, 'ok');
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleArchiveProject(projectId: string): Promise<{ ok: boolean; error?: string }> {
    setBusy(true);
    try {
      const res = await api.archiveProject(projectId);
      await refreshProjectsList();
      showToast(res.alreadyArchived ? 'Project is already archived.' : 'Project archived. All files and history retained.', 'ok');
      return { ok: true };
    } catch (err) {
      const msg = (err as Error).message;
      showToast(msg, 'error');
      return { ok: false, error: msg };
    } finally {
      setBusy(false);
    }
  }

  async function handleRestoreProject(projectId: string): Promise<{ ok: boolean; error?: string }> {
    setBusy(true);
    try {
      const res = await api.restoreProject(projectId);
      await refreshProjectsList();
      showToast(res.alreadyActive ? 'Project is already active.' : 'Project restored to active list.', 'ok');
      return { ok: true };
    } catch (err) {
      const msg = (err as Error).message;
      showToast(msg, 'error');
      return { ok: false, error: msg };
    } finally {
      setBusy(false);
    }
  }

  async function handlePreviewDeleteProject(projectId: string) {
    try {
      return await api.previewDeleteProject(projectId);
    } catch (err) {
      showToast((err as Error).message, 'error');
      return null;
    }
  }

  async function handleConfirmDeleteProject(
    projectId: string,
    confirmationToken: string
  ): Promise<{ ok: boolean; error?: string }> {
    setBusy(true);
    try {
      const res = await api.deleteProject(projectId, confirmationToken);
      await refreshProjectsList();
      showToast(
        `Deleted project “${res.projectName}” (${res.deletedFileCount} file${res.deletedFileCount === 1 ? '' : 's'} removed).`,
        res.quarantinedForCleanup ? 'info' : 'ok'
      );
      return { ok: true };
    } catch (err) {
      const msg = (err as Error).message;
      showToast(msg, 'error');
      return { ok: false, error: msg };
    } finally {
      setBusy(false);
    }
  }

  async function handleRenameProject() {
    if (!project) return;
    const trimmed = draftName.trim();
    setEditingName(false);
    if (!trimmed || trimmed === project.name) {
      setDraftName(project.name);
      return;
    }
    try {
      const updated = await api.updateProject({ name: trimmed });
      setProject(updated);
      setDraftName(updated.name);
      await Promise.all([refreshProjectsList(), refreshSync(), refreshAvailability()]);
      showToast(`Renamed project to “${updated.name}”.`, 'ok');
    } catch (err) {
      setDraftName(project.name);
      showToast((err as Error).message, 'error');
    }
  }

  function handleCancelUpload() {
    uploadAbortRef.current?.abort();
  }

  function handleNotifyReferenceDropBlocked() {
    showToast(
      'Browser drag-and-drop does not provide original file paths. Click Import media to reference originals without copying, or switch to Copy into project.',
      'info'
    );
  }

  async function handlePickRelinkFile() {
    try {
      const picked = await api.pickLocalMediaFiles({ multiselect: false });
      if (picked.cancelled || picked.files.length === 0) {
        showToast('Relink cancelled. Media record unchanged.', 'info');
        return null;
      }
      return {
        filePath: picked.files[0].path,
        name: picked.files[0].name,
        targetProjectId: picked.targetProjectId
      };
    } catch (err) {
      showToast((err as Error).message, 'error');
      return null;
    }
  }

  async function handleConfirmRelink(
    mediaId: string,
    payload: { filePath: string; confirmExternalTransition?: boolean; targetProjectId?: string }
  ): Promise<{ ok: boolean; needsExternalConfirm?: boolean; message?: string }> {
    setBusy(true);
    try {
      const res = await api.relinkMedia(mediaId, payload);
      setProject(current =>
        current
          ? {
              ...current,
              media: current.media.map(m => (m.id === mediaId ? res.media : m))
            }
          : current
      );
      setAvailabilityByMediaId(cur => ({ ...cur, [mediaId]: res.availability }));
      showToast(
        res.ownershipChanged
          ? `Relinked “${res.media.name}” as an external reference (no copy made).`
          : `Relinked “${res.media.name}”.`,
        'ok'
      );
      return { ok: true };
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const msg = (err as Error).message;
      if (code === 'OWNERSHIP_TRANSITION_REQUIRED') {
        return { ok: false, needsExternalConfirm: true, message: msg };
      }
      showToast(msg, 'error');
      return { ok: false, message: msg };
    } finally {
      setBusy(false);
    }
  }

  async function handleUnlinkMedia(mediaId: string): Promise<{ ok: boolean; error?: string }> {
    if (!project) return { ok: false, error: 'No active project.' };
    setBusy(true);
    try {
      const res = await api.unlinkMedia(project.id, mediaId);
      setProject(current =>
        current && current.id === res.projectId
          ? { ...current, media: res.media }
          : current
      );
      setAvailabilityByMediaId(cur => {
        const next = { ...cur };
        delete next[mediaId];
        return next;
      });
      await Promise.all([refreshProjectsList(), refreshAvailability()]);
      showToast('Removed media from this project. Physical file was retained.', 'ok');
      return { ok: true };
    } catch (err) {
      const msg = (err as Error).message;
      showToast(msg, 'error');
      return { ok: false, error: msg };
    } finally {
      setBusy(false);
    }
  }

  async function handlePreviewDeleteMedia(mediaId: string) {
    if (!project) return null;
    try {
      return await api.previewDeleteMedia(project.id, mediaId);
    } catch (err) {
      showToast((err as Error).message, 'error');
      return null;
    }
  }

  async function handleConfirmDeleteMedia(
    mediaId: string,
    confirmationToken: string
  ): Promise<{ ok: boolean; error?: string }> {
    if (!project) return { ok: false, error: 'No active project.' };
    setBusy(true);
    try {
      const res = await api.deleteMedia(project.id, mediaId, confirmationToken);
      setProject(current =>
        current && current.id === res.projectId
          ? { ...current, media: res.media }
          : current
      );
      setAvailabilityByMediaId(cur => {
        const next = { ...cur };
        delete next[mediaId];
        return next;
      });
      await Promise.all([refreshProjectsList(), refreshAvailability()]);
      showToast(
        res.deletedPhysicalFile
          ? `Deleted “${res.fileName ?? 'media'}” from disk and removed it from this project.`
          : res.cleanupWarning ?? 'Removed media record; physical file cleanup pending.',
        res.deletedPhysicalFile ? 'ok' : 'info'
      );
      return { ok: true };
    } catch (err) {
      const msg = (err as Error).message;
      showToast(msg, 'error');
      return { ok: false, error: msg };
    } finally {
      setBusy(false);
    }
  }

  async function handleImportLocalMode(mode: 'reference' | 'copy') {
    if (!project) return;
    setBusy(true);
    try {
      const picked = await api.pickLocalMediaFiles();
      if (picked.cancelled || picked.files.length === 0) {
        const skippedMsg = picked.skipped?.length
          ? ` Skipped: ${picked.skipped.map(s => s.error).join(' | ')}`
          : '';
        showToast(
          skippedMsg ? `No valid media selected.${skippedMsg}` : 'Selection cancelled. No media imported.',
          picked.skipped?.length ? 'error' : 'info'
        );
        return;
      }

      const filePaths = picked.files.map(f => f.path);
      const res = await api.importLocalMedia({
        mode,
        filePaths,
        targetProjectId: picked.targetProjectId
      });

      if (res.imported.length > 0 && activeProjectIdRef.current === res.targetProjectId) {
        setProject(current =>
          current
            ? {
                ...current,
                media: [...current.media, ...res.imported],
                agentState: current.agentState
                  ? {
                      ...current.agentState,
                      approvals: Object.fromEntries(
                        Object.entries(current.agentState.approvals).filter(([k]) => k !== 'approve-inventory')
                      )
                    }
                  : current.agentState
              }
            : current
        );
        if (plan) {
          const updatedPlan = await api.createPlan(project?.agentState?.instruction);
          setPlan(updatedPlan);
          const refreshed = await api.getProject();
          setProject(refreshed);
        }
      }

      await Promise.all([refreshProjectsList(), refreshSync(), refreshAvailability()]);
      const allFailures = [...(picked.skipped ?? []), ...res.failures];
      if (allFailures.length > 0) {
        showToast(
          `${res.imported.length} imported, ${allFailures.length} failed — ${allFailures.map(f => f.error).join(' | ')}`,
          res.imported.length > 0 ? 'info' : 'error'
        );
      } else {
        showToast(
          mode === 'reference'
            ? `Referenced ${res.imported.length} original file${res.imported.length === 1 ? '' : 's'} without copying.`
            : `Copied ${res.imported.length} file${res.imported.length === 1 ? '' : 's'} into project storage.`,
          'ok'
        );
      }
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleImportFiles(files: FileList | null) {
    if (!files?.length) return;
    const list = Array.from(files);
    const abortController = new AbortController();
    uploadAbortRef.current = abortController;
    setBusy(true);
    let succeeded = 0;
    let cancelled = false;
    const failures: string[] = [];

    try {
      for (let i = 0; i < list.length; i++) {
        if (abortController.signal.aborted) {
          cancelled = true;
          break;
        }
        const file = list[i];
        const startedAt = performance.now();
        setUploadState({
          fileName: file.name,
          fileIndex: i + 1,
          fileCount: list.length,
          loadedBytes: 0,
          totalBytes: file.size,
          bytesPerSecond: null,
          phase: 'uploading'
        });

        try {
          const media = await api.uploadMedia(file, {
            signal: abortController.signal,
            onProgress: (loadedBytes, totalBytes, phase) => {
              const elapsedSec = (performance.now() - startedAt) / 1000;
              const bytesPerSecond = elapsedSec > 0.15 ? loadedBytes / elapsedSec : null;
              setUploadState({
                fileName: file.name,
                fileIndex: i + 1,
                fileCount: list.length,
                loadedBytes,
                totalBytes,
                bytesPerSecond,
                phase
              });
            }
          });
          setProject(current =>
            current
              ? {
                  ...current,
                  media: [...current.media, media],
                  agentState: current.agentState
                    ? {
                        ...current.agentState,
                        approvals: Object.fromEntries(
                          Object.entries(current.agentState.approvals).filter(([k]) => k !== 'approve-inventory')
                        )
                      }
                    : current.agentState
                }
              : current
          );
          succeeded++;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            cancelled = true;
            break;
          }
          failures.push(`${file.name}: ${(err as Error).message}`);
        }
      }

      // Refresh active plan automatically if one existed
      if (succeeded > 0 && plan) {
        const updatedPlan = await api.createPlan(project?.agentState?.instruction);
        setPlan(updatedPlan);
        const refreshed = await api.getProject();
        setProject(refreshed);
      }

      await Promise.all([refreshProjectsList(), refreshSync(), refreshAvailability()]);
      if (cancelled) {
        showToast(
          succeeded > 0
            ? `Upload cancelled after importing ${succeeded} file${succeeded === 1 ? '' : 's'}. Incomplete file cleaned up.`
            : 'Upload cancelled. Incomplete file cleaned up.',
          'info'
        );
      } else if (failures.length) {
        showToast(`${succeeded} imported, ${failures.length} failed — ${failures.join(' | ')}`, 'error');
      } else {
        showToast(`Imported ${succeeded} source file${succeeded === 1 ? '' : 's'} and discovered all streams.`, 'ok');
      }
    } finally {
      uploadAbortRef.current = null;
      setUploadState(null);
      setBusy(false);
    }
  }

  async function handleUpdateStream(mediaId: string, streamId: string, patch: StreamPatch) {
    try {
      const updated = await api.updateStream(mediaId, streamId, patch);
      const changedMap = new Map(
        (updated.changedStreams ?? [updated]).map(s => [s.id, s])
      );
      setProject(current => {
        if (!current) return current;
        return {
          ...current,
          media: current.media.map(m => ({
            ...m,
            streams: m.streams.map(s => changedMap.get(s.id) ?? s)
          }))
        };
      });
      if (plan) {
        const refreshedProject = await api.getProject();
        setProject(refreshedProject);
        setPlan(refreshedProject.agentState?.lastPlan ?? plan);
      }
      await Promise.all([refreshProjectsList(), refreshSync(), refreshAvailability()]);
      const demotedCount = (updated.changedStreams?.length ?? 1) - 1;
      const summary =
        patch.enabled !== undefined
          ? `Stream #${updated.streamIndex} ${updated.enabled ? 'included' : 'excluded'}.`
          : patch.syncReference !== undefined
            ? patch.syncReference
              ? `Stream #${updated.streamIndex} set as sync reference (sync not yet run).`
              : `Cleared sync reference from stream #${updated.streamIndex}.`
            : patch.priority === 'primary' && demotedCount > 0
              ? `Stream #${updated.streamIndex} promoted to Primary; previous Primary moved to Secondary.`
              : patch.category !== undefined
                ? updated.category
                  ? `Stream #${updated.streamIndex} assigned to ${updated.category} (${updated.priority}).`
                  : `Stream #${updated.streamIndex} set to Unclassified.`
                : patch.sourceLabel !== undefined
                  ? `Updated label for stream #${updated.streamIndex}.`
                  : `Updated stream #${updated.streamIndex}.`;
      showToast(summary, 'ok');
    } catch (err) {
      showToast((err as Error).message, 'error');
    }
  }

  async function handleRunSync(preserveManual: boolean) {
    setSyncRunning(true);
    try {
      const data = await api.runSync(preserveManual);
      setSync(data.sync);
      setEffectiveReference(data.effectiveReference);
      const refreshed = await api.getProject();
      setProject(refreshed);
      if (refreshed.agentState?.lastPlan) {
        setPlan(refreshed.agentState.lastPlan);
      }
      showToast(
        data.sync.status === 'complete'
          ? 'Synchronization complete across all active streams.'
          : 'Synchronization finished — review flagged or unaligned streams.',
        data.sync.status === 'complete' ? 'ok' : 'info'
      );
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setSyncRunning(false);
    }
  }

  async function handleSelectExplicitReference(mediaId: string, streamId: string | null) {
    if (streamId === null) {
      const currentExplicit = project?.media
        .flatMap(m => m.streams.map(s => ({ mediaId: m.id, stream: s })))
        .find(x => x.stream.syncReference);
      if (!currentExplicit) return;
      await handleUpdateStream(currentExplicit.mediaId, currentExplicit.stream.id, { syncReference: false });
      return;
    }
    await handleUpdateStream(mediaId, streamId, { syncReference: true });
  }

  async function handleUpdateManualOffset(streamId: string, payload: { offsetSeconds?: number; reset?: boolean }) {
    setBusy(true);
    try {
      const data = await api.updateSyncOffset(streamId, payload);
      setSync(data.sync);
      setEffectiveReference(data.effectiveReference);
      const refreshed = await api.getProject();
      setProject(refreshed);
      if (refreshed.agentState?.lastPlan) {
        setPlan(refreshed.agentState.lastPlan);
      }
      showToast(
        payload.reset ? 'Manual offset reset. Run synchronization to recalculate.' : 'Manual offset saved.',
        'ok'
      );
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateEdl(payload: { instruction?: string; resetOverrides?: boolean } = {}) {
    setBusy(true);
    try {
      const { edl: nextEdl } = await api.generateEdl(payload);
      setEdl(nextEdl);
      const refreshed = await api.getProject();
      setProject(refreshed);
      if (refreshed.agentState?.lastPlan) setPlan(refreshed.agentState.lastPlan);
      showToast(`Generated EDL v${nextEdl.version} (${nextEdl.segments.length} segments).`, 'ok');
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateEdl(overrides: EdlOverrides) {
    setBusy(true);
    try {
      const { edl: nextEdl } = await api.updateEdl(overrides);
      setEdl(nextEdl);
      const refreshed = await api.getProject();
      setProject(refreshed);
      if (refreshed.agentState?.lastPlan) setPlan(refreshed.agentState.lastPlan);
      showToast(`Updated EDL to v${nextEdl.version}. Prior approval invalidated if active.`, 'ok');
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleDecideEdlApproval(decision: 'approved' | 'rejected', note?: string | null) {
    if (!edl) return;
    setBusy(true);
    try {
      const { edl: nextEdl } = await api.decideEdlApproval({
        decision,
        version: edl.version,
        edlHash: edl.edlHash,
        note
      });
      setEdl(nextEdl);
      const refreshed = await api.getProject();
      setProject(refreshed);
      if (refreshed.agentState?.lastPlan) setPlan(refreshed.agentState.lastPlan);
      showToast(
        decision === 'approved' ? `Approved EDL v${nextEdl.version}.` : `Rejected EDL v${nextEdl.version}.`,
        'ok'
      );
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (renderJob?.status !== 'running' && renderJob?.status !== 'queued') return;
    let cancelled = false;
    const pollProjectId = activeProjectIdRef.current;
    renderPollFailuresRef.current = 0;
    const timer = window.setInterval(async () => {
      try {
        const data = await api.getRenderStatus();
        if (cancelled || activeProjectIdRef.current !== pollProjectId) return;
        if (renderPollFailuresRef.current >= 3) {
          showToast('Reconnected to local FramePilot API.', 'ok');
        }
        renderPollFailuresRef.current = 0;
        const next = data.activeRender;
        if (next && next.status !== 'running' && next.status !== 'queued') {
          // Refresh project BEFORE calling setRenderJob so the status change cleanup cannot cancel setProject!
          const refreshed = await api.getProject();
          if (cancelled || activeProjectIdRef.current !== pollProjectId) return;
          setProject(refreshed);
          setRenderJob(next);
          if (next.status === 'completed') {
            showToast(`Render complete for EDL v${next.edlVersion} (#${next.edlHash}).`, 'ok');
          } else if (next.status === 'cancelled') {
            showToast('Render cancelled and temporary files cleaned up.', 'info');
          } else if (next.status === 'interrupted') {
            showToast('Render was interrupted (for example, server restart). Review status before retrying.', 'error');
          } else {
            showToast(next.error || 'Render failed.', 'error');
          }
          return;
        }
        setRenderJob(next);
      } catch {
        if (cancelled || activeProjectIdRef.current !== pollProjectId) return;
        renderPollFailuresRef.current += 1;
        if (renderPollFailuresRef.current === 3) {
          showToast('Lost connection to local FramePilot API while checking render progress. Retrying…', 'error');
        }
      }
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [renderJob?.status, showToast]);

  async function handleStartRender(options: RenderOptions) {
    if (startingRender || renderJob?.status === 'running' || renderJob?.status === 'queued') {
      return;
    }
    setStartingRender(true);
    try {
      const boundOptions: RenderOptions =
        project?.edl?.approval?.status === 'approved'
          ? { ...options, edlVersion: project.edl.version, edlHash: project.edl.edlHash }
          : options;
      const { job } = await api.startRender(boundOptions);
      setRenderJob(job);
      showToast(`Started execution for EDL v${job.edlVersion} (#${job.edlHash})…`, 'info');
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setStartingRender(false);
    }
  }

  async function handleCancelRender() {
    try {
      const data = await api.cancelRender();
      setRenderJob(data.activeRender);
    } catch (err) {
      showToast((err as Error).message, 'error');
    }
  }

  async function handleRunPlan(instruction: string) {
    setBusy(true);
    try {
      const nextPlan = await api.createPlan(instruction);
      setPlan(nextPlan);
      const refreshed = await api.getProject();
      setProject(refreshed);
      await Promise.all([refreshProjectsList(), refreshSync(), refreshAvailability()]);
      showToast('Local editing plan updated from current media inventory.', 'ok');
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleAnswerQuestion(questionId: string, answer: string) {
    setBusy(true);
    try {
      const updated = await api.updateProject({
        agentState: { answers: { [questionId]: answer } }
      });
      setProject(updated);
      setPlan(updated.agentState?.lastPlan ?? null);
      showToast('Preference recorded in project brief.', 'ok');
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleDecisionApproval(approvalId: string, decision: 'approved' | 'rejected') {
    setBusy(true);
    try {
      const updated = await api.updateProject({
        agentState: { approvals: { [approvalId]: decision } }
      });
      setProject(updated);
      setPlan(updated.agentState?.lastPlan ?? null);
      showToast(
        decision === 'approved' ? 'Approval confirmed and saved.' : 'Approval held — adjust inventory and re-approve.',
        'ok'
      );
    } catch (err) {
      showToast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed(current => {
      const next = !current;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(next));
      } catch {
        // Ignore storage errors (private mode / quota); keep in-memory state.
      }
      return next;
    });
  }, []);

  return (
    <div className={`app-shell ${sidebarCollapsed ? 'is-sidebar-collapsed' : ''}`}>
      <Sidebar
        view={view}
        onSelectView={setView}
        project={project}
        projectCount={projects.length}
        mediaCount={project?.media.length ?? 0}
        deliverableCount={project?.deliverables?.length ?? 0}
        health={health}
        needsAttention={needsAttention}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebar}
      />

      <main className="main-stage">
        {view === 'projects' ? (
          <ProjectsView
            projects={projects}
            activeProjectId={project?.id ?? null}
            busy={busy}
            onCreateProject={handleCreateProject}
            onOpenProject={handleOpenProject}
            onArchiveProject={handleArchiveProject}
            onRestoreProject={handleRestoreProject}
            onPreviewDeleteProject={handlePreviewDeleteProject}
            onConfirmDeleteProject={handleConfirmDeleteProject}
            onEnterWorkspace={() => setView('workspace')}
          />
        ) : view === 'sync' && project ? (
          <SynchronizationView
            project={project}
            sync={sync}
            effectiveReference={effectiveReference}
            busy={busy}
            syncRunning={syncRunning}
            onRunSync={handleRunSync}
            onSelectExplicitReference={handleSelectExplicitReference}
            onUpdateManualOffset={handleUpdateManualOffset}
          />
        ) : view === 'edl' && project ? (
          <EdlView
            project={project}
            edl={edl}
            busy={busy}
            edlFocus={edlFocus}
            onClearEdlFocus={() => setEdlFocus(null)}
            onGenerateEdl={handleGenerateEdl}
            onUpdateEdl={handleUpdateEdl}
            onDecideApproval={handleDecideEdlApproval}
            onGoToIntelligence={target => {
              if (target?.tab) setLastIntelTab(target.tab);
              setIntelFocus(target ?? { tab: lastIntelTab });
              setView('intelligence');
            }}
          />
        ) : view === 'intelligence' && project ? (
          <IntelligenceView
            project={project}
            edl={edl}
            initialTab={intelFocus?.tab ?? lastIntelTab}
            focusTarget={intelFocus}
            onTabChange={nextTab => setLastIntelTab(nextTab)}
            onFocusConsumed={() => setIntelFocus(null)}
            onInspectEdlRange={range => {
              setEdlFocus(range);
              setView('edl');
            }}
            onProjectUpdated={async () => {
              const refreshed = await api.getProject();
              setProject(refreshed);
              setEdl(refreshed.edl ?? null);
              if (refreshed.agentState?.lastPlan) setPlan(refreshed.agentState.lastPlan);
              await refreshProjectsList();
            }}
            onGoToDeliverables={() => setView('deliverables')}
          />
        ) : view === 'deliverables' && project ? (
          <DeliverablesView
            project={project}
            plan={plan}
            health={health}
            renderJob={renderJob}
            onStartRender={handleStartRender}
            onCancelRender={handleCancelRender}
          />
        ) : (
          <div className="workspace-view">
            <PageHeader
              eyebrow="PROJECT WORKSPACE"
              titleAs="custom"
              title={
                editingName ? (
                  <input
                    className="inline-title-input"
                    value={draftName}
                    onChange={e => setDraftName(e.target.value)}
                    onBlur={() => void handleRenameProject()}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void handleRenameProject();
                      if (e.key === 'Escape') {
                        setDraftName(project?.name ?? '');
                        setEditingName(false);
                      }
                    }}
                    autoFocus
                    maxLength={120}
                  />
                ) : (
                  <button
                    type="button"
                    className="title-edit-btn"
                    onClick={() => {
                      setDraftName(project?.name ?? '');
                      setEditingName(true);
                    }}
                    title="Click to rename project"
                  >
                    <h1 className="fp-page-header-title">{project?.name ?? 'Loading project…'}</h1>
                  </button>
                )
              }
              description={project?.description || undefined}
              metrics={
                <>
                  <div className="top-metric">
                    <span>FILES</span>
                    <strong>{stats.sources}</strong>
                  </div>
                  <div className="top-metric">
                    <span>STREAMS</span>
                    <strong>{stats.enabledStreams}/{stats.totalStreams}</strong>
                  </div>
                  <div className="top-metric">
                    <span>CLASSIFY</span>
                    <strong className={stats.classificationReady ? 'text-lime' : stats.unclassifiedEnabled > 0 || stats.categoriesMissingPrimary.length > 0 ? 'text-warn' : ''}>
                      {!stats.sources ? '—' : stats.classificationReady ? 'Ready' : stats.unclassifiedEnabled > 0 ? `${stats.unclassifiedEnabled} open` : 'No Primary'}
                    </strong>
                  </div>
                </>
              }
            />

            {project ? (
              <div className="workspace-grid">
                <AgentCenter
                  project={project}
                  plan={plan}
                  busy={busy}
                  onRunPlan={handleRunPlan}
                  onAnswerQuestion={handleAnswerQuestion}
                  onDecisionApproval={handleDecisionApproval}
                  onOpenDeliverables={() => setView('deliverables')}
                />
                <MediaInventoryPanel
                  media={project.media}
                  availabilityByMediaId={availabilityByMediaId}
                  busy={busy}
                  uploadState={uploadState}
                  maxUploadBytes={health?.maxUploadBytes}
                  onImportFiles={handleImportFiles}
                  onImportLocalMode={handleImportLocalMode}
                  onNotifyReferenceDropBlocked={handleNotifyReferenceDropBlocked}
                  onPickRelinkFile={handlePickRelinkFile}
                  onConfirmRelink={handleConfirmRelink}
                  onUnlinkMedia={handleUnlinkMedia}
                  onPreviewDeleteMedia={handlePreviewDeleteMedia}
                  onConfirmDeleteMedia={handleConfirmDeleteMedia}
                  onCancelUpload={handleCancelUpload}
                  onUpdateStream={handleUpdateStream}
                />
              </div>
            ) : (
              <div className="loading-state">Connecting to local FramePilot engine…</div>
            )}
          </div>
        )}

        <footer className="status-footer">
          <div className="footer-left">
            {toast ? (
              <span className={`footer-toast kind-${toast.kind}`}>
                {toast.kind === 'error' ? <AlertIcon size={13} /> : toast.kind === 'ok' ? <CheckIcon size={13} /> : null}
                <span>{toast.text}</span>
              </span>
            ) : (
              <span>Local project ready</span>
            )}
          </div>
          <span className="footer-right">
            FramePilot · v{health?.version ?? '0.2.0'} · Local processing only
          </span>
        </footer>
      </main>
    </div>
  );
}
