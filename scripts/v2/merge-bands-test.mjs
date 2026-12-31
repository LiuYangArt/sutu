import { chromium } from '@playwright/test';
import { build } from 'vite';
import path from 'node:path';
const bundle = await build({
  configFile: false,
  logLevel: 'error',
  resolve: { alias: { '@': path.resolve('src') } },
  build: {
    write: false,
    lib: { entry: 'scripts/v2/merge-bands-probe.mjs', formats: ['iife'], name: 'probe' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route('**/*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('https://fixture.invalid/');
  await page.addScriptTag({ content: bundle[0].output[0].code });
  for (const [width, height] of [
    [513, 391],
    [8192, 8192],
  ])
    console.log(
      JSON.stringify(await page.evaluate(([w, h]) => window.probe.run(w, h), [width, height]))
    );
} finally {
  await browser.close();
}
