#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
if [[ "${BROWSER_GATEWAY_SKIP_LOCK:-0}" != 1 ]]; then
  exec 9>/run/lock/smaartex-browser-gateway-deploy.lock
  flock -n 9 || { echo 'Another browser gateway operation is already running.' >&2; exit 75; }
fi
snapshot_workspaces(){
  for role in shell agent; do
    while IFS= read -r id; do [[ -n "$id" ]] && docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$id"; done < <(docker ps -aq --filter label=smaartex.managed=true --filter "label=smaartex.role=$role")
  done | sort
}
before=$(snapshot_workspaces)
manager_state=/srv/smaartex-code/manager
maintenance_file="$manager_state/browser-controller-maintenance"
maintenance_created=0
cleanup(){ if (( maintenance_created == 1 )); then rm -f "$maintenance_file"; fi; }
trap cleanup EXIT

if docker inspect smaartex-browser-controller >/dev/null 2>&1; then
  controller_identity=$(docker inspect --format '{{.Name}}|{{.Config.Image}}|{{index .Config.Labels "smaartex.browser"}}' smaartex-browser-controller)
  [[ "$controller_identity" == '/smaartex-browser-controller|smaartex-browser-gateway:1.0.0|controller' || "$controller_identity" == '/smaartex-browser-controller|smaartex-browser-controller:1.0.0|controller' ]] || { echo 'Refusing rollback: browser controller identity does not match this gateway.' >&2; exit 1; }
fi
uuid_re='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
inspect_relays(){
  local id ids relay_json relay_identity name image kind workspace role
  relay_ids=()
  relay_configs=()
  ids=$(docker ps -aq --filter label=smaartex.browser=relay)
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    relay_json=$(docker inspect "$id")
    relay_identity=$(jq -r '.[0] | [.Name,.Config.Image,.Config.Labels["smaartex.browser"],.Config.Labels["smaartex.workspace"],.Config.Labels["smaartex.role"]] | @tsv' <<<"$relay_json")
    IFS=$'\t' read -r name image kind workspace role <<<"$relay_identity"
    [[ "$workspace" =~ $uuid_re && ( "$role" == shell || "$role" == agent ) && "$name" == "/smaartex-browser-relay-${workspace}-${role}" && "$image" == smaartex-browser-gateway:1.0.0 && "$kind" == relay ]] || { echo 'Refusing rollback: a labeled relay has unexpected identity.' >&2; exit 1; }
    jq -e --arg source "$manager_state/browser-relays/$workspace/$role.json" '.[0].Mounts|length==1 and .[0].Type=="bind" and .[0].Source==$source and .[0].Destination=="/run/browser-relay/config.json" and .[0].RW==false' <<<"$relay_json" >/dev/null || { echo 'Refusing rollback: relay mount ownership could not be verified.' >&2; exit 1; }
    relay_ids+=("$id")
    relay_configs+=("$manager_state/browser-relays/$workspace/$role.json")
  done <<<"$ids"
}
inspect_relays
node scripts/browser-gateway-cleanup.mjs --check
if docker network inspect smaartex-browser-jobs >/dev/null 2>&1; then
  network_json=$(docker network inspect smaartex-browser-jobs)
  jq -e '.[0].Name=="smaartex-browser-jobs" and .[0].Labels["smaartex.browser"]=="jobs" and .[0].Driver=="bridge" and .[0].Internal==true and .[0].EnableIPv6!=true and .[0].IPAM.Config[0].Subnet=="172.22.0.0/24" and .[0].Options["com.docker.network.bridge.name"]=="br-sma-browser"' <<<"$network_json" >/dev/null || { echo 'Refusing rollback: browser job network identity does not match.' >&2; exit 1; }
  if docker inspect smaartex-egress >/dev/null 2>&1; then
    docker inspect smaartex-egress | jq -e '.[0].Name=="/smaartex-egress" and .[0].Config.Labels["com.docker.compose.service"]=="egress" and ((.[0].NetworkSettings.Networks["smaartex-browser-jobs"].IPAddress // "") | .=="" or .=="172.22.0.2")' >/dev/null || { echo 'Refusing rollback: Squid endpoint on browser network does not match.' >&2; exit 1; }
  fi
