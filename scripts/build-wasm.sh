#!/bin/sh
# Rebuilds packages/vault-core/src/grind.wasm from wasm-src (Rust, target wasm32-unknown-unknown, SIMD128).
set -e
cd "$(dirname "$0")/../packages/vault-core/wasm-src"
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/qord_grind.wasm ../src/grind.wasm
shasum -a 256 ../src/grind.wasm
