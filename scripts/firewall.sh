#!/bin/bash
set -euo pipefail

# Workspace containers can reach the Squid listener only. Squid itself is the
# only container on br-sma-proxy; its destination policy is enforced here
# as well as in Squid so DNS answers cannot turn an allowed name into an
# internal/host connection.
PROXY_NET=${SMAARTEX_PROXY_NET:-172.21.0.0/29}
PROXY_BRIDGE=${SMAARTEX_PROXY_BRIDGE:-br-sma-proxy}
WORKSPACE_EGRESS_SLOTS=240
POLICY_REVISION=$(cat /opt/smaartex-code/infra/egress-policy-revision)
[[ "$POLICY_REVISION" =~ ^[0-9]+$ ]] || { echo 'Invalid egress policy revision' >&2; exit 1; }
READY_DIR=${SMAARTEX_EGRESS_GATE_DIR:-/run/smaartex-egress-gate}
READY_FILE=$READY_DIR/ready
LOCK_FILE=${SMAARTEX_FIREWALL_LOCK:-/run/lock/smaartex-firewall.lock}
mkdir -p "$READY_DIR" "$(dirname "$LOCK_FILE")"
rm -f "$READY_FILE"
exec 9>"$LOCK_FILE"
flock -x 9
firewall_complete=0
proxy_current_ips=()
emergency_drop(){
  command -v iptables >/dev/null 2>&1 || return 0
  if ! iptables -C DOCKER-USER -j SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null; then
    iptables -N SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null || true
    iptables -F SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null || true
    iptables -A SMAARTEX-EGRESS-FAILCLOSED -s "$PROXY_NET" -j DROP 2>/dev/null || true
    for address in "${proxy_current_ips[@]}"; do iptables -A SMAARTEX-EGRESS-FAILCLOSED -s "$address" -j DROP 2>/dev/null || true; done
    if ipset list smaartex-egress-aliases >/dev/null 2>&1; then iptables -A SMAARTEX-EGRESS-FAILCLOSED -m set --match-set smaartex-egress-aliases src -j DROP 2>/dev/null || true; fi
    iptables -A SMAARTEX-EGRESS-FAILCLOSED -j RETURN 2>/dev/null || true
    iptables -I DOCKER-USER 1 -j SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null || true
  fi
  if ! iptables -C INPUT -j SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null; then
    iptables -I INPUT 1 -j SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null || true
  fi
  if command -v ip6tables >/dev/null 2>&1; then
    if ! ip6tables -C DOCKER-USER -j SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null; then
      ip6tables -N SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || true
      ip6tables -F SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || true
      ip6tables -A SMAARTEX-EGRESS-FAILCLOSED6 -i "$PROXY_BRIDGE" -j DROP 2>/dev/null || true
      ip6tables -A SMAARTEX-EGRESS-FAILCLOSED6 -o "$PROXY_BRIDGE" -j DROP 2>/dev/null || true
      ip6tables -A SMAARTEX-EGRESS-FAILCLOSED6 -j RETURN 2>/dev/null || true
      ip6tables -I DOCKER-USER 1 -j SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || true
    fi
    ip6tables -C INPUT -j SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || ip6tables -I INPUT 1 -j SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || true
    ip6tables -C FORWARD -j SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || ip6tables -I FORWARD 1 -j SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || true
  fi
}
cleanup(){ if (( firewall_complete == 0 )); then emergency_drop; rm -f "$READY_FILE"; fi; }
trap cleanup EXIT

for tool in iptables iptables-restore ip6tables ip6tables-restore ipset docker jq flock ufw timeout getent; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Required firewall tool unavailable: $tool" >&2; exit 1; }
done
proxy_networks_json=$(docker inspect --format '{{json .NetworkSettings.Networks}}' smaartex-egress 2>/dev/null || printf '{}')
mapfile -t proxy_current_ips < <(jq -r '.[].IPAddress? | select(type == "string" and length > 0)' <<<"$proxy_networks_json")

ufw allow 22/tcp >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw --force enable >/dev/null