fi

if docker inspect smaartex-browser-controller >/dev/null 2>&1 && [[ "$(docker inspect smaartex-browser-controller --format '{{.State.Status}}')" == running ]]; then
  mkdir -p "$manager_state"
  if [[ ! -e "$maintenance_file" ]]; then touch "$maintenance_file";maintenance_created=1;fi
  drained=0
  for attempt in $(seq 1 120); do
    snapshot=$(docker exec smaartex-browser-controller node -e 'fetch("http://127.0.0.1:3003/healthz").then(r=>r.json()).then(x=>process.stdout.write(`${x.maintenance}/${x.queue.active}/${x.queue.queued}/${x.queue.admissions}`)).catch(()=>process.stdout.write("unavailable"))' 2>/dev/null || printf unavailable)
    if [[ "$snapshot" == 'true/0/0/0' ]]; then drained=1;break;fi
    sleep 1
  done
  (( drained == 1 )) || { echo 'Browser gateway did not drain active jobs and in-flight admissions; no rollback was attempted.' >&2; exit 75; }
  docker update --restart=no smaartex-browser-controller >/dev/null
  docker stop --time 30 smaartex-browser-controller >/dev/null
fi
node scripts/browser-gateway-cleanup.mjs

# Reconciliation can change this set during drain. Remove only entries whose
# identity and bind mount were verified after the controller stopped.
inspect_relays
for id in "${relay_ids[@]}"; do docker rm -f "$id" >/dev/null; done

if docker network inspect smaartex-browser-jobs >/dev/null 2>&1; then
  if docker inspect smaartex-egress >/dev/null 2>&1; then docker network disconnect -f smaartex-browser-jobs smaartex-egress >/dev/null 2>&1 || true; fi
  label=$(docker network inspect --format '{{ index .Labels "smaartex.browser" }}' smaartex-browser-jobs)
  [[ "$label" == jobs ]] && docker network rm smaartex-browser-jobs >/dev/null
fi
proxy_ip=$(jq -er '.proxy_ip' infra/browser-gateway-network.json)
if docker inspect smaartex-egress >/dev/null 2>&1 && docker inspect smaartex-egress --format '{{json .NetworkSettings.Networks}}' | jq -e --arg ip "$proxy_ip" 'any(.[]; .IPAddress == $ip)' >/dev/null; then
  echo 'Refusing to remove browser proxy identity because the address is still assigned.' >&2
  exit 1
fi
ipset del smaartex-egress-aliases "$proxy_ip" >/dev/null 2>&1 || true

scripts/browser-gateway-firewall.sh --remove
systemctl stop smaartex-browser-firewall.service >/dev/null 2>&1 || true
systemctl disable smaartex-browser-firewall.service >/dev/null 2>&1 || true
if docker inspect smaartex-browser-controller >/dev/null 2>&1; then docker rm smaartex-browser-controller >/dev/null;fi
if docker network inspect smaartex-browser-control >/dev/null 2>&1; then
  control=$(docker network inspect smaartex-browser-control)
  if jq -e '.[0].Labels["com.docker.compose.network"]=="browser-control" and (.[0].Containers|length)==0' <<<"$control" >/dev/null; then docker network rm smaartex-browser-control >/dev/null;fi
fi
rm -f /etc/smaartex/browser-gateway-enabled
# Remove only configurations whose mounted identity was checked above.
for config in "${relay_configs[@]}"; do rm -f -- "$config"; done
after=$(snapshot_workspaces)
if [[ "$before" != "$after" ]]; then echo 'Workspace container IDs or StartedAt changed during targeted rollback; inspect concurrent activity.' >&2; exit 1; fi
echo 'PASS: only the browser controller, gateway relays, browser job network, and browser firewall readiness were rolled back; workspace container IDs and StartedAt values are unchanged.'
