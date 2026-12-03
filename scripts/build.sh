#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --release --lib --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/flow_lab.wasm dist/flow_lab.wasm
cp src/lib.rs dist/source/lib.rs
cp src/main.rs dist/source/main.rs
cp src/science.rs dist/source/science.rs
cp docs/model-guide.md dist/source/model-guide.md
echo 'Built Rust WebAssembly. Run cargo run, then open http://127.0.0.1:8787'
