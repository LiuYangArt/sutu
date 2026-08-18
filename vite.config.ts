import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const tauriDevHost = process.env.TAURI_DEV_HOST;
const isMobileTauriDev = typeof tauriDevHost === 'string' && tauriDevHost.length > 0;
const shouldTraceViteStartup =
  process.env.SUTU_TRACE_VITE_STARTUP === '1' ||
  process.env.SUTU_TRACE_VITE_STARTUP?.toLowerCase() === 'true';

function startupTracePlugin(): Plugin {
  return {
    name: 'sutu-startup-trace',
    apply: 'serve',
    configureServer(server) {
      if (!shouldTraceViteStartup) {
        return;
      }

      const startedAt = Date.now();
      const relativeMs = () => Date.now() - startedAt;
      console.info('[vite-startup] trace enabled');

      server.middlewares.use((req, res, next) => {
        const requestStartedAt = Date.now();
        const url = req.url ?? '';
        const method = req.method ?? 'GET';

        res.on('finish', () => {
          const durationMs = Date.now() - requestStartedAt;
          console.info(
            `[vite-startup] +${relativeMs()}ms ${method} ${url} status=${res.statusCode} duration=${durationMs}ms`
          );
        });

        next();
      });
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), startupTracePlugin()],

  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },

  // Tauri 开发服务器配置
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: isMobileTauriDev ? '0.0.0.0' : undefined,
    hmr: isMobileTauriDev
      ? {
          protocol: 'ws',
          host: tauriDevHost,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },

  envPrefix: ['VITE_', 'TAURI_'],

  // Force pre-bundle CommonJS dependencies
  optimizeDeps: {
    // Make startup-critical deps available before the first navigation finishes.
    // In Tauri dev this reduces the chance of a cold-start full reload caused by
    // late dependency discovery / re-optimization after the first page load.
    noDiscovery: true,
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      '@tauri-apps/api/core',
      '@tauri-apps/api/event',
      '@tauri-apps/api/path',
      '@tauri-apps/api/window',
      '@tauri-apps/plugin-dialog',
      '@tauri-apps/plugin-fs',
      '@tauri-apps/plugin-opener',
      'lucide-react',
      'libtess/libtess.cat.js',
      'lz4js',
      'zustand',
      'zustand/middleware',
      'zustand/middleware/immer',
      'zustand/react/shallow',
    ],
    entries: ['index.html'],
  },

  build: {
    // Tauri 使用 Chromium，支持最新 ES 特性
    target: ['es2021', 'chrome100', 'safari13'],
    chunkSizeWarningLimit: 600,
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, '/');

          if (normalizedId.includes('/node_modules/')) {
            if (normalizedId.includes('/zustand/') || normalizedId.includes('/immer/')) {
              return 'vendor-state';
            }
            if (normalizedId.includes('/@tauri-apps/')) {
              return 'vendor-tauri';
            }
            if (normalizedId.includes('/lucide-react/') || normalizedId.includes('/react-colorful/')) {
              return 'vendor-ui';
            }
            if (normalizedId.includes('/lz4js/')) {
              return 'vendor-lz4';
            }
            return 'vendor';
          }

          if (normalizedId.includes('/src/gpu/')) {
            return 'gpu-core';
          }

          if (normalizedId.includes('/src/components/SettingsPanel/')) {
            return 'settings-panel';
          }

          if (
            normalizedId.includes('/src/components/BrushLibrary/') ||
            normalizedId.includes('/src/components/PatternLibrary/')
          ) {
            return 'asset-libraries';
          }


          if (
            normalizedId.includes('/src/components/') &&
            !normalizedId.includes('/src/components/Canvas/') &&
            !normalizedId.includes('/src/components/DebugPanel/') &&
            !normalizedId.includes('/src/components/UI/')
          ) {
            return 'app-panels';
          }

          return undefined;
        },
      },
    },
    commonjsOptions: {
      include: [/lz4js/, /node_modules/],
    },
  },
});
