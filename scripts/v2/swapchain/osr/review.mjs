import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const word = (s, r) => {
  const v = s | (r << 8);
  return (v | (~v << 16)) >>> 0;
};
const positive = (n) => Number.isSafeInteger(n) && n > 0;
export function review(report) {
  const { identity, paints, releases, rejected, frames } = report;
  check(
    report.scope === 'synthetic-osr' &&
      report.hardwareApproval === false &&
      positive(identity.window) &&
      typeof identity.layer === 'string' &&
      identity.layer.length > 0,
    'Invalid scope'
  );
  check(
    frames.length === 3 &&
      releases === paints &&
      positive(paints) &&
      paints >= frames.length + rejected.length,
    'Missing or unreleased frames'
  );
  check(
    rejected.some((r) => r.expected === word(41, 91) && r.copy.word === word(41, 90)) &&
      rejected.every(
        (r) =>
          r.copy.matched === false && r.copy.word !== r.expected && r.copy.submitted === undefined
      ),
    'Missing mismatch refusal'
  );
  let lastDraw = -1,
    lastObserved = 0,
    lastRelease = 0;
  const results = frames.map((f, i) => {
    const { seq, revision, expected, marker, copy: c, receipt: r, request, paint, released } = f;
    check(
      seq === 41 + i &&
        revision === 91 + i &&
        expected === word(seq, revision) &&
        marker.seq === seq &&
        marker.revision === revision &&
        marker.word === expected &&
        c.matched === true &&
        c.word === expected,
      'Mismatched WebGPU marker'
    );
    check(
      f.format === 'bgra' &&
        positive(c.surface) &&
        c.generation === 1 &&
        r.generation === 1 &&
        [c, r].every((v) => v.window === identity.window && v.layer === identity.layer) &&
        r.attached === 1,
      'Stale resource'
    );
    check(
      Number.isSafeInteger(c.drawable) &&
        c.drawable > lastDraw &&
        c.drawable === r.drawable &&
        r.source === 'MTLDrawable.addPresentedHandler',
      'Invalid drawable'
    );
    const { presentedTime: t, observed } = r;
    check(
      [request, paint, released, c.begin, c.complete, c.submitted, t, observed].every(
        Number.isFinite
      ) &&
        request >= lastRelease &&
        paint >= request &&
        released >= paint &&
        c.begin >= lastObserved &&
        c.complete >= c.begin &&
        c.submitted >= c.complete &&
        observed >= c.submitted &&
        (t === 0 || (t >= c.submitted && t <= observed)),
      'Invalid timing'
    );
    lastDraw = c.drawable;
    lastObserved = observed;
    lastRelease = released;
    return {
      seq,
      revision,
      drawable: c.drawable,
      requestToPaintMs: paint - request,
      paintToReleaseMs: released - paint,
      importThroughWaitMs: 1000 * (c.complete - c.begin),
      gpuMs: c.gpuStart > 0 && c.gpuEnd >= c.gpuStart ? 1000 * (c.gpuEnd - c.gpuStart) : null,
      presentedTime: t,
    };
  });
  return {
    scope: report.scope,
    synthetic: true,
    hardwareApproval: false,
    sutuCanvas: false,
    textureHandoff: true,
    explicitProducerFence: false,
    allDisplayed: results.every((f) => f.presentedTime > 0),
    paints,
    releases,
    rejected: rejected.length,
    results,
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = review(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  console.log(JSON.stringify(result, null, 2));
  if (!result.allDisplayed) process.exitCode = 4;
}
