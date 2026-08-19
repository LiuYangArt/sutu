import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

export default defineConfig({
  ...baseConfig,
  testMatch: ['move-floating-large.spec.ts', 'stroke-flicker.spec.ts'],
  timeout: 120_000,
  retries: 0,
  workers: 1,
});
