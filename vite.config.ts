import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const tauriDevHost = process.env.TAURI_DEV_HOST;
const isMobileTauriDev = typeof tauriDevHost === 'string' && tauriDevHost.length > 0;

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],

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
    include: ['lz4js'],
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
