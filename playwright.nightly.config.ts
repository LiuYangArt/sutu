import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

export default defineConfig({
  ...baseConfig,
  // benchmark.spec.ts only contains a retired hook check and one skipped placeholder.
  testMatch: ['stroke-flicker.spec.ts', 'move-floating-large.spec.ts'],
  projects: baseConfig.projects?.map((project) => ({
    ...project,
    use: {
      ...project.use,
      launchOptions: {
        ...project.use?.launchOptions,
        args: [
          ...(project.use?.launchOptions?.args ?? []),
          '--use-webgpu-adapter=swiftshader',
          '--disable-vulkan-surface',
        ],
      },
    },
  })),
  timeout: 120_000,
  retries: 0,
});
