#!/usr/bin/env bash
# Download the speech-to-text model for voice memos in the Sunny app (~670 MB): NVIDIA Parakeet
# TDT 0.6B v3 (CC-BY-4.0), int8 ONNX. Safe to re-run; also needs ffmpeg. See transcriber.mjs.
set -euo pipefail

DIR="${SUNNY_HOME:-${HOME}/.sunny}/models/parakeet-tdt-0.6b-v3-int8"
BASE=https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/main
SUMS="75746d7d8c3c386eb12e4a853f97bc821c577f2635aba078777ed3466c5dfd2f  encoder.int8.onnx
0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5  decoder.int8.onnx
cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98  joiner.int8.onnx
d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d  tokens.txt"

command -v ffmpeg >/dev/null || { echo "ffmpeg is missing" >&2; exit 1; }
mkdir -p "${DIR}"
cd "${DIR}"
if ! sha256sum --check --status <<<"${SUMS}" 2>/dev/null; then
  for f in encoder.int8.onnx decoder.int8.onnx joiner.int8.onnx tokens.txt; do
    curl -fL --progress-bar -o "${f}" "${BASE}/${f}"
  done
  sha256sum --check <<<"${SUMS}"
fi
echo "ready: ${DIR}"
