# 2026-05-30 UI panel pen-input passthrough fix

## Symptom
- In the brush right-click quick panel, tapping a brush preset could also start painting on the canvas underneath.
- The same class of bug could affect any UI panel rendered inside the canvas container if it did not actively participate in canvas-input locking.

## Root cause
- The canvas input pipeline already had a global non-canvas pointer lock via `useUiInteractionStore`.
- That lock only activated for pointer events whose target was outside the canvas container.
- `BrushQuickPanel` is rendered inside the canvas container, so its pointer interaction bypassed the existing non-canvas lock and native/dom pointer ingestion could continue into the canvas draw path.

## Fix
- Reused the existing canvas input lock in `src/components/Canvas/BrushQuickPanel.tsx`.
- Acquire the lock on panel `pointerdown`.
- Release the lock on `pointerup`, `pointercancel`, `lostpointercapture`, panel close, and unmount.
- Added a regression test to assert that quick-panel interaction locks canvas input and releases it on pointer end.

## Verification
- `pnpm vitest run src/components/Canvas/__tests__/BrushQuickPanel.test.tsx`
- `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile quick --paths "src/components/Canvas/BrushQuickPanel.tsx,src/components/Canvas/__tests__/BrushQuickPanel.test.tsx" --json`

## Future debugging entry
- If pen input appears to bypass UI again, inspect `src/stores/uiInteraction.ts` and the panel component's pointer lifecycle first.
- Then confirm the pointer target is covered by either `bindNonCanvasPointerLock` or an explicit per-panel canvas input lock.
