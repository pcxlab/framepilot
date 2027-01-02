import fs from 'node:fs/promises';
import { constants as FS_CONSTANTS, createReadStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  sanitizeUploadFilename,
  streamUploadToDisk
} from './upload.mjs';
import { normalizeProbe, runFfprobe } from './media.mjs';
import {
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata
} from './media-storage.mjs';

export const IMPORT_MODES = Object.freeze(['reference', 'copy']);

export const ALLOWED_MEDIA_EXTENSIONS = new Set([
  '.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi',
  '.wav', '.mp3', '.m4a', '.flac', '.aac', '.ogg', '.opus'
]);

export class LocalImportError extends Error {
  constructor(message, statusCode = 400, code = 'LOCAL_IMPORT_ERROR') {
    super(message);
    this.name = 'LocalImportError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Verifies that an HTTP request originates from the local loopback interface and same-host origin.
 * Prevents remote callers or cross-origin web pages from triggering native file dialogs or local path imports.
 */
export function isLoopbackLocalRequest(req) {
  const remote = String(req?.socket?.remoteAddress ?? '').trim();
  const isLoopbackIp = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLoopbackIp) {
    return { ok: false, reason: 'Local media import endpoints accept loopback requests only.' };
  }

  const origin = req?.headers?.origin;
  if (typeof origin === 'string' && origin.trim()) {
    try {
      const parsed = new URL(origin.trim());
      const allowedHost = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, reason: 'Unsupported request origin protocol.' };
      }
      if (!allowedHost) {
        return { ok: false, reason: 'Cross-origin requests are not allowed for local media operations.' };
      }
    } catch {
      return { ok: false, reason: 'Malformed request origin header.' };
    }
  }

  return { ok: true, reason: null };
}

/**
 * Hardcoded static PowerShell script (zero interpolated user strings) invoking the native Windows
 * OpenFileDialog in STA mode. Prints a JSON array of selected absolute file paths to stdout.
 */
const STATIC_WINDOWS_PICKER_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
  '$dlg.Title = "Select media files for FramePilot"',
  '$dlg.Filter = "Media files|*.mp4;*.mov;*.mkv;*.webm;*.m4v;*.avi;*.wav;*.mp3;*.m4a;*.flac;*.aac;*.ogg;*.opus|Video files|*.mp4;*.mov;*.mkv;*.webm;*.m4v;*.avi|Audio files|*.wav;*.mp3;*.m4a;*.flac;*.aac;*.ogg;*.opus"',
  '$dlg.Multiselect = $true',
  '$dlg.CheckFileExists = $true',
  '$dlg.CheckPathExists = $true',
  '$dlg.DereferenceLinks = $true',
  '$res = $dlg.ShowDialog()',
  'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileNames.Count -gt 0) {',
  '  $arr = @($dlg.FileNames)',
  '  Write-Output (ConvertTo-Json -InputObject $arr -Compress)',
  '} else {',
  '  Write-Output "[]"',
  '}'
].join('; ');

const STATIC_WINDOWS_SINGLE_PICKER_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
  '$dlg.Title = "Select replacement media file for FramePilot"',
  '$dlg.Filter = "Media files|*.mp4;*.mov;*.mkv;*.webm;*.m4v;*.avi;*.wav;*.mp3;*.m4a;*.flac;*.aac;*.ogg;*.opus|Video files|*.mp4;*.mov;*.mkv;*.webm;*.m4v;*.avi|Audio files|*.wav;*.mp3;*.m4a;*.flac;*.aac;*.ogg;*.opus"',
  '$dlg.Multiselect = $false',
  '$dlg.CheckFileExists = $true',
  '$dlg.CheckPathExists = $true',
  '$dlg.DereferenceLinks = $true',
  '$res = $dlg.ShowDialog()',
  'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileNames.Count -gt 0) {',
  '  $arr = @($dlg.FileNames[0])',
  '  Write-Output (ConvertTo-Json -InputObject $arr -Compress)',
  '} else {',
  '  Write-Output "[]"',
  '}'
].join('; ');

/**
 * Opens a non-blocking native file dialog via an injectable runner.
 * Never interpolates user input into any shell or command string.
 */
