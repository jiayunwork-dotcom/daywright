import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  isMapFile,
  listRelativeFiles,
  mergeGenerationIntoPublishDir,
  pruneGenerations,
  readReleaseState,
  removeMapFiles,
  retainPreviousGeneration,
  snapshotGeneration,
  writeReleaseState,
} from './releaseRetention.js';

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), `daywright-${prefix}-`));
}

async function writeFile(root, relativePath, content) {
  const target = path.join(root, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

test('isMapFile recognises standalone source maps by suffix', () => {
  assert.equal(isMapFile('assets/app-abc.js.map'), true);
  assert.equal(isMapFile('assets/app-abc.JS.MAP'), false);
  assert.equal(isMapFile('assets/app-abc.js'), false);
  assert.equal(isMapFile('assets/app-abc.js.map.bak'), false);
});

test('listRelativeFiles returns sorted POSIX relative paths and can exclude maps', async () => {
  const root = await makeTempDir('list');
  await writeFile(root, 'assets/b.js', 'b');
  await writeFile(root, 'assets/a.js.map', 'map');
  await writeFile(root, 'manifest.json', '{}');

  const all = await listRelativeFiles(root);
  assert.deepEqual(all, ['assets/a.js.map', 'assets/b.js', 'manifest.json']);

  const withoutMaps = await listRelativeFiles(root, { excludeMaps: true });
  assert.deepEqual(withoutMaps, ['assets/b.js', 'manifest.json']);
});

test('removeMapFiles deletes every map below the root and reports paths', async () => {
  const root = await makeTempDir('remove-maps');
  await writeFile(root, 'assets/a.js', 'code');
  await writeFile(root, 'assets/a.js.map', '{}');
  await writeFile(root, 'nested/b.css.map', '{}');

  const removed = await removeMapFiles(root);
  assert.deepEqual(removed, ['assets/a.js.map', 'nested/b.css.map']);
  assert.equal(
    await fs
      .access(path.join(root, 'assets/a.js.map'))
      .then(() => true)
      .catch(() => false),
    false,
  );
  assert.equal(
    await fs
      .access(path.join(root, 'assets/a.js'))
      .then(() => true)
      .catch(() => false),
    true,
  );
});

test('snapshotGeneration mirrors publishable files but never maps', async () => {
  const buildDir = await makeTempDir('build');
  const generationDir = path.join(await makeTempDir('store'), 'g1');
  await writeFile(buildDir, 'assets/app-1.js', 'app');
  await writeFile(buildDir, 'assets/app-1.js.map', 'map');
  await writeFile(buildDir, 'manifest.json', '{"latest":true}');

  const files = await snapshotGeneration({ buildDir, generationDir });
  assert.deepEqual(files, ['assets/app-1.js', 'manifest.json']);
  assert.equal(await fs.readFile(path.join(generationDir, 'assets/app-1.js'), 'utf8'), 'app');
  await assert.rejects(fs.access(path.join(generationDir, 'assets/app-1.js.map')));
});

test('mergeGenerationIntoPublishDir skips the latest manifest and maps and never overwrites', async () => {
  const source = await makeTempDir('prev-gen');
  const target = await makeTempDir('current-build');
  await writeFile(source, 'manifest.json', '{"version":"prev"}');
  await writeFile(source, 'assets/old-chunk-1.js', 'old-bytes');
  await writeFile(source, 'assets/old-chunk-1.js.map', 'old-map');
  // Same content-hashed URL already produced by the current build must win.
  await writeFile(target, 'assets/shared-abc.js', 'current-bytes');
  await writeFile(source, 'assets/shared-abc.js', 'same-content');

  const merged = await mergeGenerationIntoPublishDir({ sourceDir: source, targetDir: target });
  assert.deepEqual(merged.sort(), ['assets/old-chunk-1.js']);
  assert.equal(await fs.readFile(path.join(target, 'manifest.json'), 'utf8').catch(() => 'MISSING'), 'MISSING');
  assert.equal(await fs.readFile(path.join(target, 'assets/shared-abc.js'), 'utf8'), 'current-bytes');
  assert.equal(await fs.readFile(path.join(target, 'assets/old-chunk-1.js'), 'utf8'), 'old-bytes');
  await assert.rejects(fs.access(path.join(target, 'assets/old-chunk-1.js.map')));
});

test('pruneGenerations keeps only the requested generation directories', async () => {
  const store = await makeTempDir('prune');
  const generations = path.join(store, 'generations');
  for (const id of ['g1', 'g2', 'g3', 'other']) {
    await fs.mkdir(path.join(generations, id), { recursive: true });
    await fs.writeFile(path.join(generations, id, 'marker'), id);
  }

  const pruned = await pruneGenerations(generations, ['g3', 'g2']);
  assert.deepEqual(pruned, ['g1']);
  assert.ok(await fs.access(path.join(generations, 'g2')).then(() => true));
  assert.ok(await fs.access(path.join(generations, 'g3')).then(() => true));
  // Non-generation directories are left alone.
  assert.ok(await fs.access(path.join(generations, 'other')).then(() => true));
});

test('release state round-trips and tolerates a missing file', async () => {
  const stateDir = await makeTempDir('state');
  assert.equal(await readReleaseState(stateDir), null);
  await writeReleaseState(stateDir, { sequence: 1, currentId: 'g1' });
  assert.deepEqual(await readReleaseState(stateDir), { sequence: 1, currentId: 'g1' });
});

test('three build cycles retain the previous generation and evict the first', async () => {
  const root = await makeTempDir('cycles');
  const buildDir = path.join(root, 'public/build');
  const stateDir = path.join(root, 'storage/build-releases');

  // Simulate Vite emptying outDir and writing one generation per build.
  async function simulateBuild(generation) {
    await fs.rm(buildDir, { recursive: true, force: true });
    await fs.mkdir(path.join(buildDir, 'assets'), { recursive: true });
    await writeFile(buildDir, 'manifest.json', JSON.stringify({ generation }));
    await writeFile(buildDir, `assets/app-${generation}.js`, `app-${generation}-bytes`);
    await writeFile(buildDir, `assets/Notification-${generation}.js`, `notification-${generation}-bytes`);
    await writeFile(buildDir, `assets/Notification-${generation}.css`, `notification-css-${generation}`);
    // Builds with Sentry configured would briefly emit maps; the cycle must purge them.
    await writeFile(buildDir, `assets/Notification-${generation}.js.map`, '{}');
    return retainPreviousGeneration({ buildDir, stateDir });
  }

  const first = await simulateBuild('v1');
  assert.equal(first.currentId, 'g1');
  assert.equal(first.previousId, null);
  assert.deepEqual(first.removedMaps.sort(), ['assets/Notification-v1.js.map']);
  const afterFirst = await listRelativeFiles(buildDir);
  assert.ok(afterFirst.some((f) => f === 'assets/Notification-v1.js'));
  assert.ok(!afterFirst.some((f) => f.endsWith('.map')));

  const second = await simulateBuild('v2');
  assert.equal(second.currentId, 'g2');
  assert.equal(second.previousId, 'g1');
  // The open v1 page still gets its exact original bytes.
  assert.equal(await fs.readFile(path.join(buildDir, 'assets/Notification-v1.js'), 'utf8'), 'notification-v1-bytes');
  assert.equal(await fs.readFile(path.join(buildDir, 'assets/Notification-v1.css'), 'utf8'), 'notification-css-v1');
  assert.equal(await fs.readFile(path.join(buildDir, 'assets/app-v1.js'), 'utf8'), 'app-v1-bytes');
  // The manifest always describes the newest build.
  assert.equal(JSON.parse(await fs.readFile(path.join(buildDir, 'manifest.json'), 'utf8')).generation, 'v2');

  const third = await simulateBuild('v3');
  assert.equal(third.currentId, 'g3');
  assert.equal(third.previousId, 'g2');
  // After the third successful build, v1-only files have left publication.
  await assert.rejects(fs.access(path.join(buildDir, 'assets/Notification-v1.js')));
  await assert.rejects(fs.access(path.join(buildDir, 'assets/app-v1.js')));
  await assert.rejects(fs.access(path.join(buildDir, 'assets/Notification-v1.css')));
  // v2 and v3 references remain readable with original bytes.
  assert.equal(await fs.readFile(path.join(buildDir, 'assets/Notification-v2.js'), 'utf8'), 'notification-v2-bytes');
  assert.equal(await fs.readFile(path.join(buildDir, 'assets/Notification-v2.css'), 'utf8'), 'notification-css-v2');
  assert.equal(await fs.readFile(path.join(buildDir, 'assets/Notification-v3.js'), 'utf8'), 'notification-v3-bytes');
  assert.equal(JSON.parse(await fs.readFile(path.join(buildDir, 'manifest.json'), 'utf8')).generation, 'v3');

  // The private store keeps only g2/g3 and never holds maps.
  const generations = await fs.readdir(path.join(stateDir, 'generations'));
  assert.deepEqual(generations.sort(), ['g2', 'g3']);
  const storedMaps = await listRelativeFiles(path.join(stateDir, 'generations'), { excludeMaps: false });
  assert.ok(!storedMaps.some((f) => f.endsWith('.map')));

  const state = await readReleaseState(stateDir);
  assert.equal(state.sequence, 3);
  assert.equal(state.currentId, 'g3');
});

test('retention is scoped to the build and state directories', async () => {
  const root = await makeTempDir('scope');
  const publicDir = path.join(root, 'public');
  const buildDir = path.join(publicDir, 'build');
  const packagesMap = path.join(publicDir, 'packages', 'vendor', 'lib.js.map');
  await fs.mkdir(path.dirname(packagesMap), { recursive: true });
  await fs.writeFile(packagesMap, '{"sources":["vendor.js"]}');
  await writeFile(buildDir, 'assets/app-g1.js', 'x');
  const stateDir = path.join(root, 'storage', 'build-releases');

  await retainPreviousGeneration({ buildDir, stateDir });

  // Bundled third-party resources under public/packages are never touched.
  assert.equal(await fs.readFile(packagesMap, 'utf8'), '{"sources":["vendor.js"]}');
  assert.ok(await fs.access(path.join(publicDir, 'packages', 'vendor', 'lib.js.map')).then(() => true));
});
