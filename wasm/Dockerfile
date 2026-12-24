# the tag is for people: the digest (of the list for all platforms) decides
FROM rust:1.100.1-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d
RUN rustup target add wasm32-unknown-unknown
ENV CARGO_TARGET_DIR=/target CARGO_BUILD_TARGET=wasm32-unknown-unknown RUSTFLAGS="-C target-feature=+simd128"
WORKDIR /wasm
