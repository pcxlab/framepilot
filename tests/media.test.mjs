import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProbe } from '../server/media.mjs';
import { createInitialPlan } from '../server/agent.mjs';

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
  assert.equal(media.streams[0].category, null);
  assert.equal(media.streams[0].priority, null);
  assert.equal(media.streams[0].syncReference, false);
  assert.equal(media.streams[1].category, null);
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
  assert.equal(media.streams[0].category, null);
  assert.equal(media.streams[0].priority, null);
});

test('deterministic planner reports production classification state and honest sync/render gates', () => {
  const plan = createInitialPlan({
    id: 'p1',
    name: 'Demo',
    media: [
      {
        id: 'm1',
        name: 'cam.mp4',
        streams: [
          { id: 's0', streamIndex: 0, type: 'video', category: 'presenter', priority: 'primary', syncReference: false, enabled: true, width: 1920, height: 1080 },
          { id: 's1', streamIndex: 1, type: 'audio', category: null, priority: null, syncReference: false, enabled: true, sampleRate: 48000, channels: 2 },
          { id: 's2', streamIndex: 2, type: 'audio', category: null, priority: null, syncReference: false, enabled: false, sampleRate: 48000, channels: 2 }
        ]
      }
    ]
  }, { instruction: 'Cut a clean tutorial from cam.mp4' });

  assert.equal(plan.mode, 'deterministic-local');
  assert.equal(plan.instruction, 'Cut a clean tutorial from cam.mp4');
  assert.equal(plan.stats.enabledStreams, 2);
  assert.equal(plan.stats.excludedStreams, 1);
  assert.equal(plan.stats.unclassifiedEnabled, 1);
  assert.equal(plan.tasks.find(t => t.id === 'inspect').status, 'complete');
  assert.equal(plan.tasks.find(t => t.id === 'classify').status, 'needs_input');
  assert.equal(plan.tasks.find(t => t.id === 'sync').status, 'unavailable');
  assert.equal(plan.tasks.find(t => t.id === 'render').status, 'unavailable');
  assert.ok(plan.questions.some(q => q.id === 'q-unclassified-streams'));
  assert.ok(plan.toolLog.length >= 4);
});

test('deterministic planner treats video-only projects as valid and unlocks approval', () => {
  const plan = createInitialPlan({
    id: 'p2',
    name: 'Screen Only',
    media: [
      {
        id: 'm1',
        name: 'screen.mp4',
        streams: [
          { id: 's0', streamIndex: 0, type: 'video', category: 'screen', priority: 'primary', syncReference: false, enabled: true, width: 1920, height: 1080 }
        ]
      }
    ],
    agentState: { instruction: 'Silent demo', answers: {}, approvals: { 'approve-inventory': 'approved' } }
  });

  assert.equal(plan.stats.unclassifiedEnabled, 0);
  assert.equal(plan.stats.audioCategoryCount, 0);
  assert.equal(plan.stats.screenCategoryCount, 1);
  assert.equal(plan.tasks.find(t => t.id === 'classify').status, 'complete');
  assert.equal(plan.tasks.find(t => t.id === 'confirm-inventory').status, 'complete');
  assert.equal(plan.approvals.find(a => a.id === 'approve-inventory').status, 'approved');
});
