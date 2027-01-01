import type { DisplayTable } from '../../packages/engine/displayLut';
type Display = { set: (table: DisplayTable | null) => void; active: () => boolean };
let current: Display | undefined;
export function registerDisplay(display: Display) {
  current = display;
  return () => {
    if (current === display) current = undefined;
  };
}
export function displayTarget() {
  return current;
}
