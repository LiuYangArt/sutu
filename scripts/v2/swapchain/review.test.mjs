import { expect, it } from 'vitest';
import { review } from './review.mjs';

// Parser fixtures with invented times stay in memory.
function sample() {
  return [1, 2, 3].flatMap((i) => {
    const common = {
      scope: 'native-synthetic',
      synthetic: true,
      hardwareApproval: false,
      window: 1,
      layer: 'fixture',
      index: i,
      epoch: 1,
      attached: 1,
      visible: 1,
    };
    const marker = { seq: 40 + i, revision: 90 + i, drawable: i - 1 };
    return [
      { ...common, ...marker, kind: 'submit', submitted: i },
      { ...common, kind: 'producer', ok: 1, signal: i, surface: 1 },
      {
        ...common,
        kind: 'receipt',
        source: 'MTLDrawable.addPresentedHandler',
        estimated: false,
        drawable: i - 1,
        sameLayer: true,
        presentedTime: i + 0.1,
        observed: i + 0.2,
      },
      { ...common, ...marker, kind: 'copy', surface: 1, ok: 1, wait: i, signaled: i, bytes: 61440 },
    ];
  });
}
it('separates GPU handoff from display and never approves hardware', () => {
  const rows = sample();
  expect(review(rows)).toMatchObject({
    allDisplayed: true,
    hardwareApproval: false,
    webGpuContent: false,
  });
  rows[2].presentedTime = 0;
  expect(review(rows)).toMatchObject({
    handoff: true,
    allDisplayed: false,
    hardwareApproval: false,
  });
});
it.each([
  (r) => r.pop(),
  (r) => r.splice(4, 4),
  (r) => r[2].epoch++,
  (r) => r[2].window++,
  (r) => (r[2].visible = 0),
  (r) => (r[2].estimated = true),
  (r) => (r[2].source = 'GPUCompletion'),
  (r) => (r[6].drawable = 0),
  (r) => (r[2].presentedTime = 2),
  (r) => (r[2].sameLayer = false),
  (r) => r[3].seq++,
  (r) => r[3].revision++,
  (r) => r[7].wait--,
  (r) => r[11].surface++,
  (r) => (r[9].ok = 0),
  (r) => (r[1].kind = 'copy'),
  (r) => (r[1].scope = 'webview-content'),
])('rejects an incomplete or conflicting chain %#', (change) => {
  const rows = sample();
  change(rows);
  expect(() => review(rows)).toThrow();
});
