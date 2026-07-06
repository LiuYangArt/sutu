# 2D Brush Right-Button Lasso Plan

> Date: 2026-07-06
> Status: Implemented
> Scope: 2D canvas brush/eraser right-button temporary lasso gestures.

## Direct Conclusion

Implement this as a temporary canvas gesture, not as a real tool switch.

- Brush/Eraser + right-button drag in normal 2D canvas starts freehand lasso selection after the existing right-click drag threshold.
- Brush/Eraser + Alt + right-button uses temporary polygonal lasso. The user holds Alt + right button, then clicks/places polygonal vertices with right-button presses; releasing Alt commits through the existing polygonal lasso behavior.
- Right-button click below threshold keeps the existing Brush Quick Panel.
- Skysphere 3D sphere view keeps right-button drag as orbit and must not start lasso.

## Current System

Relevant code paths:

- `src/components/Canvas/canvasUi/pointerGestureSession.ts`: already distinguishes right-click vs right-drag by `general.rightClickDragThresholdPx`, and drives skysphere orbit.
- `src/components/Canvas/canvasUi/useCanvasUiInteractions.ts`: intercepts right-button gestures before normal pointer dispatch and currently opens transform/selection/brush context menus on click.
- `src/components/Canvas/useSelectionHandler.ts`: existing lasso implementation supports freehand and Alt polygonal modes, but only when `currentTool === 'lasso'`.
- `src/components/Canvas/useAltEyedropper.ts`: Alt on brush/eraser temporarily switches to eyedropper, so Alt + right-button must override this only for the canvas gesture.
- `src/components/Canvas/inputSession/pointerToolDispatch.ts`: current selection routing is tied to `isSelectionToolActive`.

## Conflicts And Decisions

1. Brush quick panel
   - Conflict: right-click click already opens the panel.
   - Decision: keep click behavior; only drag beyond threshold starts lasso.

2. Skysphere orbit
   - Conflict: right-button drag in 3D sphere view already rotates the camera.
   - Decision: orbit wins whenever `documentKind === 'skysphere' && skysphereViewMode === 'sphere'`. Temporary lasso is 2D-only.

3. Alt eyedropper
   - Conflict: Alt switches brush/eraser to temporary eyedropper before pointerdown.
   - Decision: on canvas Alt + right-button, detect `previousToolRef.current` from the temporary eyedropper bridge and treat brush/eraser as the effective source tool. Do not change global Alt eyedropper behavior for left-button sampling.

4. Selection tool state
   - Conflict: selection handler currently keys behavior off `currentTool`.
   - Decision: add an explicit temporary lasso override to the selection runtime instead of calling `setTool('lasso')`. This avoids toolbar flicker and brush profile side effects.

## Implementation Plan

1. Add a small lasso gesture mode type, likely `'freehand' | 'polygonal'`, threaded from canvas UI runtime into pointer handling.
2. Extend `useSelectionHandler` with optional override methods for temporary lasso:
   - begin temporary lasso at a canvas point with freehand or polygonal mode
   - move temporary lasso using existing creation path update logic
   - end temporary lasso using existing commit semantics
     The core lasso point creation, selection modes, history snapshot, mask commit, skysphere commit guard, and auto-fill callbacks should remain reused.
3. Update right-pointer gesture session to support a third drag action besides skysphere orbit: temporary lasso.
   - begin tracks right-button down
   - if movement exceeds threshold and 2D brush/eraser source is active, start lasso and suppress context menu
   - while dragging, feed pointermove into lasso
   - on pointerup, finish freehand lasso or keep polygonal behavior consistent with existing Alt lasso rules
4. Add Alt + right-button override:
   - if current tool is temporary eyedropper but previous tool is brush/eraser, use previous tool as the gesture source
   - prevent eyedropper sampling for that right-button session
5. Keep normal pointer stroke input untouched. Left-button brush drawing, WinTab/MacNative ingress, and unified stroke routing should not be modified.
6. Add focused tests for routing behavior:
   - right-click without drag opens Brush Quick Panel
   - brush right-drag starts temporary lasso, not brush stroke
   - Alt + right-button from temporary eyedropper starts polygonal lasso
   - skysphere sphere right-drag still orbits and does not start lasso

## Verification Plan

- Run targeted unit tests for pointer gesture/session behavior.
- Run `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile quick --json` after source changes.
- Review this document against the final diff and explicitly note any deviations.

## Out Of Scope

- Changing default lasso UI labels or toolbar state.
- Rebinding shortcuts.
- Extending temporary lasso to touch, pen barrel buttons, or 3D skysphere selection.
- Changing Alt + left-button eyedropper behavior.

## Implementation Review

Checked against the plan after implementation:

1. Temporary gesture, no real tool switch: implemented through `beginTemporaryLasso` / `moveTemporaryLasso` / `endTemporaryLasso` on the selection runtime.
2. Right-click click vs drag: click under threshold still opens the current context menu; drag starts temporary freehand lasso.
3. Alt + right-button: starts polygonal lasso immediately and blocks eyedropper sampling for that right-button session.
4. Skysphere 3D: `canOrbitSkysphere` keeps orbit priority and prevents temporary lasso from starting.
5. Normal stroke input: left-button brush/eraser stroke routing was not changed.
6. Tests: added focused right-button gesture coverage in `skyspherePointerGesture.test.ts` and reran existing selection handler coverage.

Deviation: the polygonal temporary lasso commits on Alt key release, matching the existing Alt polygonal lasso behavior. Right-button release only adds the current vertex.
