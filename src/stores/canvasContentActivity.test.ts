import { beforeEach, describe, expect, it } from 'vitest';
import {
  getCanvasContentChangeCount,
  getLayerContentVersion,
  getPaintInputActivity,
  markLayerContentChanged,
  notePaintStrokeActive,
  resetCanvasContentActivityForTests,
} from './canvasContentActivity';

const sources = import.meta.glob<string>(
  ['/src/**/*.ts', '/src/**/*.tsx', '!/src/**/*.test.ts', '!/src/**/*.test.tsx'],
  { query: '?raw', import: 'default', eager: true }
);

function source(path: string): string {
  const text = sources[path];
  if (text === undefined) throw new Error(`missing source ${path}`);
  return text;
}

/** Body of the first block that starts at `signature` (brace matched). */
function blockAfter(text: string, signature: string): string {
  const start = text.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const open = text.indexOf('{', start + signature.length - 1);
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    if (text[index] === '}') depth -= 1;
    if (depth === 0) return text.slice(open, index + 1);
  }
  throw new Error(`unbalanced block after ${signature}`);
}

/** A class method at two-space indent, from its name to its closing brace. */
function methodText(text: string, signature: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const start = normalized.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const end = normalized.indexOf('\n  }\n', start);
  if (end < 0) throw new Error(`no end for ${signature}`);
  return normalized.slice(start, end);
}

function countMatches(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

beforeEach(() => {
  resetCanvasContentActivityForTests();
});

describe('layer content versions', () => {
  it('has no version for a layer that was never written', () => {
    expect(getLayerContentVersion('a')).toBeNull();
  });

  it('gives every write a new version, also across layers', () => {
    markLayerContentChanged('a');
    const first = getLayerContentVersion('a');
    markLayerContentChanged(['b']);
    markLayerContentChanged('a');
    expect(getLayerContentVersion('a')).not.toBe(first);
    expect(getLayerContentVersion('b')).not.toBe(getLayerContentVersion('a'));
  });

  it('treats a write without layer ids as a write to every layer', () => {
    markLayerContentChanged('a');
    const before = getLayerContentVersion('a');
    markLayerContentChanged();
    expect(getLayerContentVersion('a')).not.toBe(before);
    expect(getLayerContentVersion('never-written')).not.toBeNull();
  });

  it('ignores an empty layer list', () => {
    markLayerContentChanged([]);
    expect(getCanvasContentChangeCount()).toBe(0);
  });
});

describe('paint input activity', () => {
  it('records the time a stroke starts and ends', () => {
    notePaintStrokeActive(true);
    expect(getPaintInputActivity().strokeActive).toBe(true);
    expect(getPaintInputActivity().lastPaintInputAtMs).toBeGreaterThan(0);
    notePaintStrokeActive(false);
    expect(getPaintInputActivity().strokeActive).toBe(false);
  });
});

/**
 * Every pixel write must reach `markLayerContentChanged` (plan §5.10). The marks sit in the
 * three implementations every write goes through; this test pins them and the GPU layer
 * texture write sites. A new write path must be added here after checking it is marked.
 */
describe('pixel write entry points', () => {
  it('marks CPU writes in the single markLayerDirty implementation', () => {
    const implementations = Object.entries(sources).filter(([, text]) =>
      /const markLayerDirty = useCallback/.test(text)
    );
    expect(implementations.map(([path]) => path)).toEqual([
      '/src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts',
    ]);
    const body = blockAfter(
      source('/src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts'),
      'const markLayerDirty = useCallback('
    );
    expect(body).toMatch(
      /markLayerContentChanged\(\s*normalizedDirtyLayerIds && normalizedDirtyLayerIds\.length > 0/
    );
  });

  it('marks GPU commits in markLayerTiles', () => {
    const body = blockAfter(
      source('/src/stores/canvasDirtyTiles.ts'),
      'markLayerTiles: (layerId, tiles) =>'
    );
    expect(body).toContain('markLayerContentChanged(layerId)');
  });

  it('marks every GPU layer texture write in the renderer', () => {
    const renderer = source('/src/gpu/layers/GpuCanvasRenderer.ts');
    expect(blockAfter(renderer, 'private bumpLayerContentGeneration(')).toContain(
      'markLayerContentChanged(layerId, baselineUpload)'
    );
    expect(countMatches(renderer, /this\.bumpLayerContentGeneration\(layerId, true\)/g)).toBe(2);
    expect(blockAfter(renderer, '  resize(width: number, height: number): void {')).toContain(
      'markLayerContentChanged()'
    );

    // Layer texture writes go through the layer store; only these files call its write
    // methods, and each write method of the renderer bumps the content generation.
    const writeCall =
      /layerStore\.(getOrCreateTile|uploadTilesFromCanvas|uploadLayerFromCanvas)\(/g;
    const writers = Object.fromEntries(
      Object.entries(sources)
        .map(([path, text]) => [path, countMatches(text, writeCall)] as const)
        .filter(([, count]) => count > 0)
    );
    expect(writers).toEqual({
      '/src/gpu/layers/GpuCanvasRenderer.ts': 6,
      '/src/gpu/layers/gpuTransformHistory.ts': 1,
      '/src/gpu/layers/gpuCanvasRendererColorEffects.ts': 6,
    });

    expect(methodText(renderer, '  applyHistoryTiles(')).toContain('copyHistoryTiles(');
    const writeMethods = [
      'syncLayerFromCanvas(',
      'syncLayerTilesFromCanvas(',
      'commitTransform(',
      'commitStroke(',
      'applyHistoryTiles(',
    ];
    for (const method of writeMethods) {
      expect(methodText(renderer, `  ${method}`), method).toContain(
        'this.bumpLayerContentGeneration('
      );
    }
    const colorEffects = source('/src/gpu/layers/gpuCanvasRendererColorEffects.ts');
    expect(
      countMatches(colorEffects, /ctx\.bumpLayerContentGeneration\(layerId, committedTiles\)/g)
    ).toBe(3);
  });

  it('records paint strokes from the file store', () => {
    const body = blockAfter(source('/src/stores/file.ts'), 'setWebDraftStrokeActive: (active) =>');
    expect(body).toContain('notePaintStrokeActive(active)');
  });
});

it('joins GPU writes to dirty marks and requires full invalidation across unknown writes', async () => {
  const { recordGpuTiles } = await import('@/gpu/layers/layerVersions');
  const { tileChanges } = await import('./tileChanges');
  const id = 'gpu-write';
  const previous = getLayerContentVersion(id);
  markLayerContentChanged(id);
  recordGpuTiles(id, previous, [{ x: 1, y: 2 }], 512);
  expect(tileChanges(id, previous, getLayerContentVersion(id))).toEqual({
    kind: 'tiles',
    size: 256,
    tiles: [
      { x: 2, y: 4 },
      { x: 3, y: 4 },
      { x: 2, y: 5 },
      { x: 3, y: 5 },
    ],
  });
  markLayerContentChanged(id);
  expect(tileChanges(id, previous, getLayerContentVersion(id))).toEqual({ kind: 'full' });
});
