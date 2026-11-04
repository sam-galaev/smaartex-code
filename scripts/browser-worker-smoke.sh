#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${BROWSER_WORKER_IMAGE:-smaartex-workspace:0.161.0-browser-gateway-v1}
tmp=$(mktemp -d /tmp/smaartex-browser-worker-smoke.XXXXXX)
cleanup(){ rm -rf "$tmp"; }
trap cleanup EXIT
output="$tmp/output"
input="$tmp/input"
mkdir "$output" "$input"
chmod 0777 "$output" "$input"
request_file="$input/request.json"
printf '%s\n' '{"url":"https://example.com/","hostname":"example.com","waitMs":0,"scrollSteps":0,"clickLinks":[]}' > "$request_file"
chmod 0444 "$request_file"
docker image inspect "$IMAGE" --format '{{ index .Config.Labels "smaartex.capabilities" }}' | grep -q 'browser-gateway-worker-v1'
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --security-opt "seccomp=$ROOT/services/workspace-manager/src/browser-seccomp.json" \
  --shm-size 512m --tmpfs /tmp:rw,nosuid,nodev,size=256m --user 1000:1000 \
  --memory 1g --memory-swap 1g --cpus 1 --pids-limit 128 \
  --mount "type=bind,src=$output,dst=/job" \
  --env PLAYWRIGHT_MODULE=/opt/smaartex-browser/node_modules/playwright/index.mjs \
  --env PLAYWRIGHT_BROWSERS_PATH=/opt/smaartex-browser/browsers \
  "$IMAGE" /usr/local/bin/smaartex-browser-worker --smoke
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --security-opt "seccomp=$ROOT/services/workspace-manager/src/browser-seccomp.json" \
  --shm-size 512m --tmpfs /tmp:rw,nosuid,nodev,size=256m --user 1000:1000 \
  --memory 1g --memory-swap 1g --cpus 1 --pids-limit 128 \
  --mount "type=bind,src=$output,dst=/job" \
  --mount "type=bind,src=$request_file,dst=/run/smaartex-browser-request.json,readonly" \
  --env PLAYWRIGHT_MODULE=/opt/smaartex-browser/node_modules/playwright/index.mjs \
  --env PLAYWRIGHT_BROWSERS_PATH=/opt/smaartex-browser/browsers \
  --env BROWSER_JOB_REQUEST_FILE=/run/smaartex-browser-request.json \
  "$IMAGE" /usr/local/bin/smaartex-browser-worker --smoke-request-file
node -e 'const fs=require("node:fs");const capture=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(capture.responses.length!==1||capture.responses[0].path!=="/api/data"||capture.responses[0].classification!=="unclassified_json"||capture.responses[0].json?.ok!==true)process.exit(1);const text=JSON.stringify(capture);if(/must-not-be-captured|must-not-run/.test(text))process.exit(2);' "$output/capture.json"
echo 'PASS: Chromium sandbox capture passed; gateway worker read a bounded root-owned request through the read-only mount, denied writes, and blocked POST/WebSocket attempts.'
