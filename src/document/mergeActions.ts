type Merge = (ids?: string[]) => number | Promise<number>;
let owner: Merge | undefined;
export function registerMerge(handler: Merge) {
  owner = handler;
  return () => {
    if (owner === handler) owner = undefined;
  };
}
export function requestMerge(ids?: string[]) {
  if (!owner) return;
  void Promise.resolve(owner(ids?.slice())).catch((error) =>
    console.error('[Document] Merge failed', error)
  );
}
