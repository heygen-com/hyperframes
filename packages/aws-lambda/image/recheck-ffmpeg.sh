#!/usr/bin/env bash
# The TLS certificates expire after two days. Never reuse the certs or check layers.
set -euo pipefail
stage=$(mktemp -d)
trap 'rm -r "${stage:?}"' EXIT
mkdir "$stage/opt"
tar -xzf out/hf-media-linux-aarch64.tar.gz -C "$stage/opt"
docker buildx build --progress=plain --platform linux/arm64 --no-cache \
  --build-context "build=$stage" --target check --output type=cacheonly packages/aws-lambda/image
