#!/bin/sh
set -eu
test "$(uname -s)" = Darwin
mkdir -p artifacts/v2
out=$(mktemp -d "$PWD/artifacts/v2/osr-XXXXXX")
echo "$out"
probe=scripts/v2/swapchain/osr
headers=$(node -p "require('path').resolve(process.execPath,'../../include/node')")
xcrun clang -Wall -Werror -fobjc-arc -fblocks -bundle -undefined dynamic_lookup -I"$headers" \
  -framework AppKit -framework Metal -framework QuartzCore -framework IOSurface \
  "$probe/bridge.m" -o "$out/bridge.node"
apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
  "$probe/main.cjs" "$out" --user-data-dir="$out/profile" >"$out/stdout.log" 2>"$out/stderr.log"
status=0
node "$probe/review.mjs" "$out/report.json" >"$out/summary.json" || status=$?
cat "$out/summary.json"
exit "$status"
