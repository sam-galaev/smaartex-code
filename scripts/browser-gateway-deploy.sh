#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
exec 9>/run/lock/smaartex-browser-gateway-deploy.lock
flock -n 9 || { echo 'Another browser gateway deployment is already running.' >&2; exit 75; }
snapshot_workspaces(){
  for role in shell agent; do
    while IFS= read -r id; do [[ -n "$id" ]] && docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$id"; done < <(docker ps -aq --filter label=smaartex.managed=true --filter "label=smaartex.role=$role")
  done | sort
}
before=$(snapshot_workspaces)
manager_state=/srv/smaartex-code/manager
maintenance_file="$manager_state/browser-controller-maintenance"
maintenance_created=0
enabled_file=/etc/smaartex/browser-gateway-enabled
enabled_created=0
deployment_succeeded=0
cutover_started=0
cleanup(){
  if (( deployment_succeeded == 1 )); then return; fi
  if (( enabled_created == 0 && maintenance_created == 1 && cutover_started == 0 )); then
    rm -f -- "$maintenance_file"
  elif (( enabled_created == 1 )); then
    if BROWSER_GATEWAY_SKIP_LOCK=1 "$ROOT/scripts/browser-gateway-rollback.sh"; then
      rm -f "$enabled_file"
      if (( maintenance_created == 1 )); then rm -f "$maintenance_file"; fi
    else
      echo 'Automatic browser-only rollback could not complete; the gateway enable and maintenance markers are preserved for safe recovery.' >&2
    fi
  elif (( maintenance_created == 1 )); then
    echo 'Browser cutover failed. The maintenance marker is retained pending recovery.' >&2
  fi
}
trap cleanup EXIT

scripts/build-browser-gateway-images.sh
scripts/browser-home-installer-smoke.sh
scripts/browser-worker-smoke.sh
node --test tests/browser-gateway-firewall.test.mjs tests/browser-gateway-state.test.mjs tests/browser-gateway-security.test.mjs tests/browser-relay.test.mjs docker/workspace/tests/browser-capture.test.mjs
if ! docker inspect smaartex-browser-controller >/dev/null 2>&1; then
  RUN_BROWSER_GATEWAY_ISOLATED_E2E=1 node tests/browser-gateway-isolated-e2e.mjs
fi

if docker inspect smaartex-browser-controller >/dev/null 2>&1; then
  controller_identity=$(docker inspect --format '{{.Name}}|{{.Config.Image}}|{{index .Config.Labels "smaartex.browser"}}' smaartex-browser-controller)
  [[ "$controller_identity" == '/smaartex-browser-controller|smaartex-browser-gateway:1.0.0|controller' || "$controller_identity" == '/smaartex-browser-controller|smaartex-browser-controller:1.0.0|controller' ]] || { echo 'Refusing controller replacement: existing container identity differs.' >&2; exit 1; }
fi
mkdir -p "$manager_state" /etc/smaartex
if [[ ! -e "$enabled_file" ]]; then touch "$enabled_file";enabled_created=1;fi
if [[ ! -e "$maintenance_file" ]]; then touch "$maintenance_file";maintenance_created=1;fi
if docker inspect smaartex-browser-controller >/dev/null 2>&1 && [[ "$(docker inspect smaartex-browser-controller --format '{{.State.Status}}')" == running ]]; then
  drained=0
  for attempt in $(seq 1 120); do
    snapshot=$(docker exec smaartex-browser-controller node -e 'fetch("http://127.0.0.1:3003/healthz").then(r=>r.json()).then(x=>process.stdout.write(`${x.maintenance}/${x.queue.active}/${x.queue.queued}/${x.queue.admissions}`)).catch(()=>process.stdout.write("unavailable"))' 2>/dev/null || printf unavailable)
    if [[ "$snapshot" == 'true/0/0/0' ]]; then drained=1;break;fi
    sleep 1
  done
  (( drained == 1 )) || { echo 'Browser gateway did not drain active jobs and in-flight admissions; no restart was attempted.' >&2; exit 75; }
fi
cutover_started=1
install -m 0644 infra/smaartex-browser-firewall.service /etc/systemd/system/smaartex-browser-firewall.service
install -m 0644 infra/smaartex-browser-prune.service infra/smaartex-browser-prune.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now smaartex-browser-firewall.service >/dev/null
systemctl enable --now smaartex-browser-prune.timer >/dev/null

compose_args=(--project-directory "$ROOT/infra" -f "$ROOT/infra/compose.yaml")
if grep -qx 'PUBLIC_HTTPS=1' "$ROOT/infra/.env"; then compose_args+=(-f "$ROOT/infra/compose.public.yaml"); fi
docker compose --profile browser-gateway "${compose_args[@]}" up -d --no-deps browser-controller

for attempt in $(seq 1 60); do
  health=$(docker inspect smaartex-browser-controller --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || true)
  if [[ "$health" == healthy ]]; then
    docker inspect smaartex-browser-controller --format 'controller image={{.Image}} state={{.State.Status}} health={{.State.Health.Status}}'
    node scripts/browser-gateway-provision-stopped.mjs --apply
    after=$(snapshot_workspaces)
    if [[ "$before" != "$after" ]]; then echo 'Workspace container IDs or StartedAt changed during targeted release; inspect concurrent activity.' >&2; exit 1; fi
    if (( maintenance_created == 1 )); then rm -f "$maintenance_file";maintenance_created=0;fi
    deployment_succeeded=1
    echo 'PASS: workspace container IDs and StartedAt values are unchanged.'
    exit 0
  fi
  state=$(docker inspect smaartex-browser-controller --format '{{.State.Status}}' 2>/dev/null || true)
  [[ "$state" == running ]] || { echo "Browser controller failed readiness (state=$state). Browser firewall remains scoped to its reserved network; run scripts/browser-gateway-rollback.sh if needed." >&2; exit 1; }
  sleep 2
done
echo 'Browser controller readiness timed out. Browser firewall remains scoped to its reserved network; run scripts/browser-gateway-rollback.sh if needed.' >&2
exit 1
