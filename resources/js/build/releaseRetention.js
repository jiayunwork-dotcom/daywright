/**
 * Rolling release retention for the Vite build output in `public/build`.
 *
 * Vite empties `outDir` at the start of every build, so a page that was opened
 * against an older release keeps pointing at content-hashed URLs (for example the
 * lazily loaded notification chunk) that no longer exist after the next build.
 *
 * This module keeps a private, per-generation mirror of every successful build
 * outside the published directory and, after each build, merges the immediately
 * previous generation back into `public/build`. The published directory therefore
 * always contains:
 *
 *   - the current generation (including the latest `manifest.json`), and
 *   - every publishable file still referenced by the previous generation.
 *
 * Generations older than the previous one are pruned, which makes the files that
 * were only referenced by the first generation leave the published set after the
 * third successful build, while files shared by the second and third generations
 * keep the same URL and byte content (Vite/Rollup content hashes guarantee that a
 * shared URL means identical bytes).
 *
 * Source maps are diagnostic-only material for Sentry and are never part of the
 * published set: snapshots exclude `*.map` files and a final sweep removes any
 * stray maps from `public/build`. The Sentry Vite plugin runs its `writeBundle`
 * upload before this plugin's `closeBundle` merge, so the Sentry upload only ever
 * sees the current build's artifacts.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export const MAP_FILE_SUFFIX = '.map';
export const MANIFEST_FILE_NAME = 'manifest.json';
export const STATE_FILE_NAME = 'release-state.json';
export const GENERATIONS_DIR_NAME = 'generations';

/**
 * Files that are not content-addressed and must never be restored from an older
 * generation. The manifest always describes the latest build.
 */
const ROOT_SINGLETON_FILES = new Set([MANIFEST_FILE_NAME]);

export function isMapFile(relativePath) {
  return relativePath.split(path.sep).pop()?.endsWith(MAP_FILE_SUFFIX) === true;
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/');
}

/**
 * List every regular file under `root`, returning POSIX-style paths relative to
 * `root` and sorted for deterministic output.
 */
export async function listRelativeFiles(root, { excludeMaps = false } = {}) {
  const files = [];

  async function walk(directory, relativePrefix) {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }

    for (const entry of entries) {
      const relativePath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      const absolutePath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        await walk(absolutePath, relativePath);
      } else if (entry.isFile()) {
        const posixPath = toPosix(relativePath);
        if (excludeMaps && isMapFile(posixPath)) continue;
        files.push(posixPath);
      }
    }
  }

  await walk(root, '');
  return files.sort();
}

/**
 * Recursively delete every standalone source map under `root`. Returns the removed
 * POSIX-relative paths. This is the final enforcement of the rule that generated
 * maps are never published under `public/build`.
 */
export async function removeMapFiles(root) {
  const mapFiles = await listRelativeFiles(root, { excludeMaps: false });
  const removed = [];

  for (const relativePath of mapFiles) {
    if (!isMapFile(relativePath)) continue;
    await fs.rm(path.join(root, relativePath), { force: true });
    removed.push(relativePath);
  }

  return removed.sort();
}

/**
 * Mirror the current build output into a private generation directory. Map files
 * are intentionally excluded: maps are consumed by the Sentry upload during
 * `writeBundle` and must never be retained as publishable (or restorable) assets.
 */
export async function snapshotGeneration({ buildDir, generationDir }) {
  await fs.mkdir(generationDir, { recursive: true });
  const files = await listRelativeFiles(buildDir, { excludeMaps: true });

  for (const relativePath of files) {
    const target = path.join(generationDir, relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(buildDir, relativePath), target);
  }

  return files;
}

/**
 * Restore the previous generation's publishable files into the published build
 * directory. Existing files (the freshly built current generation) win: hashed
 * URLs are content-addressed, so a same-named file is byte-identical and copying
 * is unnecessary. Root singletons such as `manifest.json` and every map are
 * skipped.
 */
export async function mergeGenerationIntoPublishDir({ sourceDir, targetDir }) {
  const files = await listRelativeFiles(sourceDir, { excludeMaps: true });
  const merged = [];

  for (const relativePath of files) {
    if (ROOT_SINGLETON_FILES.has(relativePath)) continue;

    const target = path.join(targetDir, relativePath);
    if (await pathExists(target)) continue;

    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(sourceDir, relativePath), target);
    merged.push(relativePath);
  }

  return merged.sort();
}

