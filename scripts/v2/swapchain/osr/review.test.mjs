import { expect, it } from 'vitest';
import { review } from './review.mjs';

// In-memory parser samples only.
function fixture() {
  const identity = { window: 7, layer: 'fixture' };
  const frames = [0, 1, 2].map((i) => {
    const n = i + 1;
    const word = [2765511465, 2748668970, 2731826475][i];
    const marker = { seq: 41 + i, revision: 91 + i, word, format: 'bgra8unorm' };
    const common = { ...identity, drawable: n, generation: 1 };
    return {
      ...marker,
      marker,
      expected: word,
      format: 'bgra',
      request: n,
      paint: n + 0.1,
      released: n + 0.2,
      copy: {
        ...common,
        matched: true,
        word,
        surface: 2,
        begin: n,
        complete: n + 0.1,
        submitted: n + 0.2,
      },
      receipt: {
        ...common,
        attached: 1,
        source: 'MTLDrawable.addPresentedHandler',
        presentedTime: 0,
        observed: n + 0.4,
      },
    };
  });
  return {
    scope: 'synthetic-osr',
    hardwareApproval: false,
    identity,
    paints: 5,
    releases: 5,
    frames,
    rejected: [{ expected: 2765511465, copy: { word: 2782288425, matched: false } }],
  };
}
it('keeps texture delivery distinct from display and pen acceptance', () => {
  const r = fixture();
  expect(review(r)).toMatchObject({
    textureHandoff: true,
    allDisplayed: false,
    hardwareApproval: false,
  });
  for (const f of r.frames) f.receipt.presentedTime = f.copy.submitted + 0.1;
  expect(review(r)).toMatchObject({
    allDisplayed: true,
    sutuCanvas: false,
    hardwareApproval: false,
  });
});
it.each([
  (r) => r.frames[0].copy.word++,
  (r) => r.frames[0].marker.revision++,
  (r) => (r.frames[2].copy.surface = 0),
  (r) => (r.frames[2].receipt.layer = 'retired'),
  (r) => r.frames[2].receipt.generation++,
  (r) => r.frames[1].receipt.drawable--,
  (r) => (r.frames[1].receipt.source = 'paint'),
  (r) => (r.frames[2].receipt.presentedTime = 1),
  (r) => r.releases--,
  (r) => r.frames.pop(),
  (r) => (r.rejected[0].copy.submitted = 1),
  (r) => (r.rejected = []),
  (r) => (r.hardwareApproval = true),
])('rejects conflicting OSR evidence %#', (mutate) => {
  const r = fixture();
  mutate(r);
  expect(() => review(r)).toThrow();
});