export async function pickLocalMediaFiles({
  platform = process.platform,
  pickerFn = null,
  multiselect = true,
  signal = null
} = {}) {
  if (typeof pickerFn === 'function') {
    const selected = await pickerFn({ platform, multiselect, signal });
    if (!Array.isArray(selected)) {
      throw new LocalImportError('File picker returned an invalid selection.', 500, 'PICKER_ERROR');
    }
    const clean = selected.filter(p => typeof p === 'string' && p.trim().length > 0);
    return {
      cancelled: clean.length === 0,
      filePaths: multiselect ? clean : clean.slice(0, 1)
    };
  }

  if (platform !== 'win32') {
    throw new LocalImportError(
      'Native local file selection is currently supported on Windows only. Use Copy into project upload instead.',
      501,
      'PICKER_UNSUPPORTED_PLATFORM'
    );
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ cancelled: true, filePaths: [] });
      return;
    }

    const script = multiselect ? STATIC_WINDOWS_PICKER_SCRIPT : STATIC_WINDOWS_SINGLE_PICKER_SCRIPT;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (!settled) {
        settled = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        cleanup();
        resolve({ cancelled: true, filePaths: [] });
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });

    child.once('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new LocalImportError(`Failed to open native file dialog: ${err.message}`, 500, 'PICKER_FAILED'));
    });

    child.once('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        reject(new LocalImportError(stderr.trim() || `File picker exited with code ${code}.`, 500, 'PICKER_FAILED'));
        return;
      }
      const trimmed = stdout.trim();
      if (!trimmed) {
        resolve({ cancelled: true, filePaths: [] });
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        const list = Array.isArray(parsed)
          ? parsed.filter(p => typeof p === 'string' && p.trim().length > 0)
          : typeof parsed === 'string' && parsed.trim()
            ? [parsed.trim()]
            : [];
        resolve({ cancelled: list.length === 0, filePaths: list });
      } catch {
        reject(new LocalImportError('Native file dialog returned invalid selection data.', 500, 'PICKER_FAILED'));
      }
    });
  });
}

function getPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function hasDisallowedUriScheme(raw) {
  if (/^file:\/\//i.test(raw)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) return true;
  if (/^(data|blob|javascript|mailto):/i.test(raw)) return true;
  return false;
}

/**
 * Strictly validates a local candidate media path before probing, referencing, or copying.
 * Rejects URI schemes, relative paths, NUL bytes, directories, unreadable/missing files, empty files,
 * and unsupported extensions. Error messages avoid echoing full absolute OS paths unnecessarily.
 */
export async function validateLocalMediaCandidatePath(
  rawPath,
  {
    platform = process.platform,
    fsOps = null
  } = {}
) {
  const statFn = fsOps?.stat ?? (p => fs.stat(p));
  const accessFn = fsOps?.access ?? ((p, mode) => fs.access(p, mode));
  const pathApi = getPathApi(platform);

  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new LocalImportError('A valid local file path is required.', 400, 'INVALID_LOCAL_PATH');
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) {
    throw new LocalImportError('Media path contains invalid characters.', 400, 'INVALID_LOCAL_PATH');
  }
  if (hasDisallowedUriScheme(trimmed)) {
    throw new LocalImportError('Remote URLs and URI schemes are not supported. Select a local media file.', 400, 'UNSUPPORTED_URI_SCHEME');
  }
  if (!pathApi.isAbsolute(trimmed)) {
    throw new LocalImportError('Media path must be an absolute local filesystem path.', 400, 'INVALID_LOCAL_PATH');
  }

  const normalizedPath = pathApi.normalize(pathApi.resolve(trimmed));
  const baseName = pathApi.basename(normalizedPath);
  const ext = pathApi.extname(baseName).toLowerCase();

  let st;
  try {
    st = await statFn(normalizedPath);
  } catch (err) {
    const code = err?.code;
    if (code === 'ENOENT') {
      throw new LocalImportError(`File not found: "${baseName}".`, 404, 'FILE_NOT_FOUND');
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new LocalImportError(`File is not accessible: "${baseName}".`, 403, 'FILE_UNREADABLE');
    }
    throw new LocalImportError(`Unable to inspect file "${baseName}".`, 400, 'FILE_STAT_FAILED');
  }

  if (st.isDirectory()) {
    throw new LocalImportError(`"${baseName}" is a directory, not a media file.`, 400, 'PATH_IS_DIRECTORY');
  }
  if (!st.isFile()) {
    throw new LocalImportError(`"${baseName}" is not a regular file.`, 400, 'NOT_REGULAR_FILE');
  }
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    throw new LocalImportError(
      `Unsupported media file type (${ext || 'unknown'}) for "${baseName}".`,
      400,
      'UNSUPPORTED_MEDIA_TYPE'
    );
  }
  if (Number(st.size) <= 0) {
    throw new LocalImportError(`"${baseName}" is empty.`, 400, 'EMPTY_FILE');
  }

  try {
    await accessFn(normalizedPath, FS_CONSTANTS.R_OK);
  } catch {
    throw new LocalImportError(`File is not readable: "${baseName}".`, 403, 'FILE_UNREADABLE');
  }

  return {
    normalizedPath,
    baseName,
    sizeBytes: Number(st.size)
  };
}

/**
 * Shared local media import orchestrator for both explicit modes:
 * - `reference` (default): probes the original in place, records `external_local_reference`, NEVER copies/moves.
 * - `copy` (optional): safely streams a managed copy into `workspace/<targetProjectId>/` via `.part` -> rename,
 *   probes the managed copy, records `project_managed_local`, and cleans up ONLY newly created copy files on failure.
 *
 * Always captures `targetProjectId` at call start and persists only to that project.
 */
