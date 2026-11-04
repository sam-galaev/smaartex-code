#!/bin/bash
set -euo pipefail

ROOT=${SMAARTEX_ROOT:-/opt/smaartex-code}
GATE_DIR=${SMAARTEX_EGRESS_GATE_DIR:-/run/smaartex-egress-gate}
READY_FILE=$GATE_DIR/browser-ready
LOCK=${SMAARTEX_BROWSER_FIREWALL_LOCK:-/run/lock/smaartex-browser-firewall.lock}
NETWORK_CONFIG=${SMAARTEX_BROWSER_NETWORK_CONFIG:-$ROOT/infra/browser-gateway-network.json}
REVISION_FILE=${SMAARTEX_BROWSER_POLICY_REVISION_FILE:-$ROOT/infra/browser-firewall-revision}
ENABLED_FILE=${SMAARTEX_BROWSER_ENABLED_FILE:-/etc/smaartex/browser-gateway-enabled}
command -v jq >/dev/null 2>&1 || { echo 'Required browser firewall tool unavailable: jq' >&2; exit 1; }
mkdir -p "$GATE_DIR" "$(dirname "$LOCK")"
rm -f "$READY_FILE"
JOB_NET=$(jq -er '.subnet' "$NETWORK_CONFIG")
JOB_BRIDGE=$(jq -er '.bridge' "$NETWORK_CONFIG")
JOB_PROXY=$(jq -er '.proxy_ip' "$NETWORK_CONFIG")
REVISION=$(cat "$REVISION_FILE")
[[ "$JOB_NET" == '172.22.0.0/24' && "$JOB_PROXY" == '172.22.0.2' && "$JOB_BRIDGE" == 'br-sma-browser' && "$REVISION" =~ ^[0-9]+$ ]] || { echo 'Invalid browser firewall policy configuration' >&2; exit 1; }
exec 9>"$LOCK"
flock -x 9
complete=0

fail_closed(){
  command -v iptables >/dev/null 2>&1 || return 0
  iptables -N SMAARTEX-BROWSER-FAILCLOSED 2>/dev/null || true
  iptables -C SMAARTEX-BROWSER-FAILCLOSED -s "$JOB_NET" -j DROP 2>/dev/null || iptables -I SMAARTEX-BROWSER-FAILCLOSED 1 -s "$JOB_NET" -j DROP 2>/dev/null || true
  iptables -C SMAARTEX-BROWSER-FAILCLOSED -d "$JOB_NET" -j DROP 2>/dev/null || iptables -I SMAARTEX-BROWSER-FAILCLOSED 2 -d "$JOB_NET" -j DROP 2>/dev/null || true
  iptables -C DOCKER-USER -j SMAARTEX-BROWSER-FAILCLOSED 2>/dev/null || iptables -I DOCKER-USER 1 -j SMAARTEX-BROWSER-FAILCLOSED 2>/dev/null || true
  iptables -N SMAARTEX-BROWSER-HOST-FAILCLOSED 2>/dev/null || true
  iptables -C SMAARTEX-BROWSER-HOST-FAILCLOSED -s "$JOB_NET" -j DROP 2>/dev/null || iptables -I SMAARTEX-BROWSER-HOST-FAILCLOSED 1 -s "$JOB_NET" -j DROP 2>/dev/null || true
  iptables -C INPUT -j SMAARTEX-BROWSER-HOST-FAILCLOSED 2>/dev/null || iptables -I INPUT 1 -j SMAARTEX-BROWSER-HOST-FAILCLOSED 2>/dev/null || true
  if command -v ip6tables >/dev/null 2>&1; then
    ip6tables -N SMAARTEX-BROWSER6-FAILCLOSED 2>/dev/null || true
    ip6tables -C SMAARTEX-BROWSER6-FAILCLOSED -i "$JOB_BRIDGE" -j DROP 2>/dev/null || ip6tables -I SMAARTEX-BROWSER6-FAILCLOSED 1 -i "$JOB_BRIDGE" -j DROP 2>/dev/null || true
    ip6tables -C SMAARTEX-BROWSER6-FAILCLOSED -o "$JOB_BRIDGE" -j DROP 2>/dev/null || ip6tables -I SMAARTEX-BROWSER6-FAILCLOSED 2 -o "$JOB_BRIDGE" -j DROP 2>/dev/null || true
    for hook in INPUT FORWARD DOCKER-USER; do ip6tables -C "$hook" -j SMAARTEX-BROWSER6-FAILCLOSED 2>/dev/null || ip6tables -I "$hook" 1 -j SMAARTEX-BROWSER6-FAILCLOSED 2>/dev/null || true; done
  fi
}
cleanup(){ if (( complete == 0 )); then fail_closed; rm -f "$READY_FILE"; fi; }
trap cleanup EXIT

if [[ "${1:-}" == '--rollback' ]]; then
  fail_closed
  complete=1
  exit 0
fi

