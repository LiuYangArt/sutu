import { execFileSync } from 'node:child_process';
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
  const session = await browser.newBrowserCDPSession();
  for (const [width, height] of [
    [513, 391],
    [8192, 8192],
  ]) {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    const ids = processInfo.filter((p) => p.type === 'renderer').map((p) => p.id);
    if (!ids.length) throw Error('NO_FIXTURE_RENDERER');
    const sample = () =>
      execFileSync('ps', ['-o', 'rss=', '-p', ids.join(',')], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)
        .reduce((sum, k) => sum + Number(k) * 1024, 0);
    const baseline = sample();
    let high = baseline,
      count = 1;
    const timer = setInterval(() => {
      high = Math.max(high, sample());
      count++;
    }, 100);
    try {
      const result = await page.evaluate(([w, h]) => window.probe.run(w, h), [width, height]);
      console.log(
        JSON.stringify({
          ...result,
          rendererCount: ids.length,
          baselineRss: baseline,
          sampledMaxRss: high,
          samples: count,
          intervalMs: 100,
        })
      );
    } finally {
      clearInterval(timer);
    }
  }
} finally {
  await browser.close();
}
