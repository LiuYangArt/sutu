#!/usr/bin/env bash
# Fetch the public Rebelle Experimental page, simulation source, and textures
# for reproducible offline analysis.
#
# Usage:
#   fetch_rebelle_experimental.sh <outdir>
set -euo pipefail

BASE="https://www.escapemotions.com"
OUT="${1:?usage: fetch_rebelle_experimental.sh <outdir>}"
ASSET_BASE="$BASE/assets/experiments/rebelle"

mkdir -p "$OUT"

fetch() {
  local url="$1"
  local dest="$2"
  curl -fsSL --compressed "$url" -o "$dest"
  if file "$dest" | grep -qi 'HTML' && [[ "$dest" != *.html ]]; then
    echo "unexpected HTML response: $url" >&2
    rm -f "$dest"
    return 1
  fi
}

echo "== fetching page and prototype source =="
fetch "$BASE/products/rebelle/try" "$OUT/try.html"
fetch "$ASSET_BASE/processing.mini_v1.js" "$OUT/processing.mini_v1.js"

echo "== fetching simulation textures =="
for name in paper_1.jpg paper_2.jpg paper_3.jpg brush_texture.png; do
  fetch "$ASSET_BASE/$name" "$OUT/$name"
  echo "  ok: $name ($(file -b "$OUT/$name"))"
done

if command -v pnpm >/dev/null 2>&1; then
  if pnpm exec prettier "$OUT/processing.mini_v1.js" --parser babel \
    > "$OUT/processing.mini_v1.pretty.js" 2>/dev/null; then
    echo "  formatted: processing.mini_v1.pretty.js"
  else
    rm -f "$OUT/processing.mini_v1.pretty.js"
    echo "  warning: Prettier formatting failed; raw source is still available" >&2
  fi
else
  echo "  warning: pnpm unavailable; skipping formatted source" >&2
fi

(
  cd "$OUT"
  shasum -a 256 try.html processing.mini_v1.js \
    paper_1.jpg paper_2.jpg paper_3.jpg brush_texture.png > SHA256SUMS
)

echo "== evidence summary =="
wc -c "$OUT/try.html" "$OUT/processing.mini_v1.js"
rg -n -m 1 'Rebelle Experimental|first prototype' "$OUT/try.html" || true
rg -n -m 1 'frameRate\(40\)|bD\.frameRate\(40\)' \
  "$OUT/processing.mini_v1.pretty.js" "$OUT/processing.mini_v1.js" 2>/dev/null || true

echo "== done: $OUT =="
ls -la "$OUT"
