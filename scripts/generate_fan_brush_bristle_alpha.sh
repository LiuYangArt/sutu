#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <grayscale-mask-source.png> <rgba-output.png>" >&2
  exit 2
fi

source_path=$1
output_path=$2
size=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=s=x:p=0 "$source_path")

ffmpeg -v error -y \
  -i "$source_path" \
  -f lavfi -i "color=c=white:s=${size}" \
  -filter_complex '[0:v]format=gray[mask];[1:v]format=rgba[white];[white][mask]alphamerge' \
  -frames:v 1 "$output_path"
