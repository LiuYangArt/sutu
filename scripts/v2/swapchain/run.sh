#!/bin/sh
# Run from repository root. Exit 4 means missing actual display evidence.
set -eu
test "$(uname -s)" = Darwin
mkdir -p artifacts/v2/tauri
out=$(mktemp -d artifacts/v2/tauri/native-final-XXXXXX)
echo "$out"
xcrun clang -fobjc-arc -Wall -Werror -framework AppKit -framework IOSurface -framework Metal -framework QuartzCore scripts/v2/swapchain/metal.m -o "$out/probe"
status=0
"$out/probe" > "$out/frames.jsonl" || status=$?
case $status in 0|4) ;; *) exit "$status";; esac
node scripts/v2/swapchain/review.mjs "$out/frames.jsonl" > "$out/summary.json" || status=$?
cat "$out/summary.json"
exit "$status"
