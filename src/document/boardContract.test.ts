import { it, expect } from 'vitest';
import {
  boardSession,
  projectAnnotation,
  type BoardOperation,
} from '../../packages/contracts/board';
const asset = { assetId: 'a', format: 'png', width: 100, height: 100, revision: 8 } as const;
const mask = { ...asset, format: 'r8', assetId: 'm' } as const;
const result = { ...asset, assetId: 'result', width: 200, height: 200 };
const assets = [asset, mask, result];
const origin = {
  protocolVersion: 1,
  boardId: 'b',
  operationId: 'open',
  imageId: 'source',
  asset,
  expectedBoardVersion: 0,
  pushKind: 'independent',
} as const;
const sourceToDocument = { a: 2, b: 0, c: 0, d: 2, tx: -20, ty: -40 };
const patch = {
  ...origin,
  pushKind: 'region_patch',
  operationId: 'add',
  expectedBoardVersion: 1,
  imageId: 'p',
  asset: result,
  mask,
  parentImageId: 'source',
  sourceRevision: 8,
  exportRect: { x: 60, y: 80, width: 100, height: 100 },
  sourceToDocument,
  imageToDocument: { ...sourceToDocument, a: 0.5, d: 0.5, tx: 60, ty: 80 },
  patchToSource: { ...sourceToDocument, a: 0.25, d: 0.25, tx: 40, ty: 60 },
} as const;
function fixture() {
  const s = boardSession({ boardId: 'b', version: 0, cards: [], recent: [] }, assets);
  s.submit(origin);
  return s;
}
it('round trips a patch, serializes competing operations and deduplicates after restart', async () => {
  const s = fixture();
  const full = {
    ...origin,
    pushKind: 'full_version',
    operationId: 'full',
    imageId: 'v2',
    asset: result,
    expectedBoardVersion: 1,
    parentImageId: 'source',
    sourceRevision: 8,
  } as const;
  const [a, b] = await Promise.allSettled([patch, full].map(async (op) => s.submit(op)));
  expect(a?.status).toBe('fulfilled');
  expect(b).toMatchObject({
    status: 'rejected',
    reason: { message: 'VERSION_CONFLICT', latest: { version: 2 } },
  });
  s.submit({ ...full, expectedBoardVersion: 2 });
  const restored = boardSession(JSON.parse(JSON.stringify(s.snapshot())), assets);
  expect(restored.submit(JSON.parse(JSON.stringify(patch)))).toMatchObject({
    version: 2,
    imageId: 'p',
  });
  expect(() => restored.submit({ ...patch, imageId: 'other' })).toThrow('ID_CONFLICT');
  expect(restored.snapshot().cards.map((c) => c.imageId)).toEqual(['source', 'v2', 'p']);
  expect(restored.snapshot().cards[2]).toEqual(patch);
});
it('rejects malformed assets, absent bindings, old versions and doubled offsets atomically', () => {
  const s = fixture(),
    base = s.snapshot();
  for (const changes of [
    { protocolVersion: 2 },
    { expectedBoardVersion: undefined },
    { mask: null },
    { mask: { ...mask, width: 1 } },
    { asset: { ...result, revision: 7 } },
    { parentImageId: '' },
    { sourceRevision: 1 },
    { boardId: 'wrong' },
    { pushKind: 'independent' },
    { sourceToDocument: { ...sourceToDocument, a: 0 } },
    { patchToSource: { ...patch.patchToSource, tx: 100 } },
  ]) {
    expect(() => s.submit({ ...patch, ...changes } as BoardOperation)).toThrow();
    expect(s.snapshot()).toEqual(base);
  }
});
it('projects only normalized points belonging to this image', () => {
  const p = { x: 0.5, y: 0.7, frame: 'normalized-image', imageIds: ['source'] } as const;
  const point = { ...p, imageIds: [...p.imageIds] };
  expect(projectAnnotation(point, origin, sourceToDocument)).toEqual({ x: 80, y: 100 });
  expect(
    projectAnnotation({ ...point, frame: 'board-world' }, origin, sourceToDocument)
  ).toBeNull();
  expect(
    projectAnnotation({ ...point, imageIds: ['source', 'p'] }, origin, sourceToDocument)
  ).toBeNull();
});
