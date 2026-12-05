import { describe, expect, it } from 'vitest';

import { classifyFileSize, countLines, isRelevantSourceFile } from './file_size_guard.mjs';

const thresholds = {
  warn: 500,
  action: 800,
  soft: 1000,
  hard: 1500,
};

describe('file_size_guard', () => {
  it('counts lines without over-counting trailing newline', () => {
    expect(countLines('alpha\nbeta\n')).toBe(2);
    expect(countLines('alpha\nbeta')).toBe(2);
    expect(countLines('')).toBe(0);
  });

  it('filters runtime files and ignores docs/tests', () => {
    expect(isRelevantSourceFile('src/components/Canvas/index.tsx')).toBe(true);
    expect(isRelevantSourceFile('src-tauri/src/commands.rs')).toBe(true);
    expect(isRelevantSourceFile('docs/plans/example.md')).toBe(false);
    expect(isRelevantSourceFile('src/components/__tests__/foo.test.ts')).toBe(false);
  });

  it('fails when a change pushes a file past the soft limit', () => {
    expect(classifyFileSize({ currentLines: 1100, previousLines: 980 }, thresholds)).toMatchObject({
      severity: 'failed',
      policy: 'new-soft-limit-breach',
    });
  });

  it('fails when a hard-limit file keeps growing', () => {
    expect(classifyFileSize({ currentLines: 1700, previousLines: 1650 }, thresholds)).toMatchObject({
      severity: 'failed',
      policy: 'hard-limit-growth',
    });
  });

  it('warns when an existing oversize file still grows below hard limit', () => {
    expect(classifyFileSize({ currentLines: 1300, previousLines: 1260 }, thresholds)).toMatchObject({
      severity: 'warning',
      policy: 'existing-oversize-growth',
    });
  });

  it('warns but allows continuing when an oversize file is shrinking', () => {
    expect(classifyFileSize({ currentLines: 1400, previousLines: 1600 }, thresholds)).toMatchObject({
      severity: 'warning',
      policy: 'oversize-reduced',
    });
  });
});
