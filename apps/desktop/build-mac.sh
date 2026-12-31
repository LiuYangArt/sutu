#!/bin/sh
set -eu
cd "$(dirname "$0")"
headers="${NODE_HEADERS:-$(node -p "require('path').resolve(process.execPath,'../../include/node')")}"
cargo build --target-dir native/target --manifest-path native/Cargo.toml --release --locked
xcrun clang -fobjc-arc -fblocks -bundle -undefined dynamic_lookup -I"$headers" -framework AppKit \
  native/monitor.m native/target/release/libsutu_desktop_input.a -o native/target/monitor.node
