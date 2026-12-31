import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const requireRow = (ok, reason) => {
  if (!ok) throw Error(reason);
};
const positive = (n) => Number.isSafeInteger(n) && n > 0;

// Dedicated parser. Never emits a WebView ledger or hardware approval.
export function review(rows) {
  requireRow(rows.length === 12, 'Incomplete or extra frame records');
  const first = rows[0],
    frames = [];
  requireRow(
    positive(first.window) && typeof first.layer === 'string' && first.layer.length > 0,
    'Missing surface'
  );
  let lastDrawable = -1,
    lastTime = 0,
    lastObserved = 0,
    surface;
  for (let i = 1; i <= 3; i++) {
    const group = rows.slice((i - 1) * 4, i * 4);
    for (const row of group) {
      requireRow(
        row.scope === 'native-synthetic' &&
          row.synthetic === true &&
          row.hardwareApproval === false,
        'Wrong scope'
      );
      requireRow(
        row.index === i &&
          row.epoch === 1 &&
          row.window === first.window &&
          row.layer === first.layer &&
          row.attached === 1 &&
          row.visible === 1,
        'Stale or hidden surface'
      );
    }
    const { submit, producer, copy, receipt } = Object.fromEntries(group.map((r) => [r.kind, r]));
    requireRow(submit === group[0] && producer && copy && receipt, 'Incomplete or duplicate stage');
    surface ??= producer.surface;
    requireRow(
      producer.ok === 1 &&
        copy.ok === 1 &&
        positive(surface) &&
        surface === producer.surface &&
        surface === copy.surface &&
        producer.signal === i &&
        copy.wait === i &&
        copy.signaled === i,
      'Missing GPU handoff'
    );
    requireRow(
      copy.bytes === 160 * 96 * 4 &&
        submit.seq === 40 + i &&
        submit.revision === 90 + i &&
        copy.seq === submit.seq &&
        copy.revision === submit.revision,
      'Wrong pixel witness'
    );
    requireRow(
      Number.isSafeInteger(submit.drawable) &&
        submit.drawable > lastDrawable &&
        copy.drawable === submit.drawable &&
        receipt.drawable === submit.drawable &&
        receipt.sameLayer === true,
      'Unmatched drawable'
    );
    lastDrawable = submit.drawable;
    requireRow(
      receipt.source === 'MTLDrawable.addPresentedHandler' && receipt.estimated === false,
      'Predicted or unknown source'
    );
    const { presentedTime: t, observed } = receipt;
    requireRow(
      [submit.submitted, t, observed].every(Number.isFinite) &&
        submit.submitted > lastObserved &&
        observed >= submit.submitted,
      'Invalid callback clock'
    );
    lastObserved = observed;
    requireRow(
      t === 0 || (t > lastTime && t >= submit.submitted && t <= observed),
      'Out of interval'
    );
    if (t > 0) lastTime = t;
    frames.push({
      seq: copy.seq,
      revision: copy.revision,
      drawable: copy.drawable,
      presentedTime: t,
      displayed: t > 0,
    });
  }
  return {
    scope: 'native-synthetic',
    handoff: true,
    frames,
    allDisplayed: frames.every((f) => f.displayed),
    webGpuContent: false,
    hardwareApproval: false,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = review(
    readFileSync(process.argv[2], 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  );
  console.log(JSON.stringify(result, null, 2));
  if (!result.allDisplayed) process.exitCode = 4;
}
