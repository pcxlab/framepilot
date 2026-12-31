import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProbe } from '../server/media.mjs';

test('normalizes every audio and video stream independently', () => {
  const media = normalizeProbe({ id: 'm1', name: 'sample.mkv', sizeBytes: 10 }, { format: { duration: '12.5', format_name: 'matroska' }, streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30/1' },
    { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo' },
    { index: 2, codec_type: 'audio', codec_name: 'opus', sample_rate: '48000', channels: 1 }
  ] });
  assert.equal(media.streams.length, 3);
  assert.deepEqual(media.streams.map(s => s.type), ['video', 'audio', 'audio']);
  assert.equal(media.streams[2].streamIndex, 2);
  assert.equal(media.durationSeconds, 12.5);
});
