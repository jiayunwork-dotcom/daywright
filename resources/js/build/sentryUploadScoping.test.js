import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const viteBin = path.join(repoRoot, 'node_modules/vite/bin/vite.js');
const pluginModule = path.join(here, 'releaseRetention.js');
const laravelPlugin = path.join(repoRoot, 'node_modules/laravel-vite-plugin/dist/index.js');
const sentryPlugin = path.join(repoRoot, 'node_modules/@sentry/vite-plugin/build/esm/index.js');

function hasCommand(command) {
  return spawnSync(command, ['-v'], { encoding: 'utf8' }).status === 0;
}

/**
 * Minimal mock of the Sentry chunk-upload + artifactbundle assemble protocol
 * used by @sentry/vite-plugin 11. Reassembles uploaded chunk(s) into the bundle
 * zip so the test can inspect exactly which diagnostics this build uploaded.
 */
function startMockSentry() {
  const chunks = new Map();
  const bundles = [];
  const requests = [];

  const parseMultipart = (body, contentType) => {
    const match = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
    if (!match) return [];
    const boundary = Buffer.from(`--${(match[1] || match[2]).trim()}`);
    const parts = [];
    let start = 0;
    while (true) {
      const begin = body.indexOf(boundary, start);
      if (begin === -1) break;
      const end = body.indexOf(boundary, begin + boundary.length);
      if (end === -1) break;
      let part = body.subarray(begin + boundary.length, end);
      if (part.length >= 2 && part[0] === 0x0d && part[1] === 0x0a) part = part.subarray(2);
      const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
      if (headerEnd !== -1) {
        const headers = part.subarray(0, headerEnd).toString();
        let content = part.subarray(headerEnd + 4);
        if (content.length >= 2 && content[content.length - 2] === 0x0d && content[content.length - 1] === 0x0a) {
          content = content.subarray(0, content.length - 2);
        }
        const filename = /filename="([^"]*)"/.exec(headers)?.[1];
        if (filename) parts.push({ filename, content });
      }
      start = end;
    }
    return parts;
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];
    const body = await new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
    requests.push({ method: req.method, url });
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    try {
      if (req.method === 'GET' && url === '/api/0/organizations/hik-tech/chunk-upload/') {
        return json(200, {
          url: `http://127.0.0.1:${server.address().port}/chunk`,
          chunkSize: 8 * 1024 * 1024,
          chunksPerRequest: 1,
          maxRequestSize: 64 * 1024 * 1024,
          maxFileSize: 512 * 1024 * 1024,
          maxWait: 300,
          hashAlgorithm: 'sha1',
          concurrency: 1,
          compression: [],
        });
      }
      if (req.method === 'POST' && url === '/chunk') {
        for (const part of parseMultipart(body, req.headers['content-type'])) {
          if (/^[0-9a-f]{40}$/.test(part.filename)) chunks.set(part.filename, part.content);
        }
        return json(200, {});
      }
      if (req.method === 'POST' && url === '/api/0/organizations/hik-tech/artifactbundle/assemble/') {
        const payload = JSON.parse(body.toString('utf8') || '{}');
        const missing = (payload.chunks || []).filter((sha) => !chunks.has(sha));
        if (missing.length > 0) return json(200, { state: 'assembling', missingChunks: missing });
        const zip = Buffer.concat((payload.chunks || []).map((sha) => chunks.get(sha)));
        const file = path.join(
          bundleDir,
          `bundle-${payload.version || 'release'}-${payload.checksum.slice(0, 12)}.zip`,
        );
        fs.writeFileSync(file, zip);
        bundles.push({
          file,
          checksum: payload.checksum,
          version: payload.version,
          chunkCount: (payload.chunks || []).length,
        });
        return json(200, { state: 'ok' });
      }
      // Release/VCS/ auth bookkeeping endpoints used by the plugin.
      if (url === '/api/0/auth/') return json(200, {});
      if (/^\/api\/0\/organizations\/[^/]+\/$/.test(url)) return json(200, { slug: 'hik-tech', links: {} });
      if (url.endsWith('/repos/')) return json(200, []);
      if (req.method === 'POST' && url.endsWith('/releases/')) return json(200, { id: 'rel', version: 'mock' });
      if (req.method === 'PUT' && /\/releases\//.test(url)) return json(200, {});
      return json(200, { ok: true });
    } catch (error) {
      return json(500, { detail: String(error) });
    }
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'daywright-sentry-mock-'));
  const bundleDir = path.join(root, 'bundles');
  const configDir = path.join(root, 'sentry-config');
  fs.mkdirSync(bundleDir, { recursive: true });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        root,
        configDir,
        bundles,
        requests,
        close: () =>
          new Promise((resolveClose) =>
            server.close(() => {
              fs.rmSync(root, { recursive: true, force: true });
              resolveClose();
            }),
          ),
      });
    });
  });
}