export async function readReleaseState(stateDir) {
  const stateFile = path.join(stateDir, STATE_FILE_NAME);
  try {
    const raw = await fs.readFile(stateFile, 'utf8');
    const state = JSON.parse(raw);
    return state && typeof state === 'object' ? state : null;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeReleaseState(stateDir, state) {
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(path.join(stateDir, STATE_FILE_NAME), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/**
 * Remove generation mirrors that are no longer needed. After build N the store
 * keeps generation N (current) and N-1 (the generation still served to already
 * open pages). Everything older is pruned.
 */
export async function pruneGenerations(generationsDir, keepIds) {
  const keep = new Set(keepIds.filter(Boolean));
  const pruned = [];

  let entries;
  try {
    entries = await fs.readdir(generationsDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return pruned;
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^g\d+/.test(entry.name) || keep.has(entry.name)) continue;
    await fs.rm(path.join(generationsDir, entry.name), { recursive: true, force: true });
    pruned.push(entry.name);
  }

  return pruned.sort();
}

/**
 * Run one release-retention cycle after a successful build.
 *
 * @param {object} options
 * @param {string} options.buildDir Absolute path to the published Vite outDir.
 * @param {string} options.stateDir Absolute path to the private ledger/mirror root.
 * @param {() => number} [options.now] Clock injectable for tests.
 * @returns {Promise<{currentId: string, previousId: string|null, retainedFiles: string[], prunedIds: string[], removedMaps: string[]}>}
 */
export async function retainPreviousGeneration({ buildDir, stateDir, now = () => Date.now() }) {
  await fs.mkdir(buildDir, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });

  const generationsDir = path.join(stateDir, GENERATIONS_DIR_NAME);
  await fs.mkdir(generationsDir, { recursive: true });

  // Defensive enforcement: no generated standalone map may be published. In the
  // normal pipeline maps are either never generated (no Sentry token) or removed
  // by the Sentry plugin after a successful upload.
  const removedMaps = await removeMapFiles(buildDir);

  const previousState = await readReleaseState(stateDir);
  const sequence =
    Number.isInteger(previousState?.sequence) && previousState.sequence > 0 ? previousState.sequence + 1 : 1;
  const currentId = `g${sequence}`;
  const predecessorId = typeof previousState?.currentId === 'string' ? previousState.currentId : null;

  const currentGenerationDir = path.join(generationsDir, currentId);
  await fs.rm(currentGenerationDir, { recursive: true, force: true });
  await snapshotGeneration({ buildDir, generationDir: currentGenerationDir });

  let previousId = null;
  let retainedFiles = [];
  if (predecessorId) {
    const predecessorDir = path.join(generationsDir, predecessorId);
    if (await pathExists(predecessorDir)) {
      previousId = predecessorId;
      retainedFiles = await mergeGenerationIntoPublishDir({
        sourceDir: predecessorDir,
        targetDir: buildDir,
      });
    }
  }

  const prunedIds = await pruneGenerations(generationsDir, [currentId, previousId]);

  await writeReleaseState(stateDir, {
    schemaVersion: 1,
    sequence,
    currentId,
    previousId,
    updatedAt: new Date(now()).toISOString(),
  });

  return { currentId, previousId, retainedFiles, prunedIds, removedMaps };
}

/**
 * Vite plugin that wires the retention cycle into `vite build`.
 *
 * The cycle runs in `closeBundle`, which is after the Sentry plugin's
 * `writeBundle` upload and map cleanup, so Sentry never sees retained files from
 * older generations and the published directory ends the build with the current
 * release plus the previous generation's still-referenced assets.
 */
export function daywrightReleaseRetentionPlugin(options = {}) {
  let buildDir = null;
  let stateDir = null;
  let buildSucceeded = false;

  return {
    name: 'daywright-release-retention',
    apply: 'build',
    configResolved(config) {
      buildDir = path.resolve(config.root, config.build.outDir);
      stateDir = path.resolve(config.root, options.stateDir ?? path.join('storage', 'app', 'build-releases'));
    },
    writeBundle() {
      // `writeBundle` runs only after Rollup has written the complete output.
      buildSucceeded = true;
    },
    async closeBundle() {
      if (!buildSucceeded || !buildDir || !stateDir) return;

      const summary = await retainPreviousGeneration({ buildDir, stateDir });
      const retainedLabel = summary.previousId
        ? `retained ${summary.retainedFiles.length} previous-release assets from ${summary.previousId}`
        : 'no previous release to retain';
      const prunedLabel = summary.prunedIds.length > 0 ? `; pruned ${summary.prunedIds.join(', ')}` : '';
      const mapLabel =
        summary.removedMaps.length > 0 ? `; removed ${summary.removedMaps.length} stray map file(s)` : '';
      console.info(`[daywright-release] ${summary.currentId} published: ${retainedLabel}${prunedLabel}${mapLabel}.`);
    },
  };
}
