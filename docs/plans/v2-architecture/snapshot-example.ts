// Executable examples only. The host must repeat the checks at its write boundary.
interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export function patchToSource(source: Affine, image: Affine): Affine {
  const det = source.a * source.d - source.b * source.c;
  if (!Number.isFinite(det) || det === 0) throw new Error('Invalid source transform');
  const x = (u: number, v: number) => (source.d * u - source.c * v) / det;
  const y = (u: number, v: number) => (source.a * v - source.b * u) / det;
  const dx = image.tx - source.tx;
  const dy = image.ty - source.ty;
  const result = {
    a: x(image.a, image.b),
    b: y(image.a, image.b),
    c: x(image.c, image.d),
    d: y(image.c, image.d),
    tx: x(dx, dy),
    ty: y(dx, dy),
  };
  if (!Object.values(result).every(Number.isFinite)) throw new Error('Invalid patch transform');
  return result;
}

interface Identity {
  workspaceId: string;
  docId: string;
  documentEpoch: number;
  selectionRevision: number;
}

export function canCommitSnapshot(
  snapshot: Identity & { baseRevision: number },
  active: Identity & { revision: number; writeState: string }
) {
  if (
    active.workspaceId !== snapshot.workspaceId ||
    active.docId !== snapshot.docId ||
    active.documentEpoch !== snapshot.documentEpoch ||
    active.revision !== snapshot.baseRevision ||
    active.selectionRevision !== snapshot.selectionRevision
  )
    return 'STALE_SNAPSHOT';
  return active.writeState === 'idle' ? 'OK' : 'BUSY';
}
