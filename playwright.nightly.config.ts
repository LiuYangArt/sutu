import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

export default defineConfig({
  ...baseConfig,
  testMatch: ['web-mvp-smoke.spec.ts'],
  timeout: 60_000,
  retries: 0,
});
