import { defineConfig } from 'vite';
import laravel from 'laravel-vite-plugin';
import vue from '@vitejs/plugin-vue2';
import path from 'path';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import { daywrightReleaseRetentionPlugin } from './resources/js/build/releaseRetention.js';

// Source maps are diagnostic-only material for Sentry. They are generated (hidden,
// so published JS/CSS never references them) only when an upload token is
// configured; with no token the build emits no maps at all and the Sentry plugin
// is disabled, so no upload request is ever made.
const sentryUploadConfigured = Boolean(process.env.SENTRY_AUTH_TOKEN);

export default defineConfig({
  server: {
    host: '0.0.0.0',
    hmr: {
      host: 'localhost',
    },
    watch: {
      usePolling: true,
    },
  },
  plugins: [
    laravel({
      input: ['resources/sass/app.scss', 'resources/js/app.js'],
      refresh: true,
    }),
    vue(),
    sentryVitePlugin({
      org: 'hik-tech',
      project: 'daywright',
      authToken: process.env.SENTRY_AUTH_TOKEN,
      cleanArtifacts: true,
      disable: !sentryUploadConfigured,
      sourcemaps: {
        // The Sentry plugin uploads the current build's artifacts from outDir in
        // writeBundle (before the retention plugin merges the previous release in
        // closeBundle), so only this build's maps are uploaded. The plugin removes
        // the maps after its upload step; the retention plugin also sweeps any
        // stray maps as a final safety net.
        filesToDeleteAfterUpload: ['public/build/**/*.map'],
      },
    }),
    // Keeps the previous generation's content-hashed assets readable for pages
    // opened before the latest build and prunes generation N-2 after build N.
    daywrightReleaseRetentionPlugin(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'resources/js'),
      '@fonts': path.resolve(__dirname, 'resources/fonts'),
      vue: 'vue/dist/vue.esm.js', // Required for Vue 2
      '~bootstrap': path.resolve(__dirname, 'node_modules/bootstrap'),
    },
  },
  build: {
    manifest: 'manifest.json',
    sourcemap: sentryUploadConfigured ? 'hidden' : false,
  },
});
