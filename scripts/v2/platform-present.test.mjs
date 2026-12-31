import { it, expect } from 'vitest';
import { resolvePlatform, verifyLedger } from './platform-present.mjs';
// Parser fixtures only. No files exported.
function fixture(platform = 'macos') {
  const common = {
    traceId: 'fixture',
    synthetic: false,
    pid: 23,
    windowId: 1,
    generation: 2,
    surfaceId: 'layer',
  };
  const marker = 'sutu-submit-fixture-1';
  const ledger = {
    version: 1,
    scope: 'webview-content',
    synthetic: false,
    traceId: 'fixture',
    lostEvents: 0,
    qpcFrequency: 1e7,
    osTraceSha256: 'f'.repeat(64),
    content: Array.from({ length: 300 }, (_, i) => ({
      ...common,
      event: 'first-visible-content',
      recordId: 'c' + i,
      compositorToken: 'a',
      submitId: 1,
      marker,
    })),
    composites: [
      {
        ...common,
        recordId: 'link',
        ...(platform === 'macos'
          ? { layerInstanceId: 'metal-1', drawableId: 0, submittedTime: 2 }
          : {}),
        event: 'composite',
        markers: [marker],
        compositorToken: 'a',
        nativePresentId: '42',
      },
    ],
    events: [
      {
        ...common,
        recordId: 'os',
        frameId: 3,
        nativePresentId: '42',
        ...(platform === 'windows'
          ? {
              event: 'ETW-Displayed',
              clock: 'QPC',
              frequency: 1e7,
              displayedQpc: 567000,
              finalState: 'Presented',
            }
          : {
              event: 'MTLDrawable.presentedTime',
              clock: 'CACurrentMediaTime',
              presentedTime: 2.3,
              layerInstanceId: 'metal-1',
              drawableId: 0,
              source: 'MTLDrawable.addPresentedHandler',
              estimated: false,
              observedTime: 2.4,
            }),
      },
    ],
  };
  return ledger;
}
it.each(['windows', 'macos'])('resolves many points on one exact %s surface', (platform) => {
  const ledger = fixture(platform);
  const trace = {
    ledger,
    environment: { platform },
    traceId: ledger.traceId,
    osTraceSha256: ledger.osTraceSha256,
    ...resolvePlatform(ledger, platform),
  };
  expect(trace.displays).toHaveLength(1);
  verifyLedger(trace);
  trace.links[0].marker = 'other';
  expect(() => verifyLedger(trace)).toThrow();
});
it.each(['rAF', 'screenshot', 'gpuComplete', 'native-probe', 'present'])(
  'rejects %s as OS event',
  (event) => {
    const l = fixture();
    l.events[0].event = event;
    expect(() => resolvePlatform(l, 'macos')).toThrow();
  }
);
it.each([
  (l) => l.lostEvents++,
  (l) => l.events[0].pid++,
  (l) => l.events[0].generation++,
  (l) => (l.content[0].synthetic = true),
  (l) => (l.events[0].recordId = 'link'),
  (l) => (l.composites[0].markers = []),
  (l) => (l.events[0].nativePresentId = 'x'),
  (l) => (l.events[0].clock = 'wall'),
  (l) => l.events[0].frequency++,
  (l) => (l.events[0].finalState = 'Dropped'),
  (l) => l.content.pop(),
])('rejects incomplete chains %#', (change) => {
  const l = fixture('windows');
  change(l);
  expect(() => resolvePlatform(l, 'windows')).toThrow();
});

it.each([
  { source: 'Viz.PresentationFeedback' },
  { source: 'CVDisplayLink' },
  { source: undefined },
  { estimated: true },
  { estimated: undefined },
  { presentedTime: 0 },
  { presentedTime: 1.99 },
  { observedTime: 2.2 },
  { layerInstanceId: 'metal-2' },
  { drawableId: 1 },
  { drawableId: undefined },
])('rejects estimated, skipped and unmatched drawable receipts %#', (patch) => {
  const l = fixture();
  Object.assign(l.events[0], patch);
  expect(() => resolvePlatform(l, 'macos')).toThrow();
});
it('rejects a first marker or drawable reused with another compositor token', () => {
  const l = fixture();
  const other = {
    ...l.composites[0],
    recordId: 'link2',
    compositorToken: 'b',
    nativePresentId: '43',
  };
  l.composites.push(other);
  l.events.push({ ...l.events[0], recordId: 'os2', frameId: 4, nativePresentId: '43' });
  expect(() => resolvePlatform(l, 'macos')).toThrow('Ambiguous first marker');
  other.markers = ['sutu-submit-fixture-2'];
  expect(() => resolvePlatform(l, 'macos')).toThrow('reused drawable');
});
