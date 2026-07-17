import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

export default defineConfig({
  ...baseConfig,
  testMatch: [
    'web-mvp-smoke.spec.ts',
    'move-tool.spec.ts',
    'free-transform-floating-session.spec.ts',
  ],
});
