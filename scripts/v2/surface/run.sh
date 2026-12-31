#!/bin/sh
# Local-only test processes. Must run from repository root on macOS.
set -eu
test "$(uname -s)" = Darwin
mkdir -p artifacts/v2
out=$(mktemp -d "$PWD/artifacts/v2/surface-XXXXXX")
echo "$out"
probe=scripts/v2/surface
case "$1" in
  webkit)
    xcrun swiftc "$probe/webkit.swift" -o "$out/webkit"
    "$out/webkit" >"$out/browser.json" 2>"$out/stderr.log" &
    child=$!
    target=$child
    ;;
  chromium)
    apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
      "$probe/chromium.cjs" "$out" --user-data-dir="$out/profile" >"$out/stdout.log" 2>"$out/stderr.log" &
    child=$!
    target=''
    ;;
  *) echo 'Use webkit or chromium' >&2; exit 2 ;;
esac
trap 'kill "$child" 2>/dev/null || true' EXIT INT TERM
if [ -z "$target" ]; then
  for i in $(seq 1 100); do
    if [ -s "$out/gpu.pid" ]; then target=$(cat "$out/gpu.pid"); break; fi
    kill -0 "$child"
    sleep 0.1
  done
fi
test -n "$target"
status=0
node scripts/v2/trace-host.mjs --record "$target" 10 >"$out/trace.log" 2>&1 || status=$?
wait "$child" || status=$?
trap - EXIT INT TERM
test "$status" = 0 || exit "$status"
python3 scripts/v2/metal-tables.py "$(head -1 "$out/trace.log")" >"$out/tables.log" 2>&1
