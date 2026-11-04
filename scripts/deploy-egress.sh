#!/bin/bash
set -euo pipefail
cd /opt/smaartex-code

check_idle_workspaces(){
  docker exec -i smaartex-manager node - <<'NODE'
const fs=require('node:fs');
(async()=>{
  try {
    const records=JSON.parse(fs.readFileSync('/srv/smaartex-code/manager/registry.json','utf8'));
    const key=fs.readFileSync('/run/secrets/manager_key','utf8').trim();
    let busy=0;
    for(const row of records.filter(x=>!x.deletedAt)){
      const response=await fetch(`http://127.0.0.1:3002/workspaces/${row.id}/status`,{headers:{authorization:`Bearer ${key}`}});
      if(!response.ok)throw new Error('workspace status unavailable');
      if((await response.json()).busy)busy++;
    }
    if(busy){console.log(`PENDING: ${busy} workspace(s) have active terminals, turns, or project processes; no release changes were applied`);process.exitCode=75;}
    else console.log(`READY: checked ${records.filter(x=>!x.deletedAt).length} workspace(s); none is busy`);
  }catch{console.log('PENDING: could not verify workspace activity; no release changes were applied');process.exitCode=75;}
})();
NODE
}

# The first gate must succeed before creating backups, building images, or
# changing host rules. Repeat immediately before the live service transition.
check_idle_workspaces
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup="/srv/smaartex-code/backups/egress-release-$stamp"
mkdir -m 700 -p "$backup/config"
cp infra/squid.conf infra/egress-blocked-addresses.txt infra/egress-policy-revision infra/egress.Dockerfile infra/egress-entrypoint.sh infra/compose.yaml scripts/firewall.sh scripts/compose.sh scripts/deploy-egress.sh scripts/egress-entrypoint-smoke.sh scripts/egress-client-smoke.sh "$backup/config/"
install -m 600 infra/.env "$backup/config/infra.env"
iptables-save > "$backup/iptables.v4"
ip6tables-save > "$backup/iptables.v6"
ipset save > "$backup/ipsets"
old_egress_image_id=$(docker inspect smaartex-egress --format '{{.Image}}')
old_platform_image_id=$(docker inspect smaartex-manager --format '{{.Image}}')
old_control_image_id=$(docker inspect smaartex-control --format '{{.Image}}')
egress_image_ref=$(scripts/compose.sh config --format json | jq -r '.services.egress.image')
platform_image_ref=$(scripts/compose.sh config --format json | jq -r '.services["workspace-manager"].image')
control_image_ref=$(scripts/compose.sh config --format json | jq -r '.services["control-plane"].image')
rollback_egress="smaartex-egress:rollback-$stamp"
rollback_platform="smaartex-platform:rollback-$stamp"
rollback_control="smaartex-control:rollback-$stamp"
docker image tag "$old_egress_image_id" "$rollback_egress"
docker image tag "$old_platform_image_id" "$rollback_platform"
docker image tag "$old_control_image_id" "$rollback_control"
chmod 600 "$backup"/iptables.v4 "$backup"/iptables.v6 "$backup"/ipsets
printf 'egress_ref=%s\negress_image_id=%s\nplatform_ref=%s\nplatform_image_id=%s\ncontrol_ref=%s\ncontrol_image_id=%s\n' "$egress_image_ref" "$old_egress_image_id" "$platform_image_ref" "$old_platform_image_id" "$control_image_ref" "$old_control_image_id" > "$backup/images.txt"
chmod 600 "$backup/images.txt"

deployment_started=0
keep_egress=0
rollback_on_failure(){
  result=$?
  if [[ "$result" -eq 0 || "$deployment_started" -eq 0 || "$keep_egress" -eq 1 ]]; then return; fi
  if ! check_idle_workspaces; then
    echo "Rollback is pending; no running service was restarted. Rollback artifacts: $backup" >&2
    return
  fi
  echo "Release failed; restoring image tags from $backup while retaining the new destination deny firewall policy." >&2
  docker image tag "$rollback_egress" "$egress_image_ref" || true
  docker image tag "$rollback_platform" "$platform_image_ref" || true
  docker image tag "$rollback_control" "$control_image_ref" || true
  scripts/compose.sh up -d --no-deps egress || true
  scripts/compose.sh up -d --no-deps workspace-manager control-plane || true
}
trap rollback_on_failure EXIT

