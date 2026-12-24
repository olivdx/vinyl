FROM rust:1.100.1-bookworm
RUN rustup target add wasm32-unknown-unknown
ENV CARGO_TARGET_DIR=/target CARGO_BUILD_TARGET=wasm32-unknown-unknown RUSTFLAGS="-C target-feature=+simd128"
WORKDIR /wasm
