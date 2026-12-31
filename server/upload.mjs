import path from 'node:path';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024 * 1024; // 50 GiB
export const DISK_SAFETY_MARGIN_BYTES = 64 * 1024 * 1024; // 64 MiB reserve

export class UploadError extends Error {
  constructor(message, statusCode = 400, code = 'UPLOAD_ERROR') {
    super(message);
    this.name = 'UploadError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function sanitizeUploadFilename(rawHeader) {
  let decoded = 'media.bin';
  if (typeof rawHeader === 'string' && rawHeader.length > 0) {
    try {
      decoded = decodeURIComponent(rawHeader);
    } catch {
      decoded = rawHeader;
    }
  }
  const base = path
    .basename(decoded.replace(/[\\/]/g, '_'))
    .replace(/[\0-\x1f\x7f]/g, '_')
    .trim();
  return (base || 'media.bin').slice(0, 180);
}

export function parseExpectedSize(headerValue) {
  if (headerValue == null || headerValue === '') return null;
  const raw = Array.isArray(headerValue) ? headerValue[0] : String(headerValue).trim();
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

export async function getAvailableDiskBytes(targetDir) {
  if (typeof fs.statfs !== 'function') return null;
  try {
    const stat = await fs.statfs(targetDir);
    const available = Number(stat.bavail) * Number(stat.bsize);
    return Number.isFinite(available) ? available : null;
  } catch {
    return null;
  }
}

/**
 * Streams an incoming readable stream directly to a temporary `.part` file on disk
 * without buffering the file in memory, then atomically renames it into place.
 * Any failure, size violation, truncation, or abort deletes the `.part` file.
 */
export async function streamUploadToDisk({
  source,
  targetDir,
  tempPath,
  finalPath,
  expectedSize = null,
  maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
  safetyMarginBytes = DISK_SAFETY_MARGIN_BYTES,
  checkComplete = null,
  signal = null
}) {
  await fs.mkdir(targetDir, { recursive: true });

  if (expectedSize === 0) {
    throw new UploadError('Uploaded file is empty.', 400, 'EMPTY_FILE');
  }

  if (expectedSize !== null && expectedSize > maxBytes) {
    throw new UploadError(
      `File exceeds the ${formatGiB(maxBytes)} upload limit.`,
      413,
      'LIMIT_EXCEEDED'
    );
  }

  if (expectedSize !== null) {
    const available = await getAvailableDiskBytes(targetDir);
    if (available !== null && expectedSize + safetyMarginBytes > available) {
      throw new UploadError(
        `Not enough free disk space for this upload (need ${formatGiB(expectedSize)}, available ${formatGiB(available)}).`,
        507,
        'INSUFFICIENT_STORAGE'
      );
    }
  }

  let bytesWritten = 0;
  let aborted = false;

  const onAbort = () => {
    aborted = true;
  };
  if (signal) {
    if (signal.aborted) {
      throw new UploadError('Upload cancelled.', 499, 'ABORTED');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      if (aborted) {
        callback(new UploadError('Upload cancelled.', 499, 'ABORTED'));
        return;
      }
      bytesWritten += chunk.length;
      if (bytesWritten > maxBytes) {
        callback(
          new UploadError(
            `File exceeds the ${formatGiB(maxBytes)} upload limit.`,
            413,
            'LIMIT_EXCEEDED'
          )
        );
        return;
      }
      callback(null, chunk);
    }
  });

  const writer = createWriteStream(tempPath, {
    flags: 'wx',
    highWaterMark: 4 * 1024 * 1024 // 4 MiB streaming write buffer
  });

  try {
    if (signal) {
      await pipeline(source, limiter, writer, { signal });
    } else {
      await pipeline(source, limiter, writer);
    }

    if (aborted || (checkComplete && !checkComplete())) {
      throw new UploadError('Upload ended before the full file was received.', 400, 'INCOMPLETE_UPLOAD');
    }
    if (bytesWritten === 0) {
      throw new UploadError('Uploaded file is empty.', 400, 'EMPTY_FILE');
    }
    if (expectedSize !== null && bytesWritten !== expectedSize) {
      throw new UploadError(
        `Upload incomplete: received ${bytesWritten} of ${expectedSize} bytes.`,
        400,
        'INCOMPLETE_UPLOAD'
      );
    }

    await fs.rename(tempPath, finalPath);
    return { sizeBytes: bytesWritten };
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});

    if (error instanceof UploadError) {
      throw error;
    }
    if (aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      throw new UploadError('Upload cancelled or connection interrupted.', 499, 'ABORTED');
    }
    if (error?.code === 'ENOSPC') {
      throw new UploadError('Not enough free disk space to complete this upload.', 507, 'INSUFFICIENT_STORAGE');
    }
    if (error?.code === 'ECONNRESET' || error?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
      throw new UploadError('Upload connection was interrupted before completion.', 400, 'INCOMPLETE_UPLOAD');
    }
    throw new UploadError(error?.message || 'Failed to save uploaded media file.', 500, 'WRITE_FAILED');
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export function formatGiB(bytes) {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(bytes % (1024 * 1024 * 1024) === 0 ? 0 : 1)} GB`;
}
