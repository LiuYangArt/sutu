# iPad Native Spike Device Debug

**Date**: 2026-05-25
**Status**: Closed
**Area**: `apps/ipad-native` device deployment and Pencil/Metal drawing

## Symptoms

1. The first device install failed because the developer disk image could not be mounted while the iPad was locked.
2. A later install failed because the app bundle had no code signature.
3. After a signed install, the iPad refused to launch the app until the Apple Development profile was trusted in Settings.
4. The first rendered strokes were vertically mirrored in landscape mode.
5. Fast Pencil strokes appeared dashed or segmented even though slow strokes looked continuous.

## Root Causes

1. The iPad must be unlocked and trusted before CoreDevice can mount developer services.
2. A simulator-style or `CODE_SIGNING_ALLOWED=NO` device build cannot be installed on a physical iPad.
3. Personal-team development profiles require a one-time trust action on the iPad.
4. The Metal present pass sampled the canvas texture with a vertically flipped UV.
5. Dash artifacts had two contributors:
   - dab spacing was too sparse for fast strokes;
   - Swift and Metal disagreed on the per-dab uniform stride, causing later dab instances to read malformed coordinates.

## Fixes

1. Prepared device support with `xcodebuild -prepareDeviceSupport` and refreshed DDIs with `xcrun devicectl manage ddis update --clean`.
2. Logged into Xcode, selected the personal development team, and built with automatic signing.
3. Trusted the Apple Development profile on iPad under Settings > General > VPN & Device Management.
4. Flipped present-pass UV mapping in `SutuBrush.metal`.
5. Reduced distance-based spacing and moved dab uniform transfer to an explicit `MTLBuffer` with matching Swift/Metal layout.

## Verification

1. `xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -destination 'id=00008027-001829360E11002E' -allowProvisioningUpdates -allowProvisioningDeviceRegistration build` succeeded.
2. `xcrun devicectl device install app --device 2028C20C-3089-5328-9408-EA6F7FF3457E .../SutuPad.app` succeeded.
3. `xcrun devicectl device process launch --device 2028C20C-3089-5328-9408-EA6F7FF3457E --terminate-existing com.sutu.ipad.spike` succeeded after profile trust.
4. User verified on the physical iPad that axis mapping was correct and fast strokes no longer dashed.

## Future Debug Entry Points

1. Use `.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh` for build/install/launch.
2. If device deployment fails, check lock state first with `xcrun devicectl device info lockState --device <device>`.
3. If fast strokes regress, inspect both distance-based interpolation and Swift/Metal uniform struct alignment before changing brush behavior.
