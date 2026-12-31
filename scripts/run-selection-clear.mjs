import { chromium } from '@playwright/test';
import { build } from 'vite';
import path from 'node:path';

const [mode = 'partial', size = '6000'] = process.argv.slice(2);
if (!['partial', 'binary', 'baseline', 'local'].includes(mode)) throw Error('Invalid mode');
if (!['4000', '6000'].includes(size)) throw Error('Invalid size');
const bench = ['baseline', 'local'].includes(mode);
const result = await build({
  configFile: false,
  resolve: { alias: { '@': path.resolve('src') } },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    write: false,
    minify: false,
    lib: {
      entry: path.resolve(
        bench ? 'scripts/bench-selection-clear.ts' : 'scripts/check-selection-clear.ts'
      ),
      name: 'selectionClear',
      formats: ['iife'],
    },
  },
});
const chunk = [result]
  .flat()
  .flatMap((item) => item.output)
  .find((item) => item.type === 'chunk' && item.isEntry);
if (!chunk) throw Error('Missing browser bundle');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
try {
  console.log(process.platform, process.arch, browser.version(), mode, bench ? size : 1511);
  const page = await browser.newPage();
  page.on('console', (message) => console.log(message.text()));
  page.on('pageerror', (error) => console.error(error));
  await page.addScriptTag({ content: chunk.code });
  await page.evaluate(([mode, size]) => window.selectionClear.run(mode, size), [mode, size]);
} finally {
  await browser.close();
}
