#!/bin/bash
set -euo pipefail
IDS=$(docker ps -q --filter label=smaartex.workspace)
if [ -n "$IDS" ]; then docker stop -t 30 $IDS >/dev/null; fi
/opt/smaartex-code/scripts/compose.sh stop
