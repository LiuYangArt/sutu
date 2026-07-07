# iPad Motion Filtering Stroke Plan

**Date**: 2026-05-28
**Status**: Superseded. The "Revised Direction" (fit-curve tail refit) was implemented as `TailFrozenBezierStrokeSmoother` and produced severe tail jitter on device. The replacement plan is `docs/plans/2026-07-06-ipad-leash-spline-stroke-stabilization-plan.md`. Keep this document only for Procreate semantics research (`## Procreate Baseline`) and rendering constraints; do NOT implement from the "Revised Direction" section.
**Scope**: iPad native Apple Pencil stroke smoothing for hardware-like diagonal stair jitter.

## Goal

Fix short-range wobble and diagonal stair-step jitter without visible Pencil lag.

The target behavior is closer to Procreate `Motion Filtering`: the stroke is treated as a spline path, the Pencil tip stays current, and only the recent tail of that spline is dynamically reshaped.

## Revert Note

The first implementation used a recent-tail filtering session and a separate tail tile surface. It was removed from code and only this document remains. Do not restart from that implementation; keep only the rendering constraint that a small active tail should be redrawable independently from the committed prefix.

## Non-goals

1. Do not redraw the entire stroke every frame.
2. Do not use the previous Bezier smoothing pass as a second smoothing layer.
3. Do not commit predicted samples into layer history.
4. Do not introduce a CPU readback path during drawing.

## Rendering Model

Split the active stroke into two GPU surfaces:

```text
layer tiles
+ committed stroke tiles  // append-only prefix, no per-frame redraw
+ active tail tiles       // small dynamic tail, cleared and redrawn each update
= preview
```

At stroke end, both committed and tail tiles are composited into the active layer and stored as one undo entry.

## Input Model

The stroke session keeps raw coalesced Pencil samples in canvas coordinates.

For each update:

1. Append new real samples.
2. Compute a dynamic tail window near the Pencil tip.
3. Move samples older than the tail window into the committed prefix.
4. Recompute only the tail geometry.
5. Draw committed samples once, redraw active tail samples each update.

Predicted samples remain preview-only and must not be committed.

## Motion Filtering

Motion Filtering must operate on the active stroke as a spline, not as independent point filtering.

1. Build a smoothed control polyline for the recent tail.
2. Resample that tail as a Catmull-Rom / Bezier-like spline into dab positions.
3. Keep the final spline endpoint pinned to the current Pencil point.
4. Keep the final tangent derived from the latest raw motion, so the last segment bends into the tip instead of becoming a straight follower line.
5. Commit only old samples/dabs that have moved outside the active tail window.

## Procreate Baseline

This plan must mirror Procreate's global `Pressure & Smoothing` controls first, so parameter debugging starts from the same UI model and defaults.

Official Procreate semantics from the handbook:

1. `Stabilization` uses a moving average and is speed-dependent.
2. `Motion Filtering` is Procreate's more advanced stabilization mode. Procreate describes it as deleting wobble extremities instead of averaging and squashing the stroke.
3. `Motion Filtering Expression` only works when Motion Filtering is on, and puts some expressive variation back into a stroke that Motion Filtering may have made too straight.
4. `Tip Follow` works with Motion Filtering. When enabled, the stroke starts from the first Apple Pencil contact point and follows the Pencil route. When disabled, Procreate says the start point is identified from the average of multiple starting points.

Parameters to match Procreate UI and defaults:

1. `stabilizationAmount`: default `0.0`, UI range `0...1`, shown as `0...100%`.
2. `motionFilteringAmount`: default `0.01`, UI range `0...1`, shown as `0...100%`.
3. `motionFilteringExpression`: default `0.003`, UI range `0...1`, shown as `0...100%`.
4. `tipFollowEnabled`: default `true`.

Important implementation note:

1. `stabilizationAmount` is a separate control and must not be silently folded into `motionFilteringAmount`.
2. `motionFilteringExpression` is not an independent smoothing pass; it is a controlled reintroduction of local variation after Motion Filtering.
3. `tipFollowEnabled` is not a cosmetic toggle. It changes how the stroke start is seeded.

Algorithm mapping for Sutu:

1. `stabilizationAmount`:
   - Implement as a classic speed-aware moving-average / low-pass path smoother.
   - Keep it as a separate path mode from Motion Filtering.
2. `motionFilteringAmount`:
   - Implement on a recent raw tail window, not as per-point midpoint filtering.
   - Fit the tail as a spline path and suppress local outlier wobble by reshaping control points, then resample dabs from the spline.
3. `motionFilteringExpression`:
   - After the filtered spline/control polyline is produced, blend a bounded amount of local raw curvature back into the tail.
   - The stronger `motionFilteringAmount` is, the smaller this reinjection budget should become.
4. `tipFollowEnabled`:
   - `true`: seed stroke start from the first real contact point and keep the active tail endpoint pinned to the latest real Pencil point.
   - `false`: estimate the start anchor from a short initial sample cluster instead of trusting the first touch sample directly.

