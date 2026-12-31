# Issue #237 R8 floating undo / anchor flicker

Date: 2026-07-13

## Symptoms

- Moving a lasso selection and pressing `Ctrl+Z` before `Ctrl+D` could remove earlier content instead of undoing the floating move.
- `Ctrl+D` anchor and the first move could show a one-frame gap where the floating content was not visible.

## Root Cause

- History undo read the undo stack before `onBeforeCanvasMutation('history-undo')` finished anchoring the floating move. The move entry was pushed too late, so `Ctrl+Z` could consume the previous stroke.
- Forced anchor skipped commit during `history-undo/history-redo`, leaving the floating session cleared without a committed history entry.
- Selection shortcut paths recorded the pre-anchor selection snapshot, which could add a selection entry above the move entry and hide stack pollution.

## Fix

- `useLayerHistoryNavigation` now anchors before reading undo/redo entries.
- `finalizeMoveFloatingSelectionSession` commits move pixels and pushes the move history entry even for history-triggered anchors, but suppresses the redundant render for the immediate undo/redo path.
- Selection mutation helpers now snapshot after the anchor step, so `Ctrl+D` does not add a stale selection entry over the move entry.
- E2E helpers now assert the top history entry type instead of forgiving stack pollution.

## Regression Coverage

- Unit: `useLayerHistoryNavigation` verifies anchor-before-read for undo/redo.
- E2E: direct `Ctrl+Z` while floating restores pre-move pixels and selection, and the redo stack top is the forced move entry.
- E2E: anchor frame and next frame keep the destination pixel visible.
- E2E: large-canvas repeated sessions undo one move entry at a time, with explicit selection entries undone separately.

## Future Debug Entry Points

- `src/components/Canvas/layerOperations/useLayerHistoryNavigation.ts`
- `src/components/Canvas/moveTool/finalizeMoveFloatingSelectionSession.ts`
- `src/commands/registry.ts`
- `src/components/Canvas/useKeyboardShortcuts.ts`
- `e2e/move-tool.spec.ts`
- `e2e/move-floating-large.spec.ts`