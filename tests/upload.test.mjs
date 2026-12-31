import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import {
  UploadError,
  parseExpectedSize,
  sanitizeUploadFilename,
  streamUploadToDisk
} from '../server/upload.mjs';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-upload-test-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('sanitizes upload filenames and removes path traversal or control chars', () => {
  assert.equal(sanitizeUploadFilename(encodeURIComponent('../../secret/clip\0name.mp4')), '.._.._secret_clip_name.mp4');
  assert.equal(sanitizeUploadFilename(''), 'media.bin');
  assert.equal(sanitizeUploadFilename('%E0%A4%A'), '%E0%A4%A');
});

test('parses valid expected size headers and rejects malformed values', () => {
  assert.equal(parseExpectedSize('2254857830'), 2254857830);
  assert.equal(parseExpectedSize('0'), 0);
  assert.equal(parseExpectedSize('-5'), null);
  assert.equal(parseExpectedSize('12.3'), null);
  assert.equal(parseExpectedSize('abc'), null);
  assert.equal(parseExpectedSize(undefined), null);
});

test('streams multi-chunk upload directly to disk and renames atomically', async () => {
  await withTempDir(async dir => {
    const tempPath = path.join(dir, 'sample.mp4.part');
    const finalPath = path.join(dir, 'sample.mp4');
    const chunkA = Buffer.alloc(128 * 1024, 0x41);
    const chunkB = Buffer.alloc(128 * 1024, 0x42);
    const total = chunkA.length + chunkB.length;

    const result = await streamUploadToDisk({
      source: Readable.from([chunkA, chunkB]),
      targetDir: dir,
      tempPath,
      finalPath,
      expectedSize: total,
      maxBytes: 1024 * 1024,
      checkComplete: () => true
    });

    assert.equal(result.sizeBytes, total);
    const stat = await fs.stat(finalPath);
    assert.equal(stat.size, total);
    await assert.rejects(() => fs.access(tempPath));
  });
});

test('rejects upload exceeding configured maxBytes and cleans up .part file', async () => {
  await withTempDir(async dir => {
    const tempPath = path.join(dir, 'huge.mp4.part');
    const finalPath = path.join(dir, 'huge.mp4');

    await assert.rejects(
      () =>
        streamUploadToDisk({
          source: Readable.from([Buffer.alloc(1024), Buffer.alloc(1024)]),
          targetDir: dir,
          tempPath,
          finalPath,
          expectedSize: null,
          maxBytes: 1500
        }),
      err => err instanceof UploadError && err.statusCode === 413 && err.code === 'LIMIT_EXCEEDED'
    );

    await assert.rejects(() => fs.access(tempPath));
    await assert.rejects(() => fs.access(finalPath));
  });
});

test('rejects truncated upload and cleans up .part file without finalizing', async () => {
  await withTempDir(async dir => {
    const tempPath = path.join(dir, 'partial.mp4.part');
    const finalPath = path.join(dir, 'partial.mp4');

    await assert.rejects(
      () =>
        streamUploadToDisk({
          source: Readable.from([Buffer.alloc(512)]),
          targetDir: dir,
          tempPath,
          finalPath,
          expectedSize: 1024,
          maxBytes: 4096,
          checkComplete: () => true
        }),
      err => err instanceof UploadError && err.statusCode === 400 && err.code === 'INCOMPLETE_UPLOAD'
    );

    await assert.rejects(() => fs.access(tempPath));
    await assert.rejects(() => fs.access(finalPath));
  });
});

test('rejects empty upload immediately', async () => {
  await withTempDir(async dir => {
    const tempPath = path.join(dir, 'empty.mp4.part');
    const finalPath = path.join(dir, 'empty.mp4');

    await assert.rejects(
      () =>
        streamUploadToDisk({
          source: Readable.from([]),
          targetDir: dir,
          tempPath,
          finalPath,
          expectedSize: 0,
          maxBytes: 4096
        }),
      err => err instanceof UploadError && err.statusCode === 400 && err.code === 'EMPTY_FILE'
    );

    await assert.rejects(() => fs.access(tempPath));
    await assert.rejects(() => fs.access(finalPath));
  });
});

test('cleans up .part file when upload is aborted mid-stream', async () => {
  await withTempDir(async dir => {
    const tempPath = path.join(dir, 'abort.mp4.part');
    const finalPath = path.join(dir, 'abort.mp4');
    const controller = new AbortController();

    async function* slowChunks() {
      yield Buffer.alloc(64 * 1024, 0x55);
      await new Promise(resolve => setTimeout(resolve, 10));
      controller.abort();
      yield Buffer.alloc(64 * 1024, 0x66);
    }

    await assert.rejects(
      () =>
        streamUploadToDisk({
          source: Readable.from(slowChunks()),
          targetDir: dir,
          tempPath,
          finalPath,
          expectedSize: 128 * 1024,
          maxBytes: 1024 * 1024,
          signal: controller.signal
        }),
      err => err instanceof UploadError && err.statusCode === 499 && err.code === 'ABORTED'
    );

    await assert.rejects(() => fs.access(tempPath));
    await assert.rejects(() => fs.access(finalPath));
  });
});

test('rejects declared upload exceeding maxBytes before reading body', async () => {
  await withTempDir(async dir => {
    const tempPath = path.join(dir, 'declared-huge.mp4.part');
    const finalPath = path.join(dir, 'declared-huge.mp4');

    await assert.rejects(
      () =>
        streamUploadToDisk({
          source: Readable.from([]),
          targetDir: dir,
          tempPath,
          finalPath,
          expectedSize: 11 * 1024 * 1024 * 1024,
          maxBytes: 10 * 1024 * 1024 * 1024
        }),
      err => err instanceof UploadError && err.statusCode === 413 && err.code === 'LIMIT_EXCEEDED'
    );
  });
});
