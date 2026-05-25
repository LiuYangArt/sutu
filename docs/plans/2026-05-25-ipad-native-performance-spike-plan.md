# iPad Native Performance Spike Plan

**Date**: 2026-05-25
**Status**: Phase 1 device spike passed
**Goal**: Build the smallest native iPad drawing prototype that can be tested on device for Pencil feel, pressure response, and render latency.

## 1. Decision

Use a native iPad app in this repository:

1. **UI shell**: SwiftUI for low-frequency controls.
2. **Canvas**: UIKit `MTKView` hosted inside SwiftUI.
3. **Input**: UIKit touch handling with Apple Pencil pressure, coalesced touches, and predicted touches.
4. **Rendering**: Metal, with the real-time drawing path owned by the canvas runtime.
5. **Shared Core**: Rust remains for future file/resource/background tasks only. It is not part of the real-time stroke path.

This avoids the previous desktop bottleneck where a high-frequency drawing path crossed a framework/language bridge.

## 2. Hard Boundaries

The real-time drawing path must not call Rust, WebView, JSON, base64, or any Tauri-like bridge.

```text
Pencil input -> native stroke session -> Metal brush render -> present
```

Allowed outside the hot path:

1. Rust Core for ABR/PAT/PSD/ORA/.sutu import/export.
2. SwiftUI for brush size, panels, file commands, settings, and non-realtime UI.
3. Background save/export tasks.

## 3. First Spike Scope

Implement only the minimum needed for true-device performance testing:

1. A4 portrait canvas at 300 DPI logical size: `2480 x 3508` pixels.
2. Simple round brush.
3. Pressure controls brush radius and opacity.
4. Brush size slider.
5. Clear canvas button.
6. Basic performance HUD:
   - frame time
   - average frame time
   - stroke sample count
   - last pressure
   - active predicted sample count

Out of scope for this spike:

1. Layers.
2. PSD/ORA/.sutu save/load.
3. ABR import.
4. Undo/redo.
5. Full iPad product UI.
6. Rust bridge.

## 4. Architecture

```text
apps/ipad-native/SutuPad
  App
    SutuPadApp.swift
    RootView.swift
  UI
    BrushControlPanel.swift
  Canvas
    CanvasHostView.swift
    SutuMetalCanvasView.swift
    CanvasController.swift
    PencilInputController.swift
  Rendering
    MetalRenderer.swift
    Shaders/SutuBrush.metal
  Model
    AppState.swift
```

### Responsibilities

1. `RootView`: SwiftUI layout and low-frequency state wiring.
2. `BrushControlPanel`: brush size and clear controls.
3. `CanvasHostView`: bridges SwiftUI to the stable UIKit/Metal canvas.
4. `SutuMetalCanvasView`: owns Pencil/touch input and forwards samples to the controller.
5. `CanvasController`: keeps canvas state, brush config, and renderer coordination.
6. `PencilInputController`: extracts coalesced and predicted touches.
7. `MetalRenderer`: owns device resources, offscreen canvas texture, brush draw pass, and present pass.

## 5. Performance Rules

1. No per-sample cross-language calls.
2. No image serialization in the drawing path.
3. No GPU readback during drawing.
4. No SwiftUI state mutation per Pencil sample.
5. Metal resources should be reused after initialization.
6. The first prototype may use a single canvas texture; tile-native rendering should be introduced after the native path proves the target feel.

## 6. Device Test Checklist

1. Open `apps/ipad-native/SutuPad.xcodeproj` in Xcode.
2. Select the `SutuPad` scheme.
3. Select a physical iPad target.
4. Run the app.
5. Draw fast diagonal, circular, and low-pressure strokes with Apple Pencil.
6. Adjust brush size and repeat the same strokes.
7. Watch for:
   - first dab latency
   - missed low-pressure starts
   - visible frame drops
   - pressure size response
   - predicted stroke artifacts

## 7. Pass Criteria

The spike passes when a physical iPad can draw continuous round-brush strokes on the default A4 canvas with pressure response and no obvious input/render stalls.

The next engineering step after a pass is a tile-native renderer spike, not file format integration.

## 8. Phase 1 Result（2026-05-25）

Phase 1 is accepted as successful on the connected physical iPad:

1. The native SwiftUI + UIKit `MTKView` + Metal app builds, signs, installs, and launches on device.
2. The default A4 canvas renders on iPad in landscape mode.
3. Apple Pencil input reaches the Metal drawing path without Rust, WebView, JSON, base64, or Tauri-style IPC in the hot path.
4. Pressure affects round brush size/opacity.
5. Axis mapping was corrected after device testing; the rendered stroke now tracks the Pencil direction.
6. Fast-stroke dash artifacts were corrected after fixing both distance spacing and Swift/Metal dab uniform transfer.

This is enough evidence to treat the native iPad route as viable for the next renderer spike.

## 9. Device Debug Lessons

1. Real-device deployment needs three separate states to be green: device unlocked/trusted, developer disk image mounted, and Apple development signing trusted on iPad.
2. Simulator build success is not enough; always run a signed `iphoneos` build and install to the physical iPad.
3. XcodeGen can regenerate the project, so signing settings must either live in `project.yml` or be passed explicitly to the deploy script.
4. `No code signature found` means the `.app` was built without a device signing profile; rebuild with automatic signing instead of installing a `CODE_SIGNING_ALLOWED=NO` build.
5. `profile has not been explicitly trusted` means installation succeeded but iPad Settings still needs the Apple Development profile trusted.
6. Coordinate bugs should be checked at two boundaries: input-to-canvas mapping in Swift and texture-to-screen UV mapping in Metal.
7. Fast-stroke dash artifacts are not always spacing errors. A Swift/Metal struct stride mismatch can make later dabs read wrong coordinates. Use matching uniform layouts and prefer `MTLBuffer` for larger dab batches.

## 10. Next Step

Do not add full product UI or file formats next. The next high-ROI step is to replace the single full-canvas texture with a tile-native renderer prototype while keeping the same physical iPad deployment loop.
