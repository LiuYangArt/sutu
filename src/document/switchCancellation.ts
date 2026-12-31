// The command router owns Escape. A nested rollback must not cancel itself.
let current: (() => boolean) | undefined;
export function allowSwitchCancellation(cancel: () => boolean) {
  current = cancel;
  return () => {
    if (current === cancel) current = undefined;
  };
}
export function cancelSwitch() {
  return current?.() ?? false;
}