if [[ "${1:-}" == '--remove' ]]; then
  for tool in iptables ip6tables docker; do command -v "$tool" >/dev/null 2>&1 || { echo "Required browser firewall tool unavailable: $tool" >&2; exit 1; }; done
  if docker network inspect smaartex-browser-jobs >/dev/null 2>&1; then echo 'Browser job network still exists; remove it before firewall rollback.' >&2; exit 1; fi
  for kind in relay worker; do if docker ps -aq --filter "label=smaartex.browser=$kind" | grep -q .; then echo 'Browser relay or worker containers still exist; remove them before firewall rollback.' >&2; exit 1; fi; done
  for hook in INPUT DOCKER-USER; do while iptables -C "$hook" -j SMAARTEX-BROWSER-HOST 2>/dev/null; do iptables -D "$hook" -j SMAARTEX-BROWSER-HOST; done; done
  for hook in DOCKER-USER INPUT; do while iptables -C "$hook" -j SMAARTEX-BROWSER 2>/dev/null; do iptables -D "$hook" -j SMAARTEX-BROWSER; done; done
  for hook in INPUT DOCKER-USER; do while iptables -C "$hook" -j SMAARTEX-BROWSER-FAILCLOSED 2>/dev/null; do iptables -D "$hook" -j SMAARTEX-BROWSER-FAILCLOSED; done; done
  while iptables -C INPUT -j SMAARTEX-BROWSER-HOST-FAILCLOSED 2>/dev/null; do iptables -D INPUT -j SMAARTEX-BROWSER-HOST-FAILCLOSED; done
  for hook in INPUT FORWARD DOCKER-USER; do while ip6tables -C "$hook" -j SMAARTEX-BROWSER6 2>/dev/null; do ip6tables -D "$hook" -j SMAARTEX-BROWSER6; done; done
  for hook in INPUT FORWARD DOCKER-USER; do while ip6tables -C "$hook" -j SMAARTEX-BROWSER6-FAILCLOSED 2>/dev/null; do ip6tables -D "$hook" -j SMAARTEX-BROWSER6-FAILCLOSED; done; done
  for chain in SMAARTEX-BROWSER SMAARTEX-BROWSER-HOST SMAARTEX-BROWSER-FAILCLOSED SMAARTEX-BROWSER-HOST-FAILCLOSED; do iptables -F "$chain" 2>/dev/null || true; iptables -X "$chain" 2>/dev/null || true; done
  for chain in SMAARTEX-BROWSER6 SMAARTEX-BROWSER6-FAILCLOSED; do ip6tables -F "$chain" 2>/dev/null || true; ip6tables -X "$chain" 2>/dev/null || true; done
  rm -f "$READY_FILE"
  complete=1
  exit 0
fi

if [[ ! -e "$ENABLED_FILE" ]]; then
  fail_closed
  complete=1
  exit 0
fi

for tool in iptables iptables-restore ip6tables ip6tables-restore ipset docker jq flock; do command -v "$tool" >/dev/null 2>&1 || { echo "Required browser firewall tool unavailable: $tool" >&2; exit 1; }; done
[[ "$(cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || printf 0)" == 1 && "$(cat /proc/sys/net/bridge/bridge-nf-call-ip6tables 2>/dev/null || printf 0)" == 1 ]] || { echo 'Bridge netfilter must cover IPv4 and IPv6 before enabling browser workers' >&2; exit 1; }
boot_id=$(cat /proc/sys/kernel/random/boot_id)
egress_revision=$(cat "$ROOT/infra/egress-policy-revision")
read -r gate_boot gate_revision < "$GATE_DIR/ready"
[[ "$gate_boot" == "$boot_id" && "$gate_revision" == "$egress_revision" ]] || { echo 'Main egress firewall gate is not ready' >&2; exit 1; }
if ! iptables -C DOCKER-USER -j SMAARTEX-BROWSER 2>/dev/null; then fail_closed; fi
if ! docker network inspect smaartex-browser-jobs >/dev/null 2>&1; then
  docker network create --driver bridge --internal --ipv6=false --opt "com.docker.network.bridge.name=$JOB_BRIDGE" --subnet "$JOB_NET" --label smaartex.browser=jobs smaartex-browser-jobs >/dev/null
fi
network_json=$(docker network inspect smaartex-browser-jobs)
jq -e --arg name smaartex-browser-jobs --arg subnet "$JOB_NET" --arg bridge "$JOB_BRIDGE" '.[0].Name==$name and .[0].Driver=="bridge" and .[0].Internal==true and .[0].EnableIPv6!=true and .[0].IPAM.Config[0].Subnet==$subnet and .[0].Options["com.docker.network.bridge.name"]==$bridge and .[0].Labels["smaartex.browser"]=="jobs"' <<<"$network_json" >/dev/null || { echo 'Browser job network identity or isolation mismatch' >&2; exit 1; }
egress_json=$(docker inspect smaartex-egress)
jq -e '.[0].Name=="/smaartex-egress" and .[0].State.Running==true and .[0].Config.Labels["com.docker.compose.service"]=="egress"' <<<"$egress_json" >/dev/null || { echo 'Managed Squid container is unavailable or has the wrong identity' >&2; exit 1; }
endpoint=$(jq -r --arg network smaartex-browser-jobs '.[0].NetworkSettings.Networks[$network].IPAddress // empty' <<<"$egress_json")
if [[ -z "$endpoint" ]]; then
  docker network connect --ip "$JOB_PROXY" --alias smaartex-egress smaartex-browser-jobs smaartex-egress
  egress_json=$(docker inspect smaartex-egress)
  endpoint=$(jq -r --arg network smaartex-browser-jobs '.[0].NetworkSettings.Networks[$network].IPAddress // empty' <<<"$egress_json")
