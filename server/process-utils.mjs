import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Resolves conservative, production-safe runtime limits from environment variables.
 * Defaults are chosen to never reject legitimate long recordings while preventing
 * unbounded RAM, disk, hang, or process-spawn exhaustion.
 */
export function resolveResourceLimits(env = process.env) {
  const posInt = (key, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) => {
    const raw = env?.[key];
    if (raw == null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min) return fallback;
    return Math.min(max, n);
  };
  return {
    maxConcurrentUploads: posInt('MAX_CONCURRENT_UPLOADS', 2, 1, 32),
    maxConcurrentProbes: posInt('MAX_CONCURRENT_PROBES', 4, 1, 32),
    ffprobeTimeoutMs: posInt('FFPROBE_TIMEOUT_MS', 60_000, 1_000, 600_000),
    ffmpegFrameTimeoutMs: posInt('FFMPEG_FRAME_TIMEOUT_MS', 30_000, 1_000, 300_000),
    ffmpegMaskTimeoutMs: posInt('FFMPEG_MASK_TIMEOUT_MS', 30_000, 1_000, 300_000),
    ffmpegValidationTimeoutMs: posInt('FFMPEG_VALIDATION_TIMEOUT_MS', 15 * 60_000, 5_000, 2 * 60 * 60_000),
    ffmpegRenderTimeoutMs: posInt('FFMPEG_RENDER_TIMEOUT_MS', 2 * 60 * 60_000, 5_000, 24 * 60 * 60_000),
    maxRenderLogBytes: posInt('MAX_RENDER_LOG_BYTES', 8 * 1024 * 1024, 64 * 1024, 256 * 1024 * 1024),
    maxStderrCaptureBytes: posInt('MAX_STDERR_CAPTURE_BYTES', 4 * 1024 * 1024, 16 * 1024, 64 * 1024 * 1024),
    maxStdoutCaptureBytes: posInt('MAX_STDOUT_CAPTURE_BYTES', 16 * 1024 * 1024, 64 * 1024, 128 * 1024 * 1024),
    maxJsonBodyBytes: posInt('MAX_JSON_BODY_BYTES', 2 * 1024 * 1024, 16 * 1024, 32 * 1024 * 1024),
    toolCheckTimeoutMs: posInt('TOOL_CHECK_TIMEOUT_MS', 5_000, 500, 60_000),
    shutdownGraceMs: posInt('SHUTDOWN_GRACE_MS', 8_000, 500, 60_000)
  };
}

/**
 * Redacts obvious credentials/secrets and truncates overly long diagnostic strings.
 */
export function redactSensitiveText(input, maxLen = 500) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, maxLen);
}

/**
 * Terminates a child process and its descendant process tree where supported.
 * On Windows, uses `taskkill /pid <pid> /T /F` (fallback to `child.kill('SIGKILL')`).
 * Resolves only after the child exits or grace timeout elapses — never claims success if unverified.
 */
export function terminateChildProcess(child, { graceMs = 2_500 } = {}) {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve({ terminated: true, method: 'already_exited' });
      return;
    }

    let done = false;
    const finish = (terminated, method) => {
      if (done) return;
      done = true;
      clearTimeout(graceTimer);
      child.removeListener('exit', onExit);
      child.removeListener('close', onExit);
      resolve({ terminated, method });
    };

    const onExit = () => finish(true, process.platform === 'win32' ? 'taskkill_or_sigkill' : 'signal');
    child.once('exit', onExit);
    child.once('close', onExit);

    const graceTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      setTimeout(() => {
        const exited = child.exitCode !== null || child.signalCode !== null;
        finish(exited, 'sigkill_fallback');
      }, 250);
    }, graceMs);
    if (typeof graceTimer.unref === 'function') graceTimer.unref();

    const pid = child.pid;
    if (process.platform === 'win32' && pid) {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        });
        killer.on('error', () => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        });
        killer.on('close', code => {
          if (code !== 0 && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }
        });
      } catch {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  });
}

/**
 * Runs a child process with timeout, abort-signal cancellation, process-tree cleanup,
 * bounded stdout/stderr buffers, and deterministic single-settlement guarantees.
 */
