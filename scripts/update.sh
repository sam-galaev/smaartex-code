#!/bin/bash
set -euo pipefail
cd /opt/smaartex-code
# Review source/version pins before invoking. No automatic pulls or Codex version changes.
scripts/backup.sh
node --test tests/broker.test.mjs tests/privacy-codex.test.mjs
npm run typecheck
npm --workspace apps/web run build
docker build -t smaartex-workspace:0.161.0-capabilities-v1 -f docker/workspace/Dockerfile .
node --test tests/codex-runtime.test.mjs
scripts/compose.sh build
IDS=$(docker ps -aq --filter label=smaartex.workspace)
if [ -n "$IDS" ]; then docker stop -t 30 $IDS >/dev/null; docker rm $IDS >/dev/null; fi
scripts/compose.sh up -d
scripts/healthcheck.sh