fi
[[ "$endpoint" == "$JOB_PROXY" ]] || { echo 'Squid address on browser job network does not match the managed proxy address' >&2; exit 1; }
jq -e --arg network smaartex-browser-jobs '.[0].NetworkSettings.Networks[$network].Aliases | index("smaartex-egress") != null' <<<"$egress_json" >/dev/null || { echo 'Managed Squid network alias is missing' >&2; exit 1; }
ipset list smaartex-egress-aliases >/dev/null
ipset add smaartex-egress-aliases "$JOB_PROXY" -exist

iptables -N SMAARTEX-BROWSER 2>/dev/null || true
iptables -N SMAARTEX-BROWSER-HOST 2>/dev/null || true
iptables-restore --wait 5 --noflush <<EOF
*filter
-F SMAARTEX-BROWSER
-A SMAARTEX-BROWSER -s $JOB_NET -d $JOB_PROXY -p tcp --dport 3128 -j RETURN
-A SMAARTEX-BROWSER -s $JOB_PROXY -d $JOB_NET -p tcp --sport 3128 -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN
-A SMAARTEX-BROWSER -s $JOB_NET -j DROP
-A SMAARTEX-BROWSER -d $JOB_NET -j DROP
-A SMAARTEX-BROWSER -j RETURN
-F SMAARTEX-BROWSER-HOST
-A SMAARTEX-BROWSER-HOST -s $JOB_NET -j DROP
-A SMAARTEX-BROWSER-HOST -j RETURN
COMMIT
EOF
iptables -C INPUT -j SMAARTEX-BROWSER-HOST 2>/dev/null || iptables -I INPUT 1 -j SMAARTEX-BROWSER-HOST
iptables -C DOCKER-USER -j SMAARTEX-BROWSER 2>/dev/null || iptables -I DOCKER-USER 1 -j SMAARTEX-BROWSER

for chain in SMAARTEX-BROWSER6; do ip6tables -N "$chain" 2>/dev/null || true; done
ip6tables-restore --wait 5 --noflush <<EOF
*filter
-F SMAARTEX-BROWSER6
-A SMAARTEX-BROWSER6 -i $JOB_BRIDGE -j DROP
-A SMAARTEX-BROWSER6 -o $JOB_BRIDGE -j DROP
-A SMAARTEX-BROWSER6 -j RETURN
COMMIT
EOF
for hook in INPUT FORWARD DOCKER-USER; do ip6tables -C "$hook" -j SMAARTEX-BROWSER6 2>/dev/null || ip6tables -I "$hook" 1 -j SMAARTEX-BROWSER6; done

# Remove only browser-specific fail-closed hooks after all normal families are active.
for hook in INPUT DOCKER-USER; do while iptables -C "$hook" -j SMAARTEX-BROWSER-FAILCLOSED 2>/dev/null; do iptables -D "$hook" -j SMAARTEX-BROWSER-FAILCLOSED; done; done
iptables -F SMAARTEX-BROWSER-FAILCLOSED 2>/dev/null || true
iptables -X SMAARTEX-BROWSER-FAILCLOSED 2>/dev/null || true
while iptables -C INPUT -j SMAARTEX-BROWSER-HOST-FAILCLOSED 2>/dev/null; do iptables -D INPUT -j SMAARTEX-BROWSER-HOST-FAILCLOSED; done
iptables -F SMAARTEX-BROWSER-HOST-FAILCLOSED 2>/dev/null || true
iptables -X SMAARTEX-BROWSER-HOST-FAILCLOSED 2>/dev/null || true
for hook in INPUT FORWARD DOCKER-USER; do while ip6tables -C "$hook" -j SMAARTEX-BROWSER6-FAILCLOSED 2>/dev/null; do ip6tables -D "$hook" -j SMAARTEX-BROWSER6-FAILCLOSED; done; done
ip6tables -F SMAARTEX-BROWSER6-FAILCLOSED 2>/dev/null || true
ip6tables -X SMAARTEX-BROWSER6-FAILCLOSED 2>/dev/null || true
printf '%s %s\n' "$boot_id" "$REVISION" > "$READY_FILE.tmp"
mv -f "$READY_FILE.tmp" "$READY_FILE"
complete=1
