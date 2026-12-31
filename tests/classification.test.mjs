import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStreamClassificationPatch,
  migrateLegacyRole,
  migrateProjectClassification,
  summarizeProductionSources
} from '../server/classification.mjs';
import { createInitialPlan } from '../server/agent.mjs';

function makeBuildTestFixture() {
  return {
    id: 'build-test',
    name: 'Build Test 3 files',
    media: [
      {
        id: 'screen',
        name: 'bandicam_screen.mp4',
        streams: [
          { id: 'screen:0', streamIndex: 0, type: 'video', enabled: true, category: null, priority: null, syncReference: false, sourceLabel: null },
          { id: 'screen:1', streamIndex: 1, type: 'audio', enabled: true, category: null, priority: null, syncReference: false, sourceLabel: null }
        ]
      },
      {
        id: 'webcam',
        name: 'bandicam_webcam.mp4',
        streams: [
          { id: 'webcam:0', streamIndex: 0, type: 'video', enabled: true, category: null, priority: null, syncReference: false, sourceLabel: null }
        ]
      },
      {
        id: 'nokia',
        name: 'Nokia_Face_Audio.mp4',
        streams: [
          { id: 'nokia:0', streamIndex: 0, type: 'video', enabled: true, category: null, priority: null, syncReference: false, sourceLabel: null },
          { id: 'nokia:1', streamIndex: 1, type: 'audio', enabled: true, category: null, priority: null, syncReference: false, sourceLabel: null }
        ]
      }
    ]
  };
}

test('classifies multi-stream files independently across Audio, Screen, and Presenter', () => {
  const project = makeBuildTestFixture();
  const sScreenV = project.media[0].streams[0];
  const sScreenA = project.media[0].streams[1];
  const sWebcamV = project.media[1].streams[0];
  const sNokiaV = project.media[2].streams[0];
  const sNokiaA = project.media[2].streams[1];

  applyStreamClassificationPatch(project, sScreenA, { category: 'audio', priority: 'primary', sourceLabel: 'Focusrite' });
  applyStreamClassificationPatch(project, sNokiaA, { category: 'audio', priority: 'secondary' });
  applyStreamClassificationPatch(project, sScreenV, { category: 'screen', priority: 'primary' });
  applyStreamClassificationPatch(project, sNokiaV, { category: 'presenter', priority: 'primary' });
  applyStreamClassificationPatch(project, sWebcamV, { category: 'presenter', priority: 'secondary' });

  const summary = summarizeProductionSources(project);
  assert.equal(summary.classificationReady, true);
  assert.equal(summary.unclassifiedEnabled, 0);
  assert.equal(summary.categories.audio.primary.streamId, 'screen:1');
  assert.equal(summary.categories.audio.primary.sourceLabel, 'Focusrite');
  assert.equal(summary.categories.audio.secondaries.length, 1);
  assert.equal(summary.categories.audio.secondaries[0].streamId, 'nokia:1');
  assert.equal(summary.categories.screen.primary.streamId, 'screen:0');
  assert.equal(summary.categories.presenter.primary.streamId, 'nokia:0');
  assert.equal(summary.categories.presenter.secondaries[0].streamId, 'webcam:0');
  // Primary never auto-sets sync reference
  assert.equal(summary.syncReference, null);
});

test('promoting another source to Primary automatically demotes the previous Primary to Secondary', () => {
  const project = makeBuildTestFixture();
  const sNokiaV = project.media[2].streams[0];
  const sWebcamV = project.media[1].streams[0];

  applyStreamClassificationPatch(project, sNokiaV, { category: 'presenter', priority: 'primary' });
  const { changedStreams } = applyStreamClassificationPatch(project, sWebcamV, { category: 'presenter', priority: 'primary' });

  assert.equal(sWebcamV.priority, 'primary');
  assert.equal(sNokiaV.priority, 'secondary');
  assert.equal(sNokiaV.enabled, true);
  assert.equal(changedStreams.length, 2);
});

