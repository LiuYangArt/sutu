import { describe, expect, it } from 'vitest';
import { isStrokeTool } from './schema';

describe('stroke tool classification', () => {
  it.each([['brush', true], ['eraser', true], ['fan-brush', true], ['move', false]] as const)('%s => %s', (tool, expected) => {
    expect(isStrokeTool(tool)).toBe(expected);
  });
});
