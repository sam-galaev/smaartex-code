#!/bin/sh
set -eu
exec docker compose --project-directory /opt/smaartex-code/infra -f /opt/smaartex-code/infra/compose.yaml "$@"