scripts/compose.sh build egress workspace-manager control-plane
check_idle_workspaces
# Exercise the new bridge bootstrap against the existing pinned workspace
# image before changing the live proxy or manager containers.
CODEX_TEST_IMAGE=smaartex-workspace:0.161.0-browser-packages-v1 node --test --test-name-pattern='legacy pinned image' tests/codex-runtime.test.mjs
scripts/egress-entrypoint-smoke.sh "$egress_image_ref"
deployment_started=1
scripts/firewall.sh
scripts/compose.sh up -d --no-deps egress
host_boot_id=$(cat /proc/sys/kernel/random/boot_id)
policy_revision=$(cat infra/egress-policy-revision)
ready_gate=$(cat /run/smaartex-egress-gate/ready 2>/dev/null || true)
if [[ "$ready_gate" != "$host_boot_id $policy_revision" ]]; then echo 'Squid readiness gate is absent or stale after firewall refresh' >&2; exit 1; fi
container_state=$(docker inspect --format '{{.State.Status}}' smaartex-egress 2>/dev/null || true)
if [[ "$container_state" != running ]]; then echo "Squid container did not stay running (state=$container_state)" >&2; exit 1; fi
proxy_ready=0
for attempt in $(seq 1 30); do
  if docker exec smaartex-egress sh -c 'awk '\''$2 ~ /:0C38$/ && $4=="0A" {ready=1} END {exit !ready}'\'' /proc/net/tcp /proc/net/tcp6' >/dev/null 2>&1; then
    proxy_ready=1
    break
  fi
  sleep 1
done
if [[ "$proxy_ready" != 1 ]]; then
  container_state=$(docker inspect --format '{{.State.Status}} (exit={{.State.ExitCode}})' smaartex-egress 2>/dev/null || echo missing)
  ready_gate=$(cat /run/smaartex-egress-gate/ready 2>/dev/null || echo absent)
  echo "Squid listener timeout after 30s (container=$container_state gate=$ready_gate)" >&2
  docker logs --tail 50 smaartex-egress 2>&1 | grep -E 'FATAL|ERROR|WARNING' | sed -E 's#https?://[^[:space:]]+#<url>#g' | head -n 8 >&2 || true
  exit 1
fi
echo 'READY: Squid listener is accepting connections on TCP 3128'

# Use a managed internal workspace network for the client. A client on the
# dedicated proxy bridge is itself treated as proxy egress and cannot reach the
# Squid listener's private address.
smoke_network=$(docker network ls --filter label=smaartex.managed=true --format '{{.Name}}' | awk '/^smaartex-ws-.*-shell$/ {print; exit}')
if [[ -z "$smoke_network" ]]; then echo 'No managed Shell network is available for egress smoke' >&2; exit 1; fi
echo "SMOKE: client network=$smoke_network"
docker run --rm --network "$smoke_network" \
  --env HTTP_PROXY=http://smaartex-egress:3128 --env HTTPS_PROXY=http://smaartex-egress:3128 \
  --env http_proxy=http://smaartex-egress:3128 --env https_proxy=http://smaartex-egress:3128 \
  --env NO_PROXY=localhost,127.0.0.1 --env no_proxy=localhost,127.0.0.1 --env NODE_USE_ENV_PROXY=1 \
  --volume /opt/smaartex-code/scripts/egress-client-smoke.sh:/tmp/egress-client-smoke.sh:ro \
  --entrypoint bash smaartex-workspace:0.161.0-browser-packages-v1 /tmp/egress-client-smoke.sh

# If new work started during the release, keep the egress fix and defer only
# the manager reload; the managed environment migration waits for Stop/Start.
if ! check_idle_workspaces; then
  keep_egress=1
  echo "Egress release is live; manager/control-plane reload is pending until workspaces are idle. Rollback image/config: $backup" >&2
  exit 75
fi
scripts/compose.sh up -d --no-deps workspace-manager control-plane
echo "Egress and runtime policy released. Rollback artifacts: $backup"