export async function importSingleLocalMedia({
  mode = 'reference',
  filePath,
  targetProjectId,
  workspaceRoot,
  loadTargetProject,
  saveTargetProject,
  probeFn = null,
  copyStreamFn = null,
  fsOps = null,
  operationRegistry = null,
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  platform = process.platform,
  signal = null
}) {
  if (!IMPORT_MODES.includes(mode)) {
    throw new LocalImportError(`Invalid import mode "${mode}". Must be "reference" or "copy".`, 400, 'INVALID_IMPORT_MODE');
  }
  if (!targetProjectId || typeof targetProjectId !== 'string') {
    throw new LocalImportError('Target project identifier is required.', 400, 'INVALID_PROJECT_ID');
  }

  const id = randomUUID();
  const importOp = operationRegistry
    ? operationRegistry.start({
        type: 'upload',
        projectId: targetProjectId,
        mediaIds: [id],
        label: mode === 'reference' ? 'reference' : 'copy'
      })
    : null;

  let tempPath = null;
  let copiedFinalPath = null;
  let probeOp = null;

  try {
    if (signal?.aborted) {
      throw new LocalImportError('Import cancelled.', 499, 'ABORTED');
    }

    // 1. Validate source path before probing or copying
    const validated = await validateLocalMediaCandidatePath(filePath, { platform, fsOps });
    const sanitizedName = sanitizeUploadFilename(encodeURIComponent(validated.baseName));

    let effectivePath = validated.normalizedPath;
    let effectiveSizeBytes = validated.sizeBytes;
    let storageMeta;

    if (mode === 'copy') {
      const targetDir = path.join(workspaceRoot, targetProjectId);
      tempPath = path.join(targetDir, `${id}-${sanitizedName}.part`);
      const finalPath = path.join(targetDir, `${id}-${sanitizedName}`);

      const doCopy = copyStreamFn ?? (opts => streamUploadToDisk(opts));
      const sourceStream = createReadStream(validated.normalizedPath);
      try {
        const res = await doCopy({
          source: sourceStream,
          targetDir,
          tempPath,
          finalPath,
          expectedSize: validated.sizeBytes,
          maxBytes,
          checkComplete: () => true,
          signal
        });
        copiedFinalPath = finalPath;
        effectivePath = finalPath;
        effectiveSizeBytes = res.sizeBytes;
      } finally {
        sourceStream.destroy();
      }

      storageMeta = buildManagedLocalStorageMetadata({
        mediaPath: effectivePath,
        projectId: targetProjectId,
        workspaceRoot,
        originPath: validated.normalizedPath,
        provenance: 'local_copy',
        platform
      });
    } else {
      // Mode A: Reference original — zero copying, zero moving, original untouched
      storageMeta = buildExternalReferenceStorageMetadata({
        originalPath: validated.normalizedPath,
        platform
      });
    }

    if (signal?.aborted) {
      throw new LocalImportError('Import cancelled.', 499, 'ABORTED');
    }

    // 2. Probe media using the shared FFprobe pipeline
    probeOp = operationRegistry
      ? operationRegistry.start({
          type: 'probe',
          projectId: targetProjectId,
          mediaIds: [id],
          label: sanitizedName
        })
      : null;

    const doProbe = probeFn ?? ((p, opts) => runFfprobe(p, opts));
    const probeData = await doProbe(effectivePath, { signal });
    const fileRecord = {
      id,
      name: mode === 'copy' ? sanitizedName : validated.baseName,
      path: effectivePath,
      sizeBytes: effectiveSizeBytes,
      importedAt: new Date().toISOString()
    };
    const media = {
      ...normalizeProbe(fileRecord, probeData),
      storage: storageMeta
    };

    if (signal?.aborted) {
      throw new LocalImportError('Import cancelled.', 499, 'ABORTED');
    }

    // 3. Persist strictly against the captured targetProjectId
    const latestTarget = await loadTargetProject(targetProjectId);
    if (!latestTarget) {
      throw new LocalImportError('Target project no longer exists.', 404, 'PROJECT_NOT_FOUND');
    }

    await saveTargetProject(targetProjectId, latestTarget, media);
    return media;
  } catch (err) {
    // Clean up ONLY newly created copy artifacts — never touch original/source files!
    if (tempPath) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
    if (copiedFinalPath) {
      await fs.rm(copiedFinalPath, { force: true }).catch(() => {});
    }
    if (err instanceof LocalImportError) throw err;
    throw new LocalImportError(err?.message || 'Local media import failed.', err?.statusCode ?? 500, err?.code ?? 'LOCAL_IMPORT_FAILED');
  } finally {
    if (probeOp && operationRegistry) operationRegistry.finish(probeOp.id);
    if (importOp && operationRegistry) operationRegistry.finish(importOp.id);
  }
}
