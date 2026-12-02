#!/usr/bin/env bash
# Build olymp for Linux and install it on a VPS prepared by theadoc-infra.
# Run from anywhere on a machine with Docker or Podman.
set -euo pipefail

usage="Usage: bash deploy/deploy.sh SSH_TARGET HOST"
target=${1:?$usage}
host=${2:?$usage}
cd "$(dirname "$0")/.."

# Bookworm's glibc (2.36) is older than current Ubuntu's, so the binary runs there unchanged.
engine=$(command -v docker || command -v podman)
"$engine" run --rm \
    --user "$(id -u):$(id -g)" \
    --volume "$PWD:/src" --workdir /src \
    --env CARGO_HOME=/src/target/bookworm/cargo-home \
    --env CARGO_TARGET_DIR=/src/target/bookworm \
    docker.io/library/rust:1.91.1-bookworm \
    cargo build --locked --release --bin olymp

remote=$(ssh "$target" mktemp -d)
scp -q target/bookworm/release/olymp deploy/install.sh "$target:$remote/"
ssh "$target" "bash $remote/install.sh $remote/olymp $host && rm -rf $remote"
