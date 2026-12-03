import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// In dev the API runs inside the Vite server: one process, one port, HMR for the app.
// The server module is imported at runtime (not bundled into the config), so it runs as plain Node TypeScript.
function api(): Plugin {
  return {
    name: 'volante-kit-api',
    apply: 'serve',
    async configureServer(server) {
      const { createApp } = await import(pathToFileURL(resolve(import.meta.dirname, 'server/app.ts')).href);
      const { gitTop } = await import(pathToFileURL(resolve(import.meta.dirname, 'server/registry.ts')).href);
      // VK_REPO (or the current directory) plus ~/.config/volante-kit/ui.json; VK_NO_CONFIG=1 for that repo alone.
      const root = await gitTop(resolve(process.env.VK_REPO ?? process.cwd()));
      if (!root) throw new Error('VK_REPO (or the current directory) is not inside a git repository');
      const { defaultCacheDir } = await import(pathToFileURL(resolve(import.meta.dirname, 'server/cache.ts')).href);
      const app = createApp({
        repos: [root],
        start: root,
        configFile: process.env.VK_NO_CONFIG === '1' ? null : undefined,
        notify: process.env.VK_NOTIFY !== '0',
        cacheDir: defaultCacheDir(),
      });
      server.httpServer?.once('listening', () => {
        const url = server.resolvedUrls?.local[0];
        if (url) app.workspace.setUrl(url);
      });
      server.config.logger.info(`  volante-kit ui: watching ${root} (and the projects of ui.json)`);
      server.middlewares.use((req, res, next) => app.handle(req, res, next));
      server.httpServer?.on('close', () => app.close());
    },
  };
}

export default defineConfig({
  plugins: [react(), api()],
  server: { host: '127.0.0.1', port: 5317 },
  build: { outDir: 'dist', emptyOutDir: true },
});