ipset create smaartex-preview hash:ip family inet -exist
ipset create smaartex-preview-next hash:ip family inet -exist
ipset flush smaartex-preview-next
ipset create smaartex-egress-aliases hash:ip family inet -exist
ipset create smaartex-egress-aliases-next hash:ip family inet -exist
ipset flush smaartex-egress-aliases-next
ipset create smaartex-egress-block4 hash:net family inet -exist
ipset create smaartex-egress-block4-next hash:net family inet -exist
ipset flush smaartex-egress-block4-next
ipset create smaartex-egress-block6 hash:net family inet6 -exist
ipset create smaartex-egress-block6-next hash:net family inet6 -exist
ipset flush smaartex-egress-block6-next
ipset create smaartex-egress-dns4 hash:ip family inet -exist
ipset create smaartex-egress-dns4-next hash:ip family inet -exist
ipset flush smaartex-egress-dns4-next
ipset create smaartex-railway-ssh4 hash:ip family inet -exist
ipset create smaartex-railway-ssh4-next hash:ip family inet -exist
ipset flush smaartex-railway-ssh4-next
ipset create smaartex-supabase-pool4 hash:ip family inet -exist
ipset create smaartex-supabase-pool4-next hash:ip family inet -exist
ipset flush smaartex-supabase-pool4-next

for slot in $(seq 0 $((WORKSPACE_EGRESS_SLOTS-1))); do
  ipset add smaartex-preview-next "10.203.$slot.4" -exist
  ipset add smaartex-egress-aliases-next "10.203.$slot.2" -exist
done

