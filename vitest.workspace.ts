import { defineWorkspace } from 'vitest/config';
import path from 'path';
import { coverageConfig } from './vitest.config';
import { nodeTestFiles } from './vitest.node.config';

const allTestFiles = [
  'src/**/*.{test,spec}.{ts,tsx}',
  'tests/features/**/*.feature.ts',
  '.agents/skills/**/*.test.mjs',
];

const alias = { '@': path.resolve(__dirname, './src') };

export default defineWorkspace([
  {
    test: {
      name: 'unit-node',
      globals: true,
      environment: 'node',
      setupFiles: ['./src/test/setup.node.ts'],
      include: nodeTestFiles,
      coverage: coverageConfig,
    },
    resolve: { alias },
  },
  {
    test: {
      name: 'unit-dom',
      globals: true,
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: allTestFiles,
      exclude: nodeTestFiles,
      coverage: coverageConfig,
    },
    resolve: { alias },
  },
]);
