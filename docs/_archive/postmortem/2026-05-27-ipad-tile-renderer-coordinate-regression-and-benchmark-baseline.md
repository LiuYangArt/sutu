# iPad Tile Renderer Coordinate Regression And Benchmark Baseline

**Date**: 2026-05-27  
**Status**: Closed  
**Area**: `apps/ipad-native` tile-native renderer, coordinate mapping, benchmark HUD

## Symptoms

1. The first tile-native renderer build deployed successfully, but strokes broke apart at tile boundaries.
2. Brush marks were visibly offset from the Pencil tip.
3. The issue was most obvious when a single stroke crossed multiple tiles.

## Root Cause

The tile renderer mixed two different Y-axis assumptions:

1. The brush pass already wrote into each tile texture using tile-local render-target coordinates.
2. The tile composite pass then sampled those tile textures with an extra Y flip.

That made every individual tile internally mirrored in Y during composition. The result was a stroke that looked correct inside one tile but disconnected or shifted when it crossed into the next tile.

## Fix

1. Kept the brush pass in tile-local coordinates.
2. Removed the extra Y flip from `tileCompositeVertex` in `SutuBrush.metal`.
3. Rebuilt and redeployed to the physical iPad.

## Benchmark And Verification Baseline

The tile slice now exposes a stable first-pass benchmark and HUD:

1. `Dirty tiles`
2. `Last tiles`
3. `Tile draws`
4. `Bench`
5. `Bench frame`
6. `Bench tiles`
7. `Bench samples`

Verified baseline from the physical iPad after the fix:

1. `Frame`: `0.07 ms`
2. `Avg`: `1.00 ms`
3. `Bench`: `5.57 ms`
4. `Bench frame`: `1.34 ms`
5. `Bench tiles`: `20/20`
6. `Bench samples`: `720`
7. `Dirty tiles`: `33`
8. `Tile draws`: `915`

These numbers are not yet a release target. They are the first regression baseline for future brush and layer work.

## Guardrails

1. When a stroke breaks exactly at tile seams, inspect tile composite UVs before touching interpolation.
2. When the line is offset from the Pencil tip only after introducing tiling, inspect render-target versus sampled-texture Y orientation before changing input mapping.
3. Keep tile coverage math testable outside Metal. Tile selection bugs should be caught with deterministic tests, not only by device drawing.

## Follow-up Entry Points

1. `apps/ipad-native/SutuPad/Rendering/TileGrid.swift`
2. `apps/ipad-native/SutuPad/Rendering/MetalTileStore.swift`
3. `apps/ipad-native/SutuPad/Rendering/Shaders/SutuBrush.metal`
4. `apps/ipad-native/SutuPadTests/TileGridTests.swift`
5. `docs/plans/2026-05-27-ipad-basic-drawing-app-plan.md`
