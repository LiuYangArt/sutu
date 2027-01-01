export interface Affine {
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

export interface Identity {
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

export type SnapshotLease = Readonly<
  Identity & {
    snapshotId: string;
    baseRevision: number;
    pluginId: string;
    generation: number;
    deviceEpoch: number;
    expiresAt: number;
  }
>;
export type CommitContext = Identity & {
  revision: number;
  writeState: 'idle' | 'stroke' | 'transform' | 'committing' | 'closing';
  docKind: 'canvas' | 'skysphere';
  pluginId: string;
  generation: number;
  deviceEpoch: number;
  deviceLost: boolean;
};

// Call again synchronously at publication, with the current host state.
// The caller owns serialization and must not await between validation and publication.
export function checkPlacement(
  lease: SnapshotLease,
  request: {
    snapshotId: string;
    target: Omit<Identity, 'selectionRevision'> & { expectedRevision: number };
  },
  active: CommitContext,
  now: number
) {
  if (active.deviceLost || active.deviceEpoch !== lease.deviceEpoch) return 'DEVICE_LOST';
  if (active.pluginId !== lease.pluginId || active.generation !== lease.generation)
    return 'REVOKED';
  const target = request.target;
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(lease.expiresAt) ||
    now >= lease.expiresAt ||
    lease.snapshotId !== request.snapshotId ||
    target.workspaceId !== lease.workspaceId ||
    target.docId !== lease.docId ||
    target.documentEpoch !== lease.documentEpoch ||
    target.expectedRevision !== lease.baseRevision
  )
    return 'STALE_SNAPSHOT';
  if (active.docKind !== 'canvas') return 'UNSUPPORTED_DOC_KIND';
  return canCommitSnapshot(lease, active);
}
