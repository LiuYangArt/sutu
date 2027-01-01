export const WEB_DRAFT_IDLE_DELAY_MS = 1_500;
export const WEB_DRAFT_MAX_DIRTY_WINDOW_MS = 20_000;

export function resolveWebDraftAutosaveDelayMs(args: {
  now: number;
  lastSaveAt: number;
  dirtySinceAt: number | null;
  minIntervalMs: number;
  idleDelayMs?: number;
  maxDirtyWindowMs?: number;
}): number {
  const idleDelayMs = args.idleDelayMs ?? WEB_DRAFT_IDLE_DELAY_MS;
  const maxDirtyWindowMs = args.maxDirtyWindowMs ?? WEB_DRAFT_MAX_DIRTY_WINDOW_MS;
  const remainingIntervalMs = Math.max(0, args.lastSaveAt + args.minIntervalMs - args.now);
  const idleEligibleDelayMs = Math.max(idleDelayMs, remainingIntervalMs);
  if (args.dirtySinceAt === null) {
    return idleEligibleDelayMs;
  }
  const dirtyAgeMs = Math.max(0, args.now - args.dirtySinceAt);
  if (dirtyAgeMs >= maxDirtyWindowMs) {
    return 0;
  }
  const remainingDirtyWindowMs = Math.max(0, maxDirtyWindowMs - dirtyAgeMs);
  return Math.min(idleEligibleDelayMs, remainingDirtyWindowMs);
}
