#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: deploy_sutupad.sh [--device <device-id-or-name>] [--team <team-id>] [--no-launch]

Build, install, and optionally launch the SutuPad iPad app on a connected device.

Options:
  --device <id>   Device UUID, UDID, ECID, DNS name, or user-visible name. Defaults to first available iPad.
  --team <id>     Apple development team id. Optional when the Xcode project already stores a team.
  --no-launch     Install only.
USAGE
}

device=""
team="${SUTUPAD_DEVELOPMENT_TEAM:-}"
launch=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --device)
      device="${2:?--device requires a value}"
      shift 2
      ;;
    --team)
      team="${2:?--team requires a value}"
      shift 2
      ;;
    --no-launch)
      launch=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../../../.." && pwd)"
app_dir="$repo_root/apps/ipad-native"
project="$app_dir/SutuPad.xcodeproj"
scheme="SutuPad"
bundle_id="com.sutu.ipad.spike"

if [[ ! -d "$project" ]]; then
  if command -v xcodegen >/dev/null 2>&1; then
    (cd "$app_dir" && xcodegen generate)
  else
    echo "Missing $project and xcodegen is not installed." >&2
    exit 1
  fi
fi

if [[ -z "$device" ]]; then
  json_file="$(mktemp)"
  xcrun devicectl list devices --json-output "$json_file" >/dev/null
  device="$(python3 - "$json_file" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
for item in data.get("result", {}).get("devices", []):
    props = item.get("deviceProperties", {})
    hw = item.get("hardwareProperties", {})
    state = item.get("connectionProperties", {}).get("pairingState")
    if hw.get("deviceType") == "iPad" and state == "paired":
        print(hw.get("udid") or item.get("identifier") or props.get("name"))
        break
PY
)"
  rm -f "$json_file"
fi

if [[ -z "$device" ]]; then
  echo "No paired iPad found. Keep the iPad unlocked, connected, trusted, and in Developer Mode." >&2
  xcrun devicectl list devices || true
  exit 1
fi

echo "Using iPad device: $device"
echo "Preparing device support..."
xcodebuild -prepareDeviceSupport -destination "id=$device" >/dev/null || true

build_args=(
  -project "$project"
  -scheme "$scheme"
  -destination "id=$device"
  -destination-timeout 30
  -allowProvisioningUpdates
  -allowProvisioningDeviceRegistration
  build
)

if [[ -n "$team" ]]; then
  build_args+=(DEVELOPMENT_TEAM="$team" CODE_SIGN_STYLE=Automatic)
fi

echo "Building signed device app..."
xcodebuild "${build_args[@]}"

app_path="$HOME/Library/Developer/Xcode/DerivedData/SutuPad-ghlowscfwhuitxguktmxypxgtctw/Build/Products/Debug-iphoneos/SutuPad.app"
if [[ ! -d "$app_path" ]]; then
  app_path="$(find "$HOME/Library/Developer/Xcode/DerivedData" -path '*/Build/Products/Debug-iphoneos/SutuPad.app' -type d | head -1)"
fi

if [[ -z "$app_path" || ! -d "$app_path" ]]; then
  echo "Could not find built SutuPad.app in DerivedData." >&2
  exit 1
fi

echo "Installing $app_path..."
xcrun devicectl device install app --device "$device" "$app_path"

if [[ "$launch" == "1" ]]; then
  echo "Launching $bundle_id..."
  xcrun devicectl device process launch --device "$device" --terminate-existing "$bundle_id"
fi

echo "SutuPad deployed to iPad."
