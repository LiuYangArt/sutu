import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';
import { coverageConfig } from './vitest.config';
import { nodeTestFiles } from './vitest.node.config';

export default defineConfig({
  plugins: [react()],
  test: {
    name: 'unit-dom',
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: [
      'src/**/*.{test,spec}.{ts,tsx}',
      'tests/features/**/*.feature.ts',
      '.agents/skills/**/*.test.mjs',
    ],
    exclude: nodeTestFiles,
    coverage: coverageConfig,
  },
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
});