export function runManagedProcess(
  bin,
  args,
  {
    timeoutMs = 60_000,
    signal = null,
    cwd = undefined,
    maxStdoutBytes = 16 * 1024 * 1024,
    maxStderrBytes = 4 * 1024 * 1024,
    onChild = null,
    onStdoutChunk = null,
    onStderrChunk = null
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Process cancelled before start.');
      err.code = 'ABORTED';
      reject(err);
      return;
    }

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (spawnErr) {
      const err = new Error(`Unable to start ${bin}: ${spawnErr.message}`);
      err.code = 'SPAWN_ERROR';
      reject(err);
      return;
    }

    onChild?.(child);

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let reason = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err, terminate = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (terminate) {
        terminateChildProcess(child).finally(() => reject(err));
      } else {
        reject(err);
      }
    };

    const onAbort = () => {
      reason = 'aborted';
      const err = new Error(`Process "${bin}" cancelled.`);
      err.code = 'ABORTED';
      fail(err, true);
    };

    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            reason = 'timeout';
            const err = new Error(`Process "${bin}" timed out after ${Math.round(timeoutMs / 1000)}s.`);
            err.code = 'TIMEOUT';
            fail(err, true);
          }, timeoutMs)
        : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      onStdoutChunk?.(chunk);
      const len = Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes + len <= maxStdoutBytes) {
        stdout += chunk;
        stdoutBytes += len;
      } else if (!stdoutTruncated) {
        stdoutTruncated = true;
        const remain = Math.max(0, maxStdoutBytes - stdoutBytes);
        if (remain > 0) stdout += Buffer.from(chunk, 'utf8').subarray(0, remain).toString('utf8');
        stdoutBytes = maxStdoutBytes;
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      onStderrChunk?.(chunk);
      const len = Buffer.byteLength(chunk, 'utf8');
      if (stderrBytes + len <= maxStderrBytes) {
        stderr += chunk;
        stderrBytes += len;
      } else if (!stderrTruncated) {
        stderrTruncated = true;
        const remain = Math.max(0, maxStderrBytes - stderrBytes);
        if (remain > 0) stderr += Buffer.from(chunk, 'utf8').subarray(0, remain).toString('utf8');
        stderrBytes = maxStderrBytes;
      }
    });

    child.on('error', spawnErr => {
      const err = new Error(`Unable to start ${bin}: ${spawnErr.message}`);
      err.code = 'SPAWN_ERROR';
      fail(err, false);
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        signal: exitSignal ?? null,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        reason
      });
    });
  });
}

const fileWriteQueues = new Map();

/**
 * Atomically writes UTF-8 content to `filePath` using a unique sibling temp file,
 * serialized per destination path (prevents Windows NTFS EPERM rename races under
 * concurrent writers), fsyncing before rename, and always removing the temp file on failure.
 */
export async function atomicWriteFile(filePath, content, encoding = 'utf8') {
  const key = path.resolve(filePath);
  const prev = fileWriteQueues.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const dir = path.dirname(key);
      await fs.mkdir(dir, { recursive: true });
      const tempPath = `${key}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      let handle = null;
      try {
        handle = await fs.open(tempPath, 'wx');
        await handle.writeFile(content, encoding);
        await handle.sync().catch(() => {});
        await handle.close();
        handle = null;
        // Brief retry loop for transient Windows AV/indexer rename contention
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            await fs.rename(tempPath, key);
            return;
          } catch (renameErr) {
            const retryable = renameErr?.code === 'EPERM' || renameErr?.code === 'EBUSY' || renameErr?.code === 'EACCES';
            if (!retryable || attempt === 3) throw renameErr;
            await new Promise(r => setTimeout(r, 15 * (attempt + 1)));
          }
        }
      } catch (err) {
        if (handle) {
          await handle.close().catch(() => {});
        }
        await fs.rm(tempPath, { force: true }).catch(() => {});
        throw err;
      }
    });
  fileWriteQueues.set(key, next);
  try {
    await next;
  } finally {
    if (fileWriteQueues.get(key) === next) {
      fileWriteQueues.delete(key);
    }
  }
}

export async function atomicWriteJson(filePath, data) {
  return atomicWriteFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}
