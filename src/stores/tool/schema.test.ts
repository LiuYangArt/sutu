import { describe, expect, it } from 'vitest';
import { isStrokeTool, supportsTemporaryEyedropper } from './schema';

describe('stroke tool classification', () => {
  it.each([
    ['dodge', true],
    ['burn', true],
    ['brush', true],
    ['eraser', true],
    ['fan-brush', true],
    ['move', false],
  ] as const)('%s => %s', (tool, expected) => {
    expect(isStrokeTool(tool)).toBe(expected);
  });
});

describe('temporary eyedropper capability', () => {
  it.each([
    ['brush', true],
    ['eraser', true],
    ['fan-brush', true],
    ['texture-lasso', true],
    ['dodge', false],
    ['burn', false],
    ['lasso', false],
  ] as const)('%s => %s', (tool, expected) => {
    expect(supportsTemporaryEyedropper(tool)).toBe(expected);
  });
});
