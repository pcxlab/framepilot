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
  assert.equal(media.streams[0].role, 'unassigned-video');
  assert.equal(media.streams[1].role, 'unassigned-audio');
});

test('preserves detailed video, audio, timing and disposition metadata', () => {
  const media = normalizeProbe({ id: 'm2', name: 'capture.mov', sizeBytes: 99 }, {
    format: { duration: '42', bit_rate: '5000000', format_name: 'mov,mp4', format_long_name: 'QuickTime / MOV' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'hevc', codec_long_name: 'H.265 / HEVC', profile: 'Main', width: 3840, height: 2160, pix_fmt: 'yuv420p', avg_frame_rate: '30000/1001', r_frame_rate: '30/1', time_base: '1/30000', start_time: '0.04', bit_rate: '4200000', disposition: { default: 1, attached_pic: 0 }, tags: { language: 'eng', title: 'Camera' } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo', bits_per_sample: 16, time_base: '1/48000', disposition: { default: 0 } }
    ]
  });
  assert.equal(media.formatLongName, 'QuickTime / MOV');
  assert.equal(media.totalBitRate, 5_000_000);
  assert.equal(media.streams[0].codecLongName, 'H.265 / HEVC');
  assert.equal(media.streams[0].pixelFormat, 'yuv420p');
  assert.equal(media.streams[0].frameRate, '30000/1001');
  assert.equal(media.streams[0].disposition.default, true);
  assert.equal(media.streams[0].title, 'Camera');
  assert.equal(media.streams[1].bitsPerSample, 16);
  assert.equal(media.streams[1].channelLayout, 'stereo');
});

test('handles missing and malformed optional metadata safely', () => {
  const media = normalizeProbe({ id: 'm3', name: 'unknown.bin', sizeBytes: 1 }, { streams: [{ index: 4, codec_type: 'data', codec_name: 'bin_data', duration: 'N/A', bit_rate: 'N/A' }] });
  assert.equal(media.durationSeconds, null);
  assert.equal(media.streams[0].durationSeconds, null);
  assert.equal(media.streams[0].bitRate, null);
  assert.equal(media.streams[0].role, 'unassigned');
});
