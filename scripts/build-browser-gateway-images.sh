#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

docker build -t smaartex-workspace:0.161.0-browser-packages-v1 -t smaartex-workspace:0.161.0-browser-gateway-v1 -f docker/workspace/Dockerfile .
docker image inspect smaartex-workspace:0.161.0-browser-gateway-v1 --format '{{ index .Config.Labels "smaartex.capabilities" }}' | grep -q 'browser-gateway-worker-v1'
docker build -t smaartex-browser-gateway:1.0.0 -t smaartex-browser-controller:1.0.0 -f docker/service.Dockerfile .
docker image inspect smaartex-browser-gateway:1.0.0 --format '{{.Id}}' >/dev/null
