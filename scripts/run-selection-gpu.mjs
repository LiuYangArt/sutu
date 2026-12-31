import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const server = await createServer({
  server: { host: '127.0.0.1', port: 19439, strictPort: true },
  logLevel: 'error',
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({
    channel: process.env.SUTU_CHANNEL ?? 'chrome',
    args: ['--enable-gpu'],
  });
  const page = await browser.newPage();
  page.on('console', (m) => {
    if (m.type() !== 'debug') console.log(m.text());
  });
  page.on('pageerror', (e) => {
    console.error(e);
    process.exitCode = 1;
  });
  await page.route('**/probe.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('http://127.0.0.1:19439/probe.html');
  console.log(browser.version());
  await page.evaluate(
    async (mode) =>
      mode === 'faults'
        ? (await import('/scripts/check-selection-gpu-faults.ts')).run()
        : (await import('/scripts/check-selection-gpu.ts')).run(mode),
    process.argv[2] || 'binary'
  );
} finally {
  await browser?.close();
  await server.close();
}
