import { patchToSource, type Affine } from './snapshot';

type Asset = {
  assetId: string;
  revision: number;
  width: number;
  height: number;
  format: 'png' | 'r8';
};
type Parent = { parentImageId: string; sourceRevision: number };
type Push =
  | { pushKind: 'independent' }
  | ({ pushKind: 'full_version' } & Parent)
  | ({
      pushKind: 'region_patch';
      mask: Asset;
      exportRect: { x: number; y: number; width: number; height: number };
      sourceToDocument: Affine;
      imageToDocument: Affine;
      patchToSource: Affine;
    } & Parent);
export type BoardOperation = {
  protocolVersion: 1;
  boardId: string;
  operationId: string;
  expectedBoardVersion: number;
  imageId: string;
  asset: Asset;
} & Push;
type Ack = { boardId: string; operationId: string; version: number; imageId: string };
export type ReviewOperation = Pick<
  BoardOperation,
  'protocolVersion' | 'boardId' | 'imageId' | 'operationId' | 'expectedBoardVersion'
> & { kind: 'callout.add' | 'callout.resolve'; calloutId: string };
export type Board = {
  callouts?: { calloutId: string; imageId: string; resolved: boolean }[];
  boardId: string;
  version: number;
  cards: BoardOperation[];
  recent: { payload: string; ack: Ack }[];
};

function requireValue(condition: unknown, code = 'INVALID_OPERATION'): asserts condition {
  if (!condition) throw Error(code);
}
function exact(obj: object, keys: string[]) {
  requireValue(
    obj &&
      Object.keys(obj).length === keys.length &&
      keys.every((k) => Object.prototype.hasOwnProperty.call(obj, k))
  );
}
const id = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const natural = (v: number) => Number.isSafeInteger(v) && v >= 0;
function size(a: { width: number; height: number }) {
  return (
    natural(a.width) &&
    natural(a.height) &&
    a.width > 0 &&
    a.height > 0 &&
    a.width * a.height <= 268435456
  );
}
function asset(a: Asset, format: Asset['format']) {
  exact(a, ['assetId', 'revision', 'format', 'width', 'height']);
  requireValue(
    id(a.assetId) && natural(a.revision) && a.revision > 0 && a.format === format && size(a)
  );
}
function matrix(m: Affine) {
  exact(m, ['a', 'b', 'c', 'd', 'tx', 'ty']);
  requireValue(Object.values(m).every(Number.isFinite));
  const det = m.a * m.d - m.b * m.c;
  requireValue(Number.isFinite(det) && det !== 0);
}
function validate(op: BoardOperation) {
  const keys = [
    'protocolVersion',
    'boardId',
    'operationId',
    'expectedBoardVersion',
    'imageId',
    'asset',
    'pushKind',
  ];
  requireValue(
    op?.protocolVersion === 1 &&
      id(op.boardId) &&
      id(op.operationId) &&
      id(op.imageId) &&
      natural(op.expectedBoardVersion)
  );
  asset(op.asset, 'png');
  if (op.pushKind !== 'independent') {
    keys.push('parentImageId', 'sourceRevision');
    requireValue(id(op.parentImageId) && natural(op.sourceRevision));
    if (op.pushKind === 'region_patch') {
      keys.push('mask', 'exportRect', 'sourceToDocument', 'imageToDocument', 'patchToSource');
      asset(op.mask, 'r8');
      const r = op.exportRect;
      exact(r, ['x', 'y', 'width', 'height']);
      requireValue(
        size(r) &&
          natural(r.x) &&
          natural(r.y) &&
          r.width === op.mask.width &&
          r.height === op.mask.height &&
          op.asset.assetId !== op.mask.assetId
      );
      matrix(op.imageToDocument);
      matrix(op.sourceToDocument);
      matrix(op.patchToSource);
      const expected = patchToSource(op.sourceToDocument, op.imageToDocument);
      for (const k of Object.keys(expected) as (keyof Affine)[])
        requireValue(Math.abs(expected[k] - op.patchToSource[k]) <= 1e-9, 'INVALID_MAPPING');
    } else requireValue(op.pushKind === 'full_version');
  }
  exact(op, keys);
}
function canonical(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return JSON.stringify(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonical(v)])
  );
}

