#!/bin/sh
set -eu
cd "$(dirname "$0")"
export GOENV=off GOFLAGS= GOEXPERIMENT= GOWORK=off GOWASM= GOTOOLCHAIN=local
if [ "$(go env GOVERSION)" != go1.27.5 ]; then
  echo "Use Go 1.27.5 to reproduce the review encryption module." >&2
  exit 1
fi
dest=../src/review/vendor/hpke
CGO_ENABLED=0 GOOS=js GOARCH=wasm go build -buildvcs=false -trimpath -ldflags='-s -w -buildid=' -o "$dest/review.wasm" .
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$dest/wasm_exec.js"
cp "$(go env GOROOT)/LICENSE" "$dest/LICENSE"