# Also learn every address currently assigned to the Squid container. This
# covers safe refreshes from the old shared bridge as well as the new dedicated
# bridge, without treating the broker's address as a proxy identity.
proxy_networks_json=$(docker inspect --format '{{json .NetworkSettings.Networks}}' smaartex-egress 2>/dev/null || printf '{}')
while IFS= read -r address; do
  [[ -n "$address" ]] || continue
  [[ "$address" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo 'Unexpected proxy IPv4 address' >&2; exit 1; }
  ipset add smaartex-egress-aliases-next "$address" -exist
done < <(jq -r '.[].IPAddress? | select(type == "string" and length > 0)' <<<"$proxy_networks_json")

while IFS= read -r network; do
  [[ -n "$network" && "$network" != \#* ]] || continue
  if [[ "$network" == *:* ]]; then
    ipset add smaartex-egress-block6-next "$network" -exist
  else
    ipset add smaartex-egress-block4-next "$network" -exist
  fi
done < /opt/smaartex-code/infra/egress-blocked-addresses.txt
# Also exclude the VPS's assigned network and the private workspace pool.
ipset add smaartex-egress-block4-next 178.162.252.0/23 -exist
ipset add smaartex-egress-block4-next 10.203.0.0/16 -exist

# Only Railway's public relay may receive SSH from the proxy. Resolve on
# refresh; an unavailable or blocked DNS answer leaves SSH closed.
while read -r address _; do
  [[ "$address" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || continue
  ipset test smaartex-egress-block4-next "$address" >/dev/null 2>&1 && continue
  ipset add smaartex-railway-ssh4-next "$address" -exist
done < <(timeout 5 getent ahostsv4 ssh.railway.com || true)

# PostgreSQL CONNECT is separately scoped to L3K066 in Squid. At the host
# boundary permit only this pooler's current public addresses on 5432/6543.
while read -r address _; do
  [[ "$address" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || continue
  ipset test smaartex-egress-block4-next "$address" >/dev/null 2>&1 && continue
  ipset add smaartex-supabase-pool4-next "$address" -exist
done < <(timeout 5 getent ahostsv4 aws-0-eu-west-1.pooler.supabase.com || true)

# Use the Compose .env values (same source of truth as the container DNS
# setting), so installation can complete the host firewall before the first
# proxy container exists. Only IPv4 literals are accepted; no DNS is needed to
# find the DNS server itself.
read_setting(){
  local name="$1" fallback="$2" value=''
  if [[ -r /opt/smaartex-code/infra/.env ]]; then
    value=$(awk -F= -v key="$name" '$1==key {sub(/^[^=]*=/, ""); value=$0} END {print value}' /opt/smaartex-code/infra/.env)
  fi
  printf '%s' "${value:-$fallback}"
}
for address in "$(read_setting EGRESS_DNS_PRIMARY 23.19.52.52)" "$(read_setting EGRESS_DNS_SECONDARY 23.19.53.53)"; do
  [[ "$address" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo 'Proxy DNS resolver must be an IPv4 address' >&2; exit 1; }
  ipset test smaartex-egress-block4-next "$address" >/dev/null 2>&1 && { echo 'Proxy DNS resolver is in a blocked destination range' >&2; exit 1; }
  ipset add smaartex-egress-dns4-next "$address" -exist
done

# Swap complete sets atomically so a refresh never leaves the live deny set
# empty while the firewall is already enforcing it.
for name in smaartex-preview smaartex-egress-aliases smaartex-egress-block4 smaartex-egress-block6 smaartex-egress-dns4 smaartex-railway-ssh4 smaartex-supabase-pool4; do
  ipset swap "$name-next" "$name"
  ipset flush "$name-next"
done

for chain in SMAARTEX-HOST SMAARTEX-WORKSPACE SMAARTEX-EGRESS SMAARTEX-PUBLIC; do
  iptables -N "$chain" 2>/dev/null || true
done

# Replace only our custom chains in one xtables transaction. The destination
# ipsets were swapped above, so packets always see a complete policy.
iptables-restore --wait 5 --noflush <<EOF
*filter
-F SMAARTEX-HOST
-A SMAARTEX-HOST -m set --match-set smaartex-egress-aliases src -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN
-A SMAARTEX-HOST -s $PROXY_NET -j DROP
-A SMAARTEX-HOST -m set --match-set smaartex-egress-aliases src -j DROP
-A SMAARTEX-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A SMAARTEX-HOST -s 10.203.0.0/16 -j DROP
-A SMAARTEX-HOST -j RETURN
-F SMAARTEX-WORKSPACE
-A SMAARTEX-WORKSPACE -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A SMAARTEX-WORKSPACE -m set --match-set smaartex-preview src -d 10.203.0.0/16 -p tcp --dport 3000 -j RETURN
-A SMAARTEX-WORKSPACE -s 10.203.0.0/16 -p tcp -m multiport --dports 3128,8083 -j RETURN
-A SMAARTEX-WORKSPACE -s 10.203.0.0/16 -j DROP
-A SMAARTEX-WORKSPACE -j RETURN
-F SMAARTEX-EGRESS
-A SMAARTEX-EGRESS -s $PROXY_NET -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN
-A SMAARTEX-EGRESS -s $PROXY_NET -m set --match-set smaartex-egress-block4 dst -j DROP
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -m set --match-set smaartex-egress-block4 dst -j DROP
-A SMAARTEX-EGRESS -s $PROXY_NET -p udp -m set --match-set smaartex-egress-dns4 dst --dport 53 -j RETURN
-A SMAARTEX-EGRESS -s $PROXY_NET -p tcp -m set --match-set smaartex-egress-dns4 dst --dport 53 -j RETURN
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -p udp -m set --match-set smaartex-egress-dns4 dst --dport 53 -j RETURN
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -p tcp -m set --match-set smaartex-egress-dns4 dst --dport 53 -j RETURN
-A SMAARTEX-EGRESS -s $PROXY_NET -p tcp --dport 22 -m set --match-set smaartex-railway-ssh4 dst -j RETURN
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -p tcp --dport 22 -m set --match-set smaartex-railway-ssh4 dst -j RETURN
-A SMAARTEX-EGRESS -s $PROXY_NET -p tcp -m multiport --dports 5432,6543 -m set --match-set smaartex-supabase-pool4 dst -j RETURN
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -p tcp -m multiport --dports 5432,6543 -m set --match-set smaartex-supabase-pool4 dst -j RETURN
-A SMAARTEX-EGRESS -s $PROXY_NET -p tcp -m multiport --dports 80,443 -m set ! --match-set smaartex-egress-block4 dst -j RETURN
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -p tcp -m multiport --dports 80,443 -m set ! --match-set smaartex-egress-block4 dst -j RETURN
-A SMAARTEX-EGRESS -s $PROXY_NET -j DROP
-A SMAARTEX-EGRESS -m set --match-set smaartex-egress-aliases src -j DROP
-A SMAARTEX-EGRESS -j RETURN
-F SMAARTEX-PUBLIC
$(if grep -qx 'PUBLIC_HTTPS=1' /opt/smaartex-code/infra/.env; then
  cat <<'RULES'
-A SMAARTEX-PUBLIC -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A SMAARTEX-PUBLIC -i ens3 -p tcp -m conntrack --ctorigdst 178.162.252.7 --ctorigdstport 80 -j RETURN
-A SMAARTEX-PUBLIC -i ens3 -p tcp -m conntrack --ctorigdst 178.162.252.7 --ctorigdstport 443 -j RETURN
-A SMAARTEX-PUBLIC -i ens3 -j DROP
RULES
fi)
-A SMAARTEX-PUBLIC -j RETURN
COMMIT
EOF

# Install jumps only after new chains are complete. Existing jumps remain
# active while iptables-restore atomically replaces the rules in those chains.
iptables -C INPUT -j SMAARTEX-HOST 2>/dev/null || iptables -I INPUT 1 -j SMAARTEX-HOST
iptables -C DOCKER-USER -j SMAARTEX-EGRESS 2>/dev/null || iptables -I DOCKER-USER 1 -j SMAARTEX-EGRESS
iptables -C DOCKER-USER -j SMAARTEX-WORKSPACE 2>/dev/null || iptables -I DOCKER-USER 2 -j SMAARTEX-WORKSPACE
iptables -C DOCKER-USER -j SMAARTEX-PUBLIC 2>/dev/null || iptables -I DOCKER-USER 3 -j SMAARTEX-PUBLIC

# Workspace and proxy networks intentionally have IPv6 disabled. Refuse IPv6
# only on the dedicated proxy bridge, preserving unrelated Docker services.
for chain in SMAARTEX-PROXY6 SMAARTEX-PROXY6-DOCKER; do ip6tables -N "$chain" 2>/dev/null || true; done
ip6tables-restore --wait 5 --noflush <<EOF
*filter
-F SMAARTEX-PROXY6
-A SMAARTEX-PROXY6 -i $PROXY_BRIDGE -j DROP
-A SMAARTEX-PROXY6 -o $PROXY_BRIDGE -j DROP
-A SMAARTEX-PROXY6 -j RETURN
-F SMAARTEX-PROXY6-DOCKER
-A SMAARTEX-PROXY6-DOCKER -i $PROXY_BRIDGE -j DROP
-A SMAARTEX-PROXY6-DOCKER -o $PROXY_BRIDGE -j DROP
-A SMAARTEX-PROXY6-DOCKER -j RETURN
COMMIT
EOF
ip6tables -C INPUT -j SMAARTEX-PROXY6 2>/dev/null || ip6tables -I INPUT 1 -j SMAARTEX-PROXY6
ip6tables -C FORWARD -j SMAARTEX-PROXY6 2>/dev/null || ip6tables -I FORWARD 1 -j SMAARTEX-PROXY6
ip6tables -C DOCKER-USER -j SMAARTEX-PROXY6-DOCKER 2>/dev/null || ip6tables -I DOCKER-USER 1 -j SMAARTEX-PROXY6-DOCKER

# A failed earlier run may have attached these emergency chains. Remove only
# our named guard after the normal IPv4 and IPv6 policies are active.
for hook in DOCKER-USER INPUT; do
  while iptables -C "$hook" -j SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null; do iptables -D "$hook" -j SMAARTEX-EGRESS-FAILCLOSED; done
done
iptables -F SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null || true
iptables -X SMAARTEX-EGRESS-FAILCLOSED 2>/dev/null || true
for hook in DOCKER-USER INPUT FORWARD; do
  while ip6tables -C "$hook" -j SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null; do ip6tables -D "$hook" -j SMAARTEX-EGRESS-FAILCLOSED6; done
done
ip6tables -F SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || true
ip6tables -X SMAARTEX-EGRESS-FAILCLOSED6 2>/dev/null || true

# Public HTTP(S) publication remains opt-in; do not expose unrelated Docker ports.
if grep -qx 'PUBLIC_HTTPS=1' /opt/smaartex-code/infra/.env; then
  ufw allow 80/tcp comment 'Smaartex HTTP redirect' >/dev/null
  ufw allow 443/tcp comment 'Smaartex HTTPS' >/dev/null
fi
printf '%s %s\n' "$(cat /proc/sys/kernel/random/boot_id)" "$POLICY_REVISION" > "$READY_FILE.tmp"
mv -f "$READY_FILE.tmp" "$READY_FILE"
firewall_complete=1
