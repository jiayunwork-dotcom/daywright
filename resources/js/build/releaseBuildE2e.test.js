import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const viteBin = path.join(repoRoot, 'node_modules/vite/bin/vite.js');
const pluginModule = path.join(here, 'releaseRetention.js');
const laravelPlugin = path.join(repoRoot, 'node_modules/laravel-vite-plugin/dist/index.js');

const hash = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function listFiles(root) {
  const files = [];
  const walk = (directory, prefix) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) files.push(relative.split(path.sep).join('/'));
    }
  };
  walk(root, '');
  return files.sort();
}

function writeFixture(fixtureDir, marker) {
  const write = (relative, content) => {
    const target = path.join(fixtureDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };

  write('resources/js/notification-label.js', `export const LABEL_VERSION = '${marker}';\n`);
  write(
    'resources/js/components/Notification.js',
    `import '../notification.css';\n\nexport const NOTIFICATION_TEXT = 'Notifications panel ${marker}';\n\nexport default function renderNotification() {\n  return NOTIFICATION_TEXT;\n}\n`,
  );
  write(
    'resources/js/app.js',
    `import { LABEL_VERSION } from './notification-label.js';\n\nconst loadNotification = () => import('./components/Notification.js');\n\nwindow.__fixture = { LABEL_VERSION, loadNotification };\n`,
  );
  write('resources/css/app.css', 'body { color: #12344d; }\n');
  // The notification stylesheet is imported by the lazily loaded Notification chunk.
  write('resources/js/notification.css', '.notification-panel { padding: 8px; }\n');
  // Repo-bundled third-party resources with maps must remain untouched.
  write('public/packages/vendor/lib.js.map', JSON.stringify({ version: 3, sources: ['vendor.js'], mappings: '' }));

  write(
    'vite.config.mjs',
    `import laravel from '${laravelPlugin}';\nimport { daywrightReleaseRetentionPlugin } from '${pluginModule}';\n\nexport default {\n  root: ${JSON.stringify(fixtureDir)},\n  logLevel: 'warn',\n  plugins: [\n    laravel({ input: ['resources/js/app.js', 'resources/css/app.css'], refresh: false }),\n    daywrightReleaseRetentionPlugin({ stateDir: ${JSON.stringify(path.join(fixtureDir, '.release-state'))} }),\n  ],\n  build: { manifest: 'manifest.json', sourcemap: false },\n};\n`,
  );
}

function runViteBuild(fixtureDir, configPath) {
  const result = spawnSync(process.execPath, [viteBin, 'build', '--config', configPath], {
    cwd: fixtureDir,
    encoding: 'utf8',
    env: process.env,
    timeout: 180_000,
  });
  if (result.status !== 0) {
    throw new Error(
      `vite build failed (status ${result.status})\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  return result.stdout;
}

function snapshot(fixtureDir) {
  const buildDir = path.join(fixtureDir, 'public/build');
  const manifest = JSON.parse(fs.readFileSync(path.join(buildDir, 'manifest.json'), 'utf8'));
  const files = {};
  for (const relative of listFiles(buildDir)) {
    files[relative] = hash(fs.readFileSync(path.join(buildDir, relative)));
  }
  return {
    buildDir,
    manifest,
    files,
    appEntry: manifest['resources/js/app.js'].file,
    cssEntry: manifest['resources/css/app.css'].file,
    notificationChunk: manifest['resources/js/components/Notification.js'].file,
    notificationCss: (manifest['resources/js/components/Notification.js'].css || []).find(
      (f) => f.includes('Notification-') && f.endsWith('.css'),
    ),
  };
}

test('three consecutive builds keep previous release assets and evict generation one', { timeout: 240_000 }, () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daywright-e2e-'));
  const configPath = path.join(fixtureDir, 'vite.config.mjs');
  const packagesMap = path.join(fixtureDir, 'public/packages/vendor/lib.js.map');

  try {
    // ---- Generation 1 ----
    writeFixture(fixtureDir, 'one');
    const packagesBefore = hash(fs.readFileSync(packagesMap));
    const log1 = runViteBuild(fixtureDir, configPath);
    assert.match(log1, /\[daywright-release\] g1 published/);
    const v1 = snapshot(fixtureDir);
    assert.ok(/^assets\/Notification-.*\.js$/.test(v1.notificationChunk), v1.notificationChunk);
    assert.ok(/^assets\/Notification-.*\.css$/.test(v1.notificationCss), v1.notificationCss);
    const v1NotificationBytes = fs.readFileSync(path.join(v1.buildDir, v1.notificationChunk));
    const v1NotificationCssBytes = fs.readFileSync(path.join(v1.buildDir, v1.notificationCss));
    const v1AppBytes = fs.readFileSync(path.join(v1.buildDir, v1.appEntry));

    // ---- Generation 2: notification panel copy changes ----
    writeFixture(fixtureDir, 'two');
    const log2 = runViteBuild(fixtureDir, configPath);
    assert.match(log2, /\[daywright-release\] g2 published/);
    const v2 = snapshot(fixtureDir);
    assert.notEqual(v2.notificationChunk, v1.notificationChunk);
    assert.notEqual(v2.appEntry, v1.appEntry);

    // The page opened on v1 still reads its exact original notification script/style/entry.
    assert.ok(fs.existsSync(path.join(v1.buildDir, v1.notificationChunk)));
    assert.ok(fs.existsSync(path.join(v1.buildDir, v1.notificationCss)));
    assert.ok(fs.existsSync(path.join(v1.buildDir, v1.appEntry)));
    assert.equal(hash(fs.readFileSync(path.join(v1.buildDir, v1.notificationChunk))), hash(v1NotificationBytes));
    assert.equal(hash(fs.readFileSync(path.join(v1.buildDir, v1.notificationCss))), hash(v1NotificationCssBytes));
    assert.equal(hash(fs.readFileSync(path.join(v1.buildDir, v1.appEntry))), hash(v1AppBytes));
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(v1.buildDir, 'manifest.json'), 'utf8'))['resources/js/app.js'].file,
      v2.appEntry,
    );

    // ---- Generation 3: another copy update ----
    writeFixture(fixtureDir, 'three');
    const log3 = runViteBuild(fixtureDir, configPath);
    assert.match(log3, /\[daywright-release\] g3 published/);
    assert.match(log3, /pruned g1/);
    const v3 = snapshot(fixtureDir);
    assert.notEqual(v3.notificationChunk, v2.notificationChunk);

    // After the third successful build, generation-one-only files leave publication.
    // (The notification stylesheet is unchanged across markers, so its content-hashed
    // URL is shared by all generations and stays covered by the v2/v3 checks below.)
    assert.ok(
      !fs.existsSync(path.join(v3.buildDir, v1.notificationChunk)),
      `v1 chunk ${v1.notificationChunk} should be evicted`,
    );
    assert.ok(!fs.existsSync(path.join(v3.buildDir, v1.appEntry)), `v1 entry ${v1.appEntry} should be evicted`);
    assert.ok(
      fs.existsSync(path.join(v3.buildDir, v1.notificationCss)),
      'shared notification stylesheet URL must remain readable',
    );

    // Generation two and three references stay readable with unchanged bytes.
    assert.ok(fs.existsSync(path.join(v3.buildDir, v2.notificationChunk)));
    assert.equal(hash(fs.readFileSync(path.join(v3.buildDir, v2.notificationChunk))), v2.files[v2.notificationChunk]);
    assert.ok(fs.existsSync(path.join(v3.buildDir, v2.notificationCss)));
    assert.equal(hash(fs.readFileSync(path.join(v3.buildDir, v2.notificationCss))), v2.files[v2.notificationCss]);
    assert.ok(fs.existsSync(path.join(v3.buildDir, v3.notificationChunk)));
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(v3.buildDir, 'manifest.json'), 'utf8'))[
        'resources/js/components/Notification.js'
      ].file,
      v3.notificationChunk,
    );

    // v2 and v3 share the unchanged notification stylesheet URL and identical bytes.
    assert.equal(v2.notificationCss, v3.notificationCss);
    assert.equal(v2.files[v2.notificationCss], v3.files[v3.notificationCss]);

    // No generated standalone maps and no external map references in published assets.
    const buildFiles = listFiles(v3.buildDir);
    assert.ok(!buildFiles.some((f) => f.endsWith('.map')), 'no .map files in published build');
    for (const relative of buildFiles) {
      if (!/\.(js|css)$/.test(relative)) continue;
      const code = fs.readFileSync(path.join(v3.buildDir, relative), 'utf8');
      assert.ok(!/\/\/#\s*sourceMappingURL=(?!data:)/.test(code), `${relative} must not reference an external map`);
      assert.ok(!/\/\*#\s*sourceMappingURL=(?!data:)/.test(code), `${relative} must not reference an external map`);
    }

    // The private mirror store pruned g1 and kept g2/g3 without maps.
    const generations = fs.readdirSync(path.join(fixtureDir, '.release-state/generations')).sort();
    assert.deepEqual(generations, ['g2', 'g3']);
    const storedFiles = listFiles(path.join(fixtureDir, '.release-state/generations'));
    assert.ok(!storedFiles.some((f) => f.endsWith('.map')));

    // Bundled third-party resources and their maps are byte-for-byte untouched.
    assert.equal(hash(fs.readFileSync(packagesMap)), packagesBefore);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
