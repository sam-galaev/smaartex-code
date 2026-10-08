#!/bin/bash
set -euo pipefail
cd /opt/smaartex-code
node tests/refresh-live.mjs --wait "$@"
