---
name: ipad-device-deploy
description: Build, sign, install, launch, and troubleshoot the SutuPad native iPad app on a connected physical iPad. Use when working on apps/ipad-native, testing Apple Pencil/Metal drawing behavior on device, deploying SutuPad to iPad, fixing iPad signing/DDI/trust issues, or validating iPad drawing performance after code changes.
---

# iPad Device Deploy

## Core Workflow

Use the bundled deploy script first:

```bash
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
```

Optional explicit device/team:

```bash
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh --device 2028C20C-3089-5328-9408-EA6F7FF3457E --team 83H55B4J2A
```

The script does this sequence:

1. Generate `apps/ipad-native/SutuPad.xcodeproj` with `xcodegen` if missing.
2. Pick the first paired iPad if `--device` is omitted.
3. Run `xcodebuild -prepareDeviceSupport`.
4. Build with automatic signing and provisioning updates.
5. Install the signed `.app` with `xcrun devicectl`.
6. Launch `com.sutu.ipad.spike` unless `--no-launch` is passed.

## Manual Commands

Use these when diagnosing individual steps:

```bash
cd apps/ipad-native
xcrun devicectl list devices
xcrun devicectl device info lockState --device <device>
xcodebuild -prepareDeviceSupport -destination 'id=<udid>'
xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -destination 'id=<udid>' -allowProvisioningUpdates -allowProvisioningDeviceRegistration build
xcrun devicectl device install app --device <device> ~/Library/Developer/Xcode/DerivedData/SutuPad-ghlowscfwhuitxguktmxypxgtctw/Build/Products/Debug-iphoneos/SutuPad.app
xcrun devicectl device process launch --device <device> --terminate-existing com.sutu.ipad.spike
```

If XcodeGen regenerated the project and signing is missing, select the team once in Xcode:

1. Open `apps/ipad-native/SutuPad.xcodeproj`.
2. Select target `SutuPad`.
3. Open `Signing & Capabilities`.
4. Enable `Automatically manage signing`.
5. Select the available personal team.

## Known Local Device Facts

Current tested device:

```text
Name: iPad
CoreDevice id: 2028C20C-3089-5328-9408-EA6F7FF3457E
UDID: 00008027-001829360E11002E
Model: iPad Pro 11-inch, iPad8,3
iPadOS: 26.4.2
```

Current tested bundle id:

```text
com.sutu.ipad.spike
```

Current tested signing identity/profile:

```text
Apple Development: liuyang85cn@gmail.com (BQ8TW9M375)
iOS Team Provisioning Profile: com.sutu.ipad.spike
```

## Failure Playbook

`developer disk image could not be mounted` with `DeviceLocked`:

1. Ask the user to unlock iPad, keep it on the home screen, and accept Trust prompts.
2. Run `xcodebuild -prepareDeviceSupport -destination 'id=<udid>'`.
3. If still failing, run `xcrun devicectl manage ddis update --clean` and retry.

`No code signature found`:

1. The app was built with `CODE_SIGNING_ALLOWED=NO` or without a development profile.
2. Rebuild for device without disabling signing.
3. Use `-allowProvisioningUpdates -allowProvisioningDeviceRegistration`.

`requires a development team` or `No profiles found`:

1. Open the target in Xcode and select the personal team once.
2. Or pass `--team <team-id>` to the deploy script when the team id is known.

`profile has not been explicitly trusted`:

1. App installation succeeded.
2. Ask the user to open iPad Settings > General > VPN & Device Management.
3. Trust the Apple Development profile, then launch again.

`Unable to launch because the device was locked`:

1. Installation may still have succeeded.
2. Ask the user to unlock iPad and keep it awake.
3. Re-run only the launch command.

## SutuPad Drawing Debug Notes

Keep these first-spike fixes in mind:

1. If drawing appears vertically mirrored, check the Metal present pass UV mapping in `SutuBrush.metal`.
2. If fast strokes break into dashed segments, check both distance-based dab spacing and Swift/Metal uniform layout. The Swift `BrushSampleUniform` stride must match the Metal struct stride; use an `MTLBuffer` for larger dab batches.
3. Drawing quality must be judged on a physical iPad with Apple Pencil, not the simulator.
