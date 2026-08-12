#!/usr/bin/env bash
# Fetch HeavyPaint 3 front-end source (unminified) and optional tool textures
# for offline brush/tool analysis.
#
# Usage:
#   fetch_heavypaint_source.sh <outdir> [--textures name1.webp,name2.webp ...]
#
# Examples:
#   fetch_heavypaint_source.sh /tmp/hp3
#   fetch_heavypaint_source.sh /tmp/hp3 --textures oil_taper.webp radialGradientGrainy.webp
set -euo pipefail

BASE="https://www.heavypaint.com/hp3-3"
OUT="${1:?usage: fetch_heavypaint_source.sh <outdir> [--textures a.webp,b.webp]}"
shift || true

mkdir -p "$OUT"

echo "== fetching index =="
curl -fsSL "$BASE/" -o "$OUT/index.html"

echo "== fetching scripts referenced by index =="
# Extract relative script srcs (./scripts/x.js, ./libraries/x.js, ../build/bundle.js).
# Skip external URLs and private/env.js (403 by design).
grep -oE '<script[^>]*src="[^"]*"' "$OUT/index.html" \
  | sed -E 's/.*src="([^"]*)".*/\1/' \
  | grep -vE '^https?://' \
  | grep -v 'private/env.js' \
  | while read -r src; do
      url="$BASE/${src#./}"
      name="$(basename "$src")"
      code=$(curl -sSL -o "$OUT/$name" -w '%{http_code}' "$url" || true)
      # ../x paths resolve outside hp3-3; retry against site root if 404/HTML fallback
      if file "$OUT/$name" | grep -qi 'HTML'; then
        code=$(curl -sSL -o "$OUT/$name" -w '%{http_code}' "https://www.heavypaint.com/${src#../}" || true)
      fi
      if file "$OUT/$name" | grep -qi 'HTML'; then
        rm -f "$OUT/$name"
        echo "  skip (not fetchable): $src"
      else
        echo "  ok: $name"
      fi
    done

if [ "${1:-}" = "--textures" ]; then
  shift
  mkdir -p "$OUT/textures"
  for list in "$@"; do
    IFS=',' read -ra names <<< "$list"
    for tx in "${names[@]}"; do
      tx="$(echo "$tx" | xargs)" # trim
      [ -z "$tx" ] && continue
      curl -fsSL "$BASE/assets/toolTextures/$tx" -o "$OUT/textures/$tx" \
        && echo "  texture ok: $tx" \
        || echo "  texture MISSING: $tx"
    done
  done
fi

echo "== done: $OUT =="
ls -la "$OUT" | head -40