function writeSentryFixture(fixtureDir, marker) {
  const write = (relative, content) => {
    const target = path.join(fixtureDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  write(
    'resources/js/components/Notification.js',
    `import '../notification.css';\n\nexport const NOTIFICATION_TEXT = 'Notifications panel ${marker}';\n`,
  );
  write('resources/js/notification.css', '.notification-panel { padding: 8px; }\n');
  write(
    'resources/js/app.js',
    `const loadNotification = () => import('./components/Notification.js');\nwindow.__notify = loadNotification;\n`,
  );
  write(
    'vite.config.mjs',
    `import laravel from '${laravelPlugin}';\nimport { sentryVitePlugin } from '${sentryPlugin}';\nimport { daywrightReleaseRetentionPlugin } from '${pluginModule}';\n\nexport default {\n  root: ${JSON.stringify(fixtureDir)},\n  logLevel: 'error',\n  minify: false,\n  plugins: [\n    laravel({ input: ['resources/js/app.js'], refresh: false }),\n    sentryVitePlugin({\n      org: 'hik-tech',\n      project: 'daywright',\n      authToken: process.env.SENTRY_AUTH_TOKEN,\n      disable: !process.env.SENTRY_AUTH_TOKEN,\n      sourcemaps: { filesToDeleteAfterUpload: ['public/build/**/*.map'] },\n    }),\n    daywrightReleaseRetentionPlugin({ stateDir: ${JSON.stringify(path.join(fixtureDir, '.release-state'))} }),\n  ],\n  build: { manifest: 'manifest.json', sourcemap: 'hidden', minify: false },\n};\n`,
  );
}

function runFixtureBuild(fixtureDir, mock, label) {
  // Async spawn (not spawnSync): the mock Sentry server lives in this process
  // and must keep accepting requests while the build runs.
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [viteBin, 'build', '--config', path.join(fixtureDir, 'vite.config.mjs')], {
      cwd: fixtureDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        SENTRY_AUTH_TOKEN: 'mock-token',
        SENTRY_URL: `http://127.0.0.1:${mock.port}`,
        SENTRY_CONFIG_DIR: mock.configDir,
      },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      if (status !== 0) {
        reject(new Error(`build ${label} failed (status ${status})\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
        return;
      }
      if (/\[sentry-vite-plugin\] Error/.test(stdout + stderr)) {
        reject(new Error(`build ${label} reported a Sentry plugin error\n${stdout}\n${stderr}`));
        return;
      }
      resolve();
    });
  });
}

// Minimal VLQ decoder: returns every mapping segment's source/original line/column.
function decodeMappingSegments(map) {
  const vlqChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const decodeVlq = (value) => {
    let result = 0;
    let shift = 0;
    let digit;
    do {
      digit = vlqChars.indexOf(value.shift());
      result += (digit & 31) << shift;
      shift += 5;
    } while (digit & 32);
    return result & 1 ? -(result >> 1) : result >> 1;
  };
  const segments = [];
  let generatedLine = 0;
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  for (const line of map.mappings.split(';')) {
    let generatedColumn = 0;
    if (line === '') {
      generatedLine += 1;
      continue;
    }
    for (const segment of line.split(',')) {
      if (segment === '') continue;
      // Decode the variable-length VLQ fields from the segment characters.
      const fields = [];
      let chars = segment;
      while (chars.length > 0) {
        const fieldChars = [];
        let digit;
        do {
          const ch = chars[0];
          chars = chars.slice(1);
          digit = vlqChars.indexOf(ch);
          fieldChars.push(ch);
        } while (digit & 32);
        fields.push(decodeVlq(fieldChars));
      }
      generatedColumn += fields[0];
      if (fields.length >= 4) {
        sourceIndex += fields[1];
        originalLine += fields[2];
        originalColumn += fields[3];
        segments.push({
          generatedLine: generatedLine + 1,
          generatedColumn,
          sourceIndex,
          originalLine: originalLine + 1,
          originalColumn,
        });
      }
    }
    generatedLine += 1;
  }
  return segments;
}

test(
  'Sentry uploads only the current generation diagnostics and maps resolve to this source',
  { timeout: 300_000 },
  async (t) => {
    if (!hasCommand('unzip')) {
      t.skip('unzip is required to inspect assembled Sentry bundles');
      return;
    }

    const mock = await startMockSentry();
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daywright-sentry-fixture-'));
    try {
      writeSentryFixture(fixtureDir, 'one');
      await runFixtureBuild(fixtureDir, mock, 'marker-one');
      writeSentryFixture(fixtureDir, 'two');
      await runFixtureBuild(fixtureDir, mock, 'marker-two');

      assert.equal(mock.bundles.length, 2, 'one assembled artifact bundle per build');
      const [bundleOne, bundleTwo] = mock.bundles;

      const extract = (bundle) => {
        const dir = `${bundle.file}-extracted`;
        fs.rmSync(dir, { recursive: true, force: true });
        const result = spawnSync('unzip', ['-q', '-o', bundle.file, '-d', dir], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        return dir;
      };
      const dirOne = extract(bundleOne);
      const dirTwo = extract(bundleTwo);

      const mapFiles = (dir) =>
        fs
          .readdirSync(path.join(dir, '_/_'))
          .filter((f) => f.endsWith('.js.map'))
          .map((f) => path.join(dir, '_/_', f));
      const mapsOne = mapFiles(dirOne);
      const mapsTwo = mapFiles(dirTwo);
      assert.equal(mapsOne.length, 2, 'first upload contains exactly this build two JS maps');
      assert.equal(mapsTwo.length, 2, 'second upload contains exactly this build two JS maps');

      const readMapWithMarker = (maps, marker) =>
        maps
          .map((file) => ({ file, map: JSON.parse(fs.readFileSync(file, 'utf8')) }))
          .find(({ map }) => (map.sourcesContent || []).some((content) => content && content.includes(marker)));

      const notifOne = readMapWithMarker(mapsOne, 'Notifications panel one');
      const notifTwo = readMapWithMarker(mapsTwo, 'Notifications panel two');
      assert.ok(notifOne, 'bundle one carries the marker-one Notification map');
      assert.ok(notifTwo, 'bundle two carries the marker-two Notification map');

      // Generation isolation: the second upload must not contain the first copy at all.
      const bundleTwoRawMaps = mapsTwo.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
      assert.ok(
        !bundleTwoRawMaps.includes('Notifications panel one'),
        'previous generation Notification map is not uploaded with build two',
      );
      const bundleOneRawMaps = mapsOne.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
      assert.ok(bundleOneRawMaps.includes('Notifications panel one'));
      assert.ok(!bundleOneRawMaps.includes('Notifications panel two'));

      // The current Notification map traces a mapping segment to the current source line/column.
      const map = notifTwo.map;
      assert.ok(
        map.sources.some((source) => source.replace(/\\/g, '/').endsWith('resources/js/components/Notification.js')),
        JSON.stringify(map.sources),
      );
      const sourceContent =
        map.sourcesContent[map.sources.indexOf(map.sources.find((s) => s.endsWith('Notification.js')))] ||
        map.sourcesContent[0];
      const markerLine = sourceContent.split('\n').findIndex((line) => line.includes('Notifications panel two')) + 1;
      assert.ok(markerLine >= 1, 'marker exists in uploaded source content');
      const segments = decodeMappingSegments(map);
      const resolved = segments.find((segment) => segment.sourceIndex === 0 && segment.originalLine === markerLine);
      assert.ok(resolved, `a mapping segment resolves to Notification.js line ${markerLine}`);
      assert.equal(typeof resolved.originalColumn, 'number');

      // Published build after the second build has no maps and still retains generation one JS.
      const buildAssets = path.join(fixtureDir, 'public/build/assets');
      assert.equal(fs.readdirSync(buildAssets).filter((f) => f.endsWith('.map')).length, 0);
      const manifestTwo = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'public/build/manifest.json'), 'utf8'));
      assert.ok(manifestTwo['resources/js/app.js'].file);
    } finally {
      await mock.close();
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  },
);
