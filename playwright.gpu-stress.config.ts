import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

export default defineConfig({
  ...baseConfig,
  testMatch: [
    'transform-warp-pixels.spec.ts',
    'transform-large.spec.ts',
    'move-floating-large.spec.ts',
    'stroke-flicker.spec.ts',
  ],
  projects: baseConfig.projects?.map((project) => ({
    ...project,
    use: {
      ...project.use,
      launchOptions: {
        ...project.use?.launchOptions,
        channel: 'chromium',
        args: [
          ...(project.use?.launchOptions?.args ?? []),
          '--enable-unsafe-webgpu',
          '--enable-gpu',
          ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []),
        ],
      },
    },
  })),
  timeout: 120_000,
  retries: 0,
  workers: 1,
});
