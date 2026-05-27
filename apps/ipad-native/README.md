# SutuPad Native Spike

This is the first native iPad drawing spike for Sutu.

## Stack

1. SwiftUI for low-frequency UI.
2. UIKit `MTKView` for canvas hosting and Pencil input.
3. Metal for brush rendering and canvas presentation.
4. No Rust, WebView, JSON, or base64 in the real-time drawing path.

## Generate Project

```bash
cd apps/ipad-native
xcodegen generate
```

## Build Simulator Target

```bash
cd apps/ipad-native
xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

If Xcode reports that the Metal toolchain is missing, install it with:

```bash
xcodebuild -downloadComponent MetalToolchain
```

## Real Device Test

Preferred deploy path:

```bash
cd ../..
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
```

Manual Xcode path:

1. Open `apps/ipad-native/SutuPad.xcodeproj` in Xcode.
2. Select the `SutuPad` scheme.
3. Select a physical iPad.
4. Set a valid signing team if Xcode asks for one.
5. Run on device and test fast strokes, low-pressure starts, circles, and brush size changes.

## Current Scope

1. A4 portrait canvas: `2480 x 3508` logical pixels.
2. Round brush.
3. Pressure affects size, opacity, and flow through `BrushPressureMapper`.
4. Brush panel controls size, opacity, flow, pressure toggles, and HSV color.
5. Clear canvas button.
6. Tile-native renderer foundation with `512 x 512` lazy tile allocation.
7. Active stroke tile store with desktop-style alpha-darken: flow is per-dab accumulation, opacity is the dab alpha ceiling.
8. Synthetic tile benchmark button and tile/frame/effective-brush HUD.

## Current Device Baseline

The tile renderer slice passed physical iPad verification on 2026-05-27 after fixing a tile-composite Y-axis regression.

Observed baseline on device:

1. `Frame`: `0.07 ms`
2. `Avg`: `1.00 ms`
3. `Bench`: `5.57 ms`
4. `Bench frame`: `1.34 ms`
5. `Bench tiles`: `20/20`
6. `Bench samples`: `720`

## First Spike Notes

The first physical iPad spike passed on 2026-05-25. Two early rendering issues were fixed:

1. The Metal present pass must not vertically mirror the canvas texture.
2. Fast strokes need distance-based dab placement plus matching Swift/Metal per-dab uniform layout; use an `MTLBuffer` for larger dab batches.

The first tile-native follow-up on 2026-05-27 added another guardrail:

3. If strokes break at tile seams or drift away from the Pencil tip after enabling tiling, inspect tile composite UV orientation before changing input mapping or dab interpolation.

The brush opacity follow-up on 2026-05-27 added another guardrail:

4. Do not multiply opacity pressure into dab alpha. Match the desktop GPU path: `flow` controls accumulation, `opacity` controls the per-dab alpha-darken ceiling, and stroke opacity is applied when the active stroke tile is composited back.

Current continuation plan: `docs/plans/2026-05-27-ipad-basic-drawing-app-plan.md`. The next implementation slice is Phase 3A, basic layer store and normal composite.
