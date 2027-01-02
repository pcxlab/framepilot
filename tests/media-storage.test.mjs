import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MEDIA_OWNERSHIP,
  MEDIA_STORAGE_KINDS,
  MEDIA_STORAGE_SCHEMA_VERSION,
  buildExternalReferenceStorageMetadata,
  buildManagedLocalStorageMetadata,
  inferLegacyMediaStorage,
  resolveMediaStorageMetadata,
  validateMediaStorageMetadata
} from '../server/media-storage.mjs';
import { scanWorkspaceStorage } from '../server/storage.mjs';

async function makeTempWorkspace(t, prefix = 'fp-m2-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

test('1. validates and normalizes explicit storage metadata cleanly', () => {
  const wsWin = 'C:\\FramePilot\\workspace';
  const managed = buildManagedLocalStorageMetadata({
    mediaPath: 'C:\\FramePilot\\workspace\\p1\\abc-clip.mp4',
    projectId: 'p1',
    workspaceRoot: wsWin,
    originPath: 'D:\\Recordings\\clip.mp4',
    provenance: 'upload_copy',
    platform: 'win32'
  });

  const vManaged = validateMediaStorageMetadata(managed, { platform: 'win32' });
  assert.equal(vManaged.valid, true);
  assert.equal(vManaged.errors.length, 0);
  assert.equal(vManaged.normalized.kind, 'project_managed_local');
  assert.equal(vManaged.normalized.ownership, 'managed');
  assert.equal(vManaged.normalized.provenance, 'upload_copy');
  assert.equal(vManaged.normalized.pathMode, 'absolute');
  assert.equal(vManaged.normalized.originPath, 'D:\\Recordings\\clip.mp4');
  assert.equal(vManaged.normalized.managedRelativePath, 'p1/abc-clip.mp4');

  const external = buildExternalReferenceStorageMetadata({
    originalPath: 'D:\\RawFootage\\camera.mov',
    platform: 'win32'
  });
  const vExt = validateMediaStorageMetadata(external, { platform: 'win32' });
  assert.equal(vExt.valid, true);
  assert.equal(vExt.normalized.kind, 'external_local_reference');
  assert.equal(vExt.normalized.ownership, 'external');
  assert.equal(vExt.normalized.provenance, 'external_reference');
  assert.equal(vExt.normalized.managedPath, null);

  assert.ok(MEDIA_STORAGE_KINDS.includes('legacy_unknown'));
  assert.ok(MEDIA_OWNERSHIP.includes('unknown'));
});

test('2 & 4-6. interprets legacy records without guessing ownership and separates physical owner from logical project', () => {
  const wsWin = 'C:\\FramePilot\\workspace';

  // Own project directory -> conclusively project-managed upload
  const ownMedia = { id: 'm1', name: 'own.mp4', path: 'c:\\framepilot\\workspace\\P1\\m1-own.mp4' };
  const ownMeta = inferLegacyMediaStorage(ownMedia, { projectId: 'p1', workspaceRoot: wsWin, platform: 'win32' });
  assert.equal(ownMeta.status, 'legacy_inferred');
  assert.equal(ownMeta.kind, 'project_managed_local');
  assert.equal(ownMeta.ownership, 'managed');
  assert.equal(ownMeta.referencingProjectId, 'p1');
  assert.equal(ownMeta.ownerProjectId, 'P1');
  assert.equal(ownMeta.managedRelativePath, 'P1/m1-own.mp4');

  // Another project's directory (Prod Validation -> Prod Ready Trial pattern) -> external to referencing project!
  const sharedMedia = { id: 'm2', name: 'shared.mp4', path: 'C:\\FramePilot\\workspace\\prod-orig\\m2-shared.mp4' };
  const sharedMeta = resolveMediaStorageMetadata(sharedMedia, { projectId: 'prod-val', workspaceRoot: wsWin, platform: 'win32' });
  assert.equal(sharedMeta.status, 'legacy_inferred');
  assert.equal(sharedMeta.kind, 'external_local_reference');
  assert.equal(sharedMeta.ownership, 'external');
  assert.equal(sharedMeta.referencingProjectId, 'prod-val');
  assert.equal(sharedMeta.ownerProjectId, 'prod-orig');
  assert.equal(sharedMeta.managedPath, null);

  // Outside workspace -> external reference with null ownerProjectId
  const extMedia = { id: 'm3', name: 'ext.mp4', path: 'E:\\External\\ext.mp4' };
  const extMeta = resolveMediaStorageMetadata(extMedia, { projectId: 'p1', workspaceRoot: wsWin, platform: 'win32' });
  assert.equal(extMeta.status, 'legacy_inferred');
  assert.equal(extMeta.kind, 'external_local_reference');
  assert.equal(extMeta.ownership, 'external');
  assert.equal(extMeta.ownerProjectId, null);

  // Ambiguous locations -> legacy_unknown, never guessed
  const relativeMeta = resolveMediaStorageMetadata({ id: 'm4', path: 'relative/clip.mp4' }, { projectId: 'p1', workspaceRoot: wsWin, platform: 'win32' });
  assert.equal(relativeMeta.status, 'legacy_unknown');
  assert.equal(relativeMeta.kind, 'legacy_unknown');
  assert.equal(relativeMeta.ownership, 'unknown');
  assert.equal(relativeMeta.pathMode, 'relative');

  const metaDirMeta = resolveMediaStorageMetadata({ id: 'm5', path: 'C:\\FramePilot\\workspace\\projects\\weird.mp4' }, { projectId: 'p1', workspaceRoot: wsWin, platform: 'win32' });
  assert.equal(metaDirMeta.status, 'legacy_unknown');
  assert.equal(metaDirMeta.ownership, 'unknown');

  const missingPathMeta = resolveMediaStorageMetadata({ id: 'm6', name: 'empty' }, { projectId: 'p1', workspaceRoot: wsWin, platform: 'win32' });
  assert.equal(missingPathMeta.status, 'legacy_unknown');
  assert.equal(missingPathMeta.ownership, 'unknown');

  const noRootMeta = resolveMediaStorageMetadata(ownMedia, { projectId: 'p1', workspaceRoot: null, platform: 'win32' });
  assert.equal(noRootMeta.status, 'legacy_unknown');
  assert.equal(noRootMeta.ownership, 'unknown');
});

test('3. malformed or contradictory optional metadata falls back safely without throwing', () => {
  const wsWin = 'C:\\FramePilot\\workspace';
  const baseMedia = { id: 'm1', name: 'clip.mp4', path: 'C:\\FramePilot\\workspace\\p1\\clip.mp4' };

  const badCases = [
    'not-an-object',
    [],
    { kind: 'cloud_s3', ownership: 'managed' },
    { kind: 'external_local_reference', ownership: 'managed' },
    { kind: 'project_managed_local', ownership: 'external' },
    { kind: 'project_managed_local', ownership: 'managed', provenance: 'teleport' },
    { kind: 'project_managed_local', ownership: 'managed', pathMode: 'magic' },
    { kind: 'project_managed_local', ownership: 'managed', managedRelativePath: '../escape.mp4' },
    { kind: 'project_managed_local', ownership: 'managed', originPath: 'bad\0path' }
  ];

  for (const badStorage of badCases) {
    const resolved = resolveMediaStorageMetadata(
      { ...baseMedia, storage: badStorage },
      { projectId: 'p1', workspaceRoot: wsWin, platform: 'win32' }
    );
    assert.equal(resolved.status, 'invalid_fallback');
    assert.ok(resolved.errors.length > 0);
    // Safe fallback still correctly infers actual path semantics
    assert.equal(resolved.kind, 'project_managed_local');
    assert.equal(resolved.ownership, 'managed');
  }

  // Unrecognized schemaVersion warns without failing validation
  const futureVer = resolveMediaStorageMetadata(
    {
      ...baseMedia,
      storage: { schemaVersion: '9.0.0', kind: 'project_managed_local', ownership: 'managed' }
    },
    { projectId: 'p1', workspaceRoot: wsWin, platform: 'win32' }
  );
  assert.equal(futureVer.status, 'explicit');
  assert.ok(futureVer.warnings.some(w => w.includes('9.0.0')));
});

test('7-9. storage scanner consumes both legacy and explicit metadata records without mutating them', async t => {
  const ws = await makeTempWorkspace(t);
  const ownedPath = path.join(ws, 'p1', 'owned.mp4');
  const explicitPath = path.join(ws, 'p1', 'explicit.mp4');
  await fs.mkdir(path.join(ws, 'p1'), { recursive: true });
  await fs.writeFile(ownedPath, Buffer.alloc(128));
  await fs.writeFile(explicitPath, Buffer.alloc(256));

  const explicitStorage = buildManagedLocalStorageMetadata({
    mediaPath: explicitPath,
    projectId: 'p1',
    workspaceRoot: ws,
    originPath: null,
    provenance: 'upload_copy'
  });

  const p1 = {
    id: 'p1',
    name: 'Project One',
    media: [
      { id: 'm-legacy', name: 'owned.mp4', path: ownedPath, sizeBytes: 128, streams: [] },
      { id: 'm-explicit', name: 'explicit.mp4', path: explicitPath, sizeBytes: 256, streams: [], storage: explicitStorage }
    ]
  };
  const p2 = {
    id: 'p2',
    name: 'Project Two (shares owned)',
    media: [
      { id: 'm-shared', name: 'owned.mp4', path: ownedPath, sizeBytes: 128, streams: [] }
    ]
  };

  await fs.mkdir(path.join(ws, 'projects'), { recursive: true });
  await fs.writeFile(path.join(ws, 'projects', 'p1.json'), JSON.stringify(p1, null, 2));
  await fs.writeFile(path.join(ws, 'projects', 'p2.json'), JSON.stringify(p2, null, 2));

  // Snapshot round-trip integrity check
  const roundTripped = JSON.parse(JSON.stringify(p1));
  assert.equal(roundTripped.media[1].storage.schemaVersion, MEDIA_STORAGE_SCHEMA_VERSION);
  assert.equal(roundTripped.media[0].storage, undefined);

  const report = await scanWorkspaceStorage({ workspaceRoot: ws });
  const rLegacy = report.references.find(r => r.projectId === 'p1' && r.mediaId === 'm-legacy');
  const rExplicit = report.references.find(r => r.projectId === 'p1' && r.mediaId === 'm-explicit');
  const rShared = report.references.find(r => r.projectId === 'p2' && r.mediaId === 'm-shared');

  assert.equal(rLegacy.storageMetadata.status, 'legacy_inferred');
  assert.equal(rLegacy.storageMetadata.ownership, 'managed');
  assert.equal(rLegacy.storageMetadata.ownerProjectId, 'p1');

  assert.equal(rExplicit.storageMetadata.status, 'explicit');
  assert.equal(rExplicit.storageMetadata.kind, 'project_managed_local');
  assert.equal(rExplicit.storageMetadata.ownership, 'managed');
  assert.equal(rExplicit.storageMetadata.ownerProjectId, 'p1');

  // Shared cross-project reference explicitly marked external to p2 while preserving ownerProjectId = p1
  assert.equal(rShared.storageMetadata.status, 'legacy_inferred');
  assert.equal(rShared.storageMetadata.kind, 'external_local_reference');
  assert.equal(rShared.storageMetadata.ownership, 'external');
  assert.equal(rShared.storageMetadata.referencingProjectId, 'p2');
  assert.equal(rShared.storageMetadata.ownerProjectId, 'p1');
  assert.equal(rShared.classification, 'shared_across_projects');

  // Original media record without storage metadata remains untouched on disk
  const diskP1 = JSON.parse(await fs.readFile(path.join(ws, 'projects', 'p1.json'), 'utf8'));
  assert.equal('storage' in diskP1.media[0], false);
});
