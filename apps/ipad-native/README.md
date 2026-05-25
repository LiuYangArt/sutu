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
3. Pressure affects radius and opacity.
4. Brush size slider.
5. Clear canvas button.
6. Basic frame/input metrics HUD.

## First Spike Notes

The first physical iPad spike passed on 2026-05-25. Two early rendering issues were fixed:

1. The Metal present pass must not vertically mirror the canvas texture.
2. Fast strokes need distance-based dab placement plus matching Swift/Metal per-dab uniform layout; use an `MTLBuffer` for larger dab batches.
