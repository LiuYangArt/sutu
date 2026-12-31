import { documentTarget, sameDocument } from './transactions';

// Each scheduled retry asks the file store to capture the latest committed
// state in the original session. Never rerun the edit that requested it.
export function checkpointScheduler(save: () => Promise<boolean>, exhausted?: () => void) {
  let serial = 0;
  let pending: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  const cancel = () => {
    serial++;
    wake?.();
    wake = undefined;
    pending = undefined;
  };
  const schedule = (afterFailure = false) => {
    cancel();
    const owner = serial,
      target = documentTarget();
    const valid = () => owner === serial && sameDocument(target);
    pending = Promise.resolve()
      .then(async () => {
        for (const delay of afterFailure ? [250, 1000, 3000] : [0, 250, 1000, 3000]) {
          if (!valid()) return;
          if (delay)
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delay);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            });
          if (!valid()) return;
          wake = undefined;
          try {
            if (await save()) return;
          } catch (error) {
            console.error('[Recovery] Checkpoint attempt failed', error);
          }
        }
        if (valid()) {
          exhausted?.();
          console.error('[Recovery] Retry budget exhausted. Keeping last recoverable checkpoint.');
        }
      })
      .finally(() => {
        if (owner === serial) pending = undefined;
      });
  };
  return {
    schedule,
    cancel,
    wait: async () => {
      while (pending) await pending;
    },
  };
}
