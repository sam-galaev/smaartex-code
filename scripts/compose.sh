#!/bin/sh
set -eu
if [ "${SMAARTEX_PUBLIC_HTTPS:-0}" = 1 ] || grep -qx 'PUBLIC_HTTPS=1' /opt/smaartex-code/infra/.env; then
  exec docker compose --project-directory /opt/smaartex-code/infra -f /opt/smaartex-code/infra/compose.yaml -f /opt/smaartex-code/infra/compose.public.yaml "$@"
fi
exec docker compose --project-directory /opt/smaartex-code/infra -f /opt/smaartex-code/infra/compose.yaml "$@"
