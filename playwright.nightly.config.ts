import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

export default defineConfig({
  ...baseConfig,
  testMatch: ['stroke-flicker.spec.ts', 'move-floating-large.spec.ts', 'benchmark.spec.ts'],
  timeout: 120_000,
  retries: 0,
});
