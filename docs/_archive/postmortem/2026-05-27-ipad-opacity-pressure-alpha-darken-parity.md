# iPad Opacity Pressure Alpha-Darken Parity

**Date**: 2026-05-27
**Status**: Closed
**Area**: `apps/ipad-native` brush pressure, Metal tile renderer, desktop parity

## Symptoms

1. With opacity pressure enabled, iPad strokes looked like flow pressure: low pressure mainly reduced accumulation speed instead of setting a lower dab alpha ceiling.
2. With opacity pressure disabled, changing the opacity slider looked mostly correct.
3. Earlier fixes also exposed two tile regressions: stroke commit was scaled into a small tile fragment, and tile placement could shift when committing active stroke tiles.

## Root Cause

The iPad brush path treated opacity as alpha contribution in the dab path. That makes opacity visually overlap with flow, because both reduce the amount deposited per dab.

The desktop GPU path does something different:

1. `flow` is the per-dab source alpha multiplier.
2. `opacity` is the alpha-darken ceiling for that dab.
3. Stroke-level opacity is applied only when the active stroke buffer is composited back.
4. Pressure opacity therefore must change the per-dab ceiling, not the per-dab source alpha.

## Fix

1. Changed the iPad Metal brush from render-pass blending to a compute pass that reads the existing stroke tile, applies alpha-darken per pixel, and writes the updated tile.
2. Kept `flow` as `mask * sample.flow`.
3. Kept `opacity` as `sample.opacity` ceiling, normalized against the stroke opacity before the stroke-level composite.
4. Used a separate active stroke tile store, then source-over composited the stroke back into the layer tile on stroke end.
5. Fixed stroke commit coordinates by using `tileCommitVertex` for tile render targets and `tileCompositeVertex` only for full-canvas presentation.
6. Added/updated Swift tests for pressure mapping so opacity pressure does not silently change flow.

## Verification

Commands run on 2026-05-27:

```bash
cd /Users/apple/CodeProjects/sutu/apps/ipad-native
xcodebuild test -project SutuPad.xcodeproj -scheme SutuPad -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)' CODE_SIGNING_ALLOWED=NO
# Result: TEST SUCCEEDED, 9 tests passed

xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
# Result: BUILD SUCCEEDED

cd /Users/apple/CodeProjects/sutu
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
# Result: device build/install/launch succeeded on com.sutu.ipad.spike
```

User device check after deployment: opacity pressure now looks correct.

## Guardrails

1. Do not multiply opacity pressure directly into dab alpha on iPad; that recreates flow-like behavior.
2. For desktop parity, compare against `src/gpu/shaders/computeTextureBrush.wgsl` and `src/components/Canvas/brushRenderer/helpers.ts` before changing opacity/flow semantics.
3. If active stroke preview looks right but stroke commit is tiny or misplaced, inspect the vertex shader used for the commit target before changing tile math.
4. Keep pressure mapping testable as a pure Swift function; shader-only fixes are too hard to regress reliably.

## Follow-up Entry Points

1. `apps/ipad-native/SutuPad/Model/BrushSettings.swift`
2. `apps/ipad-native/SutuPad/Rendering/MetalRenderer.swift`
3. `apps/ipad-native/SutuPad/Rendering/Shaders/SutuBrush.metal`
4. `apps/ipad-native/SutuPadTests/BrushPressureMapperTests.swift`
5. `docs/plans/2026-05-27-ipad-basic-drawing-app-plan.md`
