import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Builds a 100% self-contained single-file HTML template (`dist/offline-template.html`)
 * using an IIFE bundle + inline CSS so exported reports open directly from `file://`
 * with zero external CDNs, zero CORS issues, and 100% visual/chart parity with the live app.
 */
function singleFileOfflineTemplatePlugin(): Plugin {
  return {
    name: 'perf-delta-singlefile-offline',
    apply: 'build',
    closeBundle() {
      const outDir = path.resolve(__dirname, 'dist-offline');
      const assetsDir = path.join(outDir, 'assets');
      const targetDir = path.resolve(__dirname, 'dist');
      const targetFile = path.join(targetDir, 'offline-template.html');

      if (!fs.existsSync(assetsDir)) {
        throw new Error(`Offline build assets not found at ${assetsDir}`);
      }

      const files = fs.readdirSync(assetsDir);
      const jsFile = files.find((f) => f.endsWith('.js'));
      const cssFile = files.find((f) => f.endsWith('.css'));

      if (!jsFile) {
        throw new Error('Offline build did not produce a JS bundle');
      }

      const jsCode = fs.readFileSync(path.join(assetsDir, jsFile), 'utf8').replace(/<\/script>/gi, '<\\/script>');
      const cssCode = cssFile ? fs.readFileSync(path.join(assetsDir, cssFile), 'utf8') : '';

      const html = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>__PERF_DELTA_OFFLINE_TITLE__</title>
    <style>${cssCode}</style>
  </head>
  <body class="bg-[#0B0F19] text-[#F9FAFB] antialiased selection:bg-[#06B6D4]/30 selection:text-white">
    <div id="root"></div>
    <script id="perf-delta-offline-data" type="application/json">__PERF_DELTA_OFFLINE_DATA__</script>
    <script>${jsCode}</script>
  </body>
</html>
`;

      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(targetFile, html, 'utf8');
      fs.rmSync(outDir, { recursive: true, force: true });

      const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
      console.log(`✓ Built single-file offline template: dist/offline-template.html (${kb} kB)`);
    },
  };
}

export default defineConfig({
  plugins: [react(), singleFileOfflineTemplatePlugin()],
  build: {
    outDir: 'dist-offline',
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 100000000,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(__dirname, 'src/offlineMain.tsx'),
      output: {
        format: 'iife',
        name: 'PerfDeltaOfflineApp',
        inlineDynamicImports: true,
        entryFileNames: 'assets/offline.js',
        assetFileNames: 'assets/offline.[ext]',
      },
    },
  },
});
