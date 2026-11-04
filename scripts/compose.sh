#!/bin/sh
set -eu
public_mode=0
if [ "${SMAARTEX_PUBLIC_HTTPS:-0}" = 1 ] || grep -qx 'PUBLIC_HTTPS=1' /opt/smaartex-code/infra/.env; then public_mode=1; fi
run_compose(){
  if [ -e /etc/smaartex/browser-gateway-enabled ]; then
    if [ "$public_mode" = 1 ]; then
      docker compose --profile browser-gateway --project-directory /opt/smaartex-code/infra -f /opt/smaartex-code/infra/compose.yaml -f /opt/smaartex-code/infra/compose.public.yaml "$@"
    else
      docker compose --profile browser-gateway --project-directory /opt/smaartex-code/infra -f /opt/smaartex-code/infra/compose.yaml "$@"
    fi
  elif [ "$public_mode" = 1 ]; then
    docker compose --project-directory /opt/smaartex-code/infra -f /opt/smaartex-code/infra/compose.yaml -f /opt/smaartex-code/infra/compose.public.yaml "$@"
  else
    docker compose --project-directory /opt/smaartex-code/infra -f /opt/smaartex-code/infra/compose.yaml "$@"
  fi
}

command_name=${1:-}
case "$command_name" in
  up|start|restart)
    # A newly started Squid waits for this /run marker. Remove it before any
    # Compose operation that could replace the proxy, then rebuild firewall
    # source/DNS sets from the resulting runtime and release the entrypoint.
    mkdir -p /run/smaartex-egress-gate
    rm -f /run/smaartex-egress-gate/ready
    run_compose "$@"
    if docker inspect smaartex-egress >/dev/null 2>&1; then
      node /opt/smaartex-code/scripts/reconnect-egress.mjs
    fi
    /opt/smaartex-code/scripts/firewall.sh
    if [ -e /etc/smaartex/browser-gateway-enabled ]; then /opt/smaartex-code/scripts/browser-gateway-firewall.sh; fi
    ;;
  *) run_compose "$@" ;;
esac