test('allows multiple Secondary sources in the same category and validates stream type compatibility', () => {
  const project = {
    id: 'multi',
    name: 'Multi Mic',
    media: [
      {
        id: 'm1',
        name: 'mics.mkv',
        streams: [
          { id: 'a0', streamIndex: 0, type: 'audio', enabled: true, category: null, priority: null, syncReference: false },
          { id: 'a1', streamIndex: 1, type: 'audio', enabled: true, category: null, priority: null, syncReference: false },
          { id: 'a2', streamIndex: 2, type: 'audio', enabled: true, category: null, priority: null, syncReference: false },
          { id: 'a3', streamIndex: 3, type: 'audio', enabled: true, category: null, priority: null, syncReference: false }
        ]
      }
    ]
  };

  for (const s of project.media[0].streams) {
    applyStreamClassificationPatch(project, s, { category: 'audio' });
  }
  const summary = summarizeProductionSources(project);
  assert.equal(summary.categories.audio.primaryCount, 1);
  assert.equal(summary.categories.audio.secondaryCount, 3);

  assert.throws(
    () => applyStreamClassificationPatch(project, project.media[0].streams[0], { category: 'screen' }),
    /not valid for a audio stream/
  );
});

test('sync reference is completely independent of category and priority', () => {
  const project = makeBuildTestFixture();
  const sScreenA = project.media[0].streams[1];
  const sNokiaA = project.media[2].streams[1];
  const sWebcamV = project.media[1].streams[0];

  applyStreamClassificationPatch(project, sScreenA, { category: 'audio', priority: 'primary' });
  applyStreamClassificationPatch(project, sNokiaA, { category: 'audio', priority: 'secondary' });
  assert.equal(sScreenA.syncReference, false);

  // Secondary audio can be sync reference
  applyStreamClassificationPatch(project, sNokiaA, { syncReference: true });
  assert.equal(sNokiaA.syncReference, true);
  assert.equal(sNokiaA.priority, 'secondary');
  assert.equal(sScreenA.priority, 'primary');

  // Reassigning sync reference to an eligible video stream clears the previous one
  applyStreamClassificationPatch(project, sWebcamV, { syncReference: true });
  assert.equal(sWebcamV.syncReference, true);
  assert.equal(sNokiaA.syncReference, false);
  assert.equal(sWebcamV.category, null);

  const plan = createInitialPlan(project);
  const syncTask = plan.tasks.find(t => t.id === 'sync');
  assert.equal(syncTask.status, 'needs_input');
  assert.match(syncTask.detail, /Run synchronization/);
});

test('migrates legacy stream roles cleanly, preserves legacyRole, and resolves duplicate Primaries', () => {
  assert.deepEqual(migrateLegacyRole('primary-audio', 'audio'), { category: 'audio', priority: 'primary', syncReference: false });
  assert.deepEqual(migrateLegacyRole('backup-audio', 'audio'), { category: 'audio', priority: 'secondary', syncReference: false });
  assert.deepEqual(migrateLegacyRole('sync-reference', 'audio'), { category: null, priority: null, syncReference: true });
  assert.deepEqual(migrateLegacyRole('screen-recording', 'video'), { category: 'screen', priority: 'primary', syncReference: false });
  assert.deepEqual(migrateLegacyRole('presenter-camera', 'video'), { category: 'presenter', priority: 'primary', syncReference: false });
  assert.deepEqual(migrateLegacyRole('b-roll', 'video'), { category: 'presenter', priority: 'secondary', syncReference: false });

  const legacyProject = {
    id: 'legacy',
    name: 'Legacy Trial',
    media: [
      {
        id: 'm1',
        name: 'cam1.mp4',
        streams: [
          { id: 's0', streamIndex: 0, type: 'video', enabled: true, role: 'presenter-camera' },
          { id: 's1', streamIndex: 1, type: 'audio', enabled: true, role: 'primary-audio' }
        ]
      },
      {
        id: 'm2',
        name: 'cam2.mp4',
        streams: [
          { id: 's2', streamIndex: 0, type: 'video', enabled: true, role: 'presenter-camera' },
          { id: 's3', streamIndex: 1, type: 'audio', enabled: true, role: 'sync-reference' }
        ]
      }
    ]
  };

  const { migrated } = migrateProjectClassification(legacyProject);
  assert.equal(migrated, true);
  assert.equal(legacyProject.media[0].streams[0].category, 'presenter');
  assert.equal(legacyProject.media[0].streams[0].priority, 'primary');
  assert.equal(legacyProject.media[0].streams[0].legacyRole, 'presenter-camera');
  // Second legacy presenter-camera automatically demotes to secondary
  assert.equal(legacyProject.media[1].streams[0].category, 'presenter');
  assert.equal(legacyProject.media[1].streams[0].priority, 'secondary');
  // Legacy sync-reference preserves syncReference independently
  assert.equal(legacyProject.media[1].streams[1].syncReference, true);
  assert.equal(legacyProject.media[1].streams[1].category, null);

  // Second run is idempotent
  const secondPass = migrateProjectClassification(legacyProject);
  assert.equal(secondPass.migrated, false);
});

