// Trace inventory, not a compositor witness. Never correlate events by proximity.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
const folder = path.resolve(process.argv[2]);
if (
  path.dirname(folder) !== path.resolve('artifacts/v2') ||
  !path.basename(folder).startsWith('surface-')
)
  throw Error('Expected isolated surface directory');
const read = (name) => readFileSync(path.join(folder, name), 'utf8');
const browser = JSON.parse(read('browser.json'));
const trace = read('trace.log').split('\n')[0];
const tables = read('tables.log').split('\n')[0];
const { requests, callbacks, candidateIntervals } = JSON.parse(
  readFileSync(path.join(tables, 'diagnostic.json'), 'utf8')
);
const result = {
  trace,
  tables,
  browser,
  requests: requests.length,
  matchedBuffers: requests.filter((r) => r.submit).length,
  callbacks: callbacks.length,
  withDisplayTime: callbacks.filter((c) => Number(c['at-time']) > 0).length,
  candidateIntervals,
  hardwareApproval: false,
};
if (existsSync(path.join(folder, 'chromium.json'))) {
  const events = JSON.parse(read('chromium.json')).traceEvents;
  const hasMarker = (e) =>
    browser.markers.some((m) => e.name === m || JSON.stringify(e.args ?? {}).includes(m));
  const names = {};
  for (const event of events) {
    if (!/presentation|presented|submitcompositorframe|swapbuffers|drawandswap/i.test(event.name))
      continue;
    names[event.name] = (names[event.name] ?? 0) + 1;
  }
  const tagged = events.filter(hasMarker);
  result.chromium = {
    events: events.length,
    tagged: tagged.map((e) => [e.pid, e.cat, e.name]),
    names,
  };
}
console.log(JSON.stringify(result, null, 2));