// One synchronous publication per board. The host owns persistence and asset storage.
export function boardSession(initial: Board, assets: readonly Asset[]) {
  let state = structuredClone(initial);
  const available = structuredClone(assets);
  function submit(input: BoardOperation | ReviewOperation) {
    const op = structuredClone(input);
    if ('kind' in op) {
      exact(op, [
        'protocolVersion',
        'operationId',
        'boardId',
        'expectedBoardVersion',
        'imageId',
        'kind',
        'calloutId',
      ]);
      requireValue(
        op.protocolVersion === 1 &&
          id(op.boardId) &&
          id(op.operationId) &&
          id(op.imageId) &&
          id(op.calloutId) &&
          natural(op.expectedBoardVersion) &&
          (op.kind === 'callout.add' || op.kind === 'callout.resolve')
      );
    } else validate(op);
    requireValue(state.boardId === op.boardId, 'WRONG_BOARD');
    const payload = canonical(op);
    const prior = state.recent.find((r) => r.ack.operationId === op.operationId);
    if (prior) {
      requireValue(prior.payload === payload, 'ID_CONFLICT');
      return structuredClone(prior.ack);
    }
    if (op.expectedBoardVersion !== state.version)
      throw Object.assign(Error('VERSION_CONFLICT'), { latest: structuredClone(state) });
    const cards = state.cards.slice();
    const callouts = state.callouts?.slice() ?? [];
    if ('kind' in op) {
      requireValue(
        cards.some((c) => c.imageId === op.imageId),
        'UNKNOWN_IMAGE'
      );
      const index = callouts.findIndex((c) => c.calloutId === op.calloutId);
      if (op.kind === 'callout.add') {
        requireValue(index < 0, 'DUPLICATE_CALLOUT');
        callouts.push({ calloutId: op.calloutId, imageId: op.imageId, resolved: false });
      } else {
        const item = callouts[index];
        requireValue(item && item.imageId === op.imageId && !item.resolved, 'INVALID_CALLOUT');
        callouts[index] = { ...item, resolved: true };
      }
    } else {
      requireValue(!state.cards.some((c) => c.imageId === op.imageId), 'DUPLICATE_IMAGE');
      for (const a of op.pushKind === 'region_patch' ? [op.asset, op.mask] : [op.asset]) {
        const matches = available.filter(
          (v) => v.assetId === a.assetId && v.revision === a.revision
        );
        requireValue(
          matches.length === 1 && canonical(matches[0]) === canonical(a),
          'UNKNOWN_ASSET'
        );
      }

      if (op.pushKind === 'independent') cards.push(op);
      else {
        const index = cards.findIndex((c) => c.imageId === op.parentImageId);
        requireValue(
          index >= 0 && cards[index]?.asset.revision === op.sourceRevision,
          'STALE_PARENT'
        );
        // The parent relation is the lineage edge. Patches retain their own kind.
        cards.splice(index + 1, 0, op);
      }
    }
    const version = state.version + 1;
    requireValue(natural(version));
    const ack = {
      boardId: state.boardId,
      version,
      operationId: op.operationId,
      imageId: op.imageId,
    };
    state = {
      ...state,
      ...(callouts.length ? { callouts } : {}),
      cards,
      version,
      recent: [...state.recent, { payload, ack }].slice(-128),
    };
    return { ...ack };
  }
  return { submit, snapshot: () => structuredClone(state) };
}

export function projectAnnotation(
  point: { frame: 'normalized-image' | 'board-world'; imageIds: string[]; x: number; y: number },
  source: BoardOperation,
  m: Affine
) {
  if (
    point.frame !== 'normalized-image' ||
    point.imageIds.length !== 1 ||
    point.imageIds[0] !== source.imageId
  )
    return null;
  requireValue([point.x, point.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1));
  matrix(m);
  const x = point.x * source.asset.width,
    y = point.y * source.asset.height;
  return { x: m.a * x + m.c * y + m.tx, y: m.b * x + m.d * y + m.ty };
}