test('supports audio-only projects as valid', () => {
  const project = {
    id: 'audio-only',
    name: 'Podcast',
    media: [
      {
        id: 'm1',
        name: 'host.wav',
        streams: [
          { id: 'a0', streamIndex: 0, type: 'audio', enabled: true, category: 'audio', priority: 'primary', syncReference: false }
        ]
      }
    ]
  };
  const summary = summarizeProductionSources(project);
  assert.equal(summary.classificationReady, true);
  assert.equal(summary.categories.screen.total, 0);
  assert.equal(summary.categories.presenter.total, 0);
});

test('editing or clearing sourceLabel preserves category, priority, enabled state, and syncReference', () => {
  const project = makeBuildTestFixture();
  const sScreenA = project.media[0].streams[1];
  const sNokiaA = project.media[2].streams[1];

  applyStreamClassificationPatch(project, sScreenA, {
    category: 'audio',
    priority: 'primary',
    syncReference: true,
    sourceLabel: 'Focusrite'
  });
  applyStreamClassificationPatch(project, sNokiaA, {
    category: 'audio',
    priority: 'secondary'
  });

  // Rename label on Primary audio stream
  const { changedStreams } = applyStreamClassificationPatch(project, sScreenA, {
    sourceLabel: '  USB Interface  '
  });
  assert.equal(changedStreams.length, 1);
  assert.equal(sScreenA.sourceLabel, 'USB Interface');
  assert.equal(sScreenA.category, 'audio');
  assert.equal(sScreenA.priority, 'primary');
  assert.equal(sScreenA.enabled, true);
  assert.equal(sScreenA.syncReference, true);
  assert.equal(sNokiaA.priority, 'secondary');

  // Clear label with empty/whitespace string
  applyStreamClassificationPatch(project, sScreenA, { sourceLabel: '   ' });
  assert.equal(sScreenA.sourceLabel, null);
  assert.equal(sScreenA.category, 'audio');
  assert.equal(sScreenA.priority, 'primary');
  assert.equal(sScreenA.enabled, true);
  assert.equal(sScreenA.syncReference, true);

  // Set label back, serialize & migrate to simulate app restart persistence
  applyStreamClassificationPatch(project, sScreenA, { sourceLabel: 'Focusrite Scarlett' });
  const reloaded = JSON.parse(JSON.stringify(project));
  const { migrated } = migrateProjectClassification(reloaded);
  assert.equal(migrated, false);
  assert.equal(reloaded.media[0].streams[1].sourceLabel, 'Focusrite Scarlett');
  assert.equal(reloaded.media[0].streams[1].syncReference, true);

  // Editing label on an unclassified stream keeps it unclassified
  const sWebcamV = project.media[1].streams[0];
  applyStreamClassificationPatch(project, sWebcamV, { sourceLabel: 'Logi Webcam' });
  assert.equal(sWebcamV.sourceLabel, 'Logi Webcam');
  assert.equal(sWebcamV.category, null);
  assert.equal(sWebcamV.priority, null);
  assert.equal(sWebcamV.enabled, true);
  assert.equal(sWebcamV.syncReference, false);
});