Inference boundary:

1. Procreate documents the behavior and interaction of these controls, but does not publish the exact filtering formula.
2. The spline-tail + bounded curvature reinjection model above is an implementation hypothesis chosen because it matches the documented semantics and the observed visual behavior better than the current midpoint filter.

## Open-source References

1. Procreate handbook: use as behavior spec only. It documents that Stabilization is moving-average based and speed-dependent, while Motion Filtering removes wobble extremities rather than averaging the whole stroke. Source: https://help.procreate.com/procreate/handbook/brushes/brush-studio-settings
2. `perfect-freehand`: useful for endpoint behavior. Its `last` option pins the completed stroke end to the last input point, and `streamline` adjusts points incrementally. It generates outline geometry, not a centerline Bezier stroke, so reuse ideas, not renderer structure. Source: https://github.com/steveruizok/perfect-freehand
3. `signature_pad`: useful for low-latency cubic Bezier segment generation from the latest 3-4 points, with velocity-based width smoothing. It is append-only and does not dynamically refit the tail, so it is not enough alone. Source: https://github.com/szimek/signature_pad
4. Krita freehand smoothing: useful as a negative/partial reference. Weighted smoothing uses distance-domain Gaussian history plus Bezier painting; Stabilizer uses a sample queue and optional finish-line behavior. This can smooth lines, but the lag/finish behavior is not the Procreate-like “tip fully follows” target. Source: https://raw.githubusercontent.com/KDE/krita/master/libs/ui/tool/kis_tool_freehand_helper.cpp
5. `lazy-brush`: useful as a clear “leashed brush” model, but not acceptable as the main Sutu mode because it intentionally lets the brush lag behind the pointer. Source: https://github.com/dulnan/lazy-brush
6. `fit-curve`: closest match for the desired centerline Bezier fitting behavior, but must not be applied to the whole in-progress stroke every frame. Whole-stroke refit makes earlier curve segments keep wobbling. Use it only inside a bounded mutable tail radius; freeze older Bezier segments. Source: https://github.com/soswow/fit-curve

## Revised Direction

The next implementation should model the active stroke as a centerline spline first, then rasterize dabs from that spline. Do not filter independent output points.

Core decision: use `fit-curve` style cubic Bezier fitting only for the mutable tail window, not the full stroke.

1. Store raw Pencil samples as immutable input.
2. Keep a committed prefix of already-finalized Bezier segments.
3. Keep a bounded active tail window controlled by Motion Filtering radius, for example 48-160 px or 8-32 real samples.
4. Refit only this tail window with `fit-curve` every input update.
5. Hard-pin the final Bezier endpoint to the latest real Pencil sample.
6. Derive the final tangent from recent raw velocity so the last segment bends into the Pencil point instead of becoming a straight follower line.
7. Freeze segments once they exit the mutable radius. Frozen control points must never be changed by later refits.
8. `motionFilteringExpression` should blend limited raw curvature back into interior tail control points, never move the final endpoint off the Pencil.

Tail freeze rule:

1. Define `mutableRadiusPx` from the Motion Filtering amount.
2. Find the earliest raw sample whose path distance to the latest Pencil point is within `mutableRadiusPx`.
3. The Bezier segment ending before that anchor is committed/frozen.
4. The active fit starts from the frozen anchor and ends at the latest Pencil point.
5. The anchor position and incoming tangent should be copied from the frozen segment to avoid a visible seam.

Minimum acceptance tests for the next spike:

1. Endpoint invariant: final rendered centerline endpoint equals latest real Pencil sample within 0.5 px for every update.
2. Tail-only mutation: previously committed segments do not change after advancing past the tail window.
3. Jitter reduction: synthetic diagonal jitter reduces cross-axis RMS while preserving endpoint and monotonic forward progress.
4. No predicted commit: predicted samples may affect preview only, never history.
5. No full-stroke wobble: a segment frozen N samples earlier has byte-identical control points after later updates.
6. Device check: physical iPad Apple Pencil deployment is required before judging feel.

Tail length is internal for now:

```text
mutableRadiusPx = 32 + motionFilteringAmount * 180
tailMaxSamples = 32
```

## Performance Contract

1. Per-frame CPU filtering is bounded by `tailMaxSamples`.
2. Per-frame GPU redraw is bounded by active tail dab count and affected tail tiles.
3. Committed prefix dabs are never redrawn unless the whole stroke is ended/undone.
4. Future texture brushes follow the same rule: only tail dabs resample texture each frame.

## Validation

Minimum checks after implementation:

1. Unit test: default Motion Filtering is enabled.
2. Unit test: the filter reduces cross-axis jitter while keeping the final point fixed.
3. iPad simulator test suite passes.
4. Because `apps/ipad-native/**` changes, deploy to physical iPad with `.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh`.
