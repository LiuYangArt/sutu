#!/usr/bin/env node

import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { input: null, session: new Date().toISOString().replace(/[.:]/g, '-') };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--input') args.input = argv[++index] ?? null;
    else if (argv[index] === '--session') args.session = argv[++index] ?? args.session;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.input) {
  throw new Error('Pass the absolute Tauri NDJSON log path with --input');
}
const input = path.resolve(args.input);
if (!existsSync(input)) throw new Error(`Perf log does not exist: ${input}`);
const outputDir = path.resolve('artifacts', 'artboard-navigation', args.session);
mkdirSync(outputDir, { recursive: true });
const outputLog = path.join(outputDir, 'navigation.ndjson');
copyFileSync(input, outputLog);
writeFileSync(
  path.join(outputDir, 'fixture.json'),
  `${JSON.stringify({ runtime: 'tauri', source: input, captured_at: new Date().toISOString() }, null, 2)}\n`
);
process.stdout.write(`${outputLog}\n`);
