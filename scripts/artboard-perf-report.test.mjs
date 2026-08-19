import { describe, expect, it } from 'vitest';
import { aggregateRecords, evaluateThresholds } from './artboard-perf-report-core.mjs';

describe('artboard perf report', () => {
  it('aggregates p50 and p95 values', () => {
    const rows = aggregateRecords(
      Array.from({ length: 20 }, (_, index) => ({
        label: 'return click -> artboard painted',
        duration_ms: index + 1,
        runtime: 'tauri',
      })),
      ['return click -> artboard painted']
    );
    expect(rows[0]).toMatchObject({ count: 20, p50_ms: 10, p95_ms: 19 });
  });

  it('fails when a required threshold label is missing', () => {
    expect(
      evaluateThresholds([], {
        minimum_samples: 20,
        labels: { 'return click -> artboard painted': { p95_ms: 50 } },
      })
    ).toContain('return click -> artboard painted: required label missing');
  });
});
