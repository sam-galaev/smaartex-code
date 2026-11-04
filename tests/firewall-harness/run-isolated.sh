#!/bin/bash
set -euo pipefail

client_pid=''
target_pid=''
server_pids=()
cleanup(){
  for pid in "${server_pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "$client_pid" "$target_pid"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT

iptables -N DOCKER-USER
iptables -I FORWARD 1 -j DOCKER-USER
ip6tables -N DOCKER-USER
ip6tables -I FORWARD 1 -j DOCKER-USER
unshare -n bash -c 'exec sleep infinity' & client_pid=$!
unshare -n bash -c 'exec sleep infinity' & target_pid=$!
for _ in $(seq 1 30); do
  [ -e "/proc/$client_pid/ns/net" ] && [ -e "/proc/$target_pid/ns/net" ] && break
  sleep 0.1
done

ip link add rclient type veth peer name client0
ip link set client0 netns "$client_pid"
ip addr add 172.21.0.1/29 dev rclient
ip link set rclient up
nsenter -t "$client_pid" -n ip link set lo up
nsenter -t "$client_pid" -n ip addr add 172.21.0.2/29 dev client0
nsenter -t "$client_pid" -n ip link set client0 up
nsenter -t "$client_pid" -n ip route add 172.22.0.0/24 via 172.21.0.1

ip link add rtarget type veth peer name target0
ip link set target0 netns "$target_pid"
ip addr add 172.22.0.1/24 dev rtarget
ip link set rtarget up
nsenter -t "$target_pid" -n ip link set lo up
nsenter -t "$target_pid" -n ip addr add 172.22.0.2/24 dev target0
nsenter -t "$target_pid" -n ip link set target0 up
nsenter -t "$target_pid" -n ip route add 172.21.0.0/29 via 172.22.0.1

nsenter -t "$target_pid" -n python3 -m http.server 8080 --bind 172.22.0.2 >/tmp/smaartex-egress-target.log 2>&1 & server_pids+=("$!")
python3 -m http.server 32000 --bind 172.21.0.1 >/tmp/smaartex-egress-host.log 2>&1 & server_pids+=("$!")
sleep 0.3

probe(){ nsenter -t "$client_pid" -n curl --connect-timeout 2 --max-time 4 --silent --output /dev/null --write-out '%{http_code}' "$1"; }
before_input=$(probe http://172.21.0.1:32000/)
before_forward=$(probe http://172.22.0.2:8080/)
[[ "$before_input" == 200 && "$before_forward" == 200 ]]
echo "PRE_POLICY input=$before_input forward=$before_forward"

SMAARTEX_PROXY_NET=172.21.0.0/29 SMAARTEX_PROXY_BRIDGE=rclient \
  SMAARTEX_EGRESS_GATE_DIR=/tmp/smaartex-egress-gate \
  SMAARTEX_FIREWALL_LOCK=/tmp/smaartex-egress-firewall.lock \
  /opt/smaartex-code/scripts/firewall.sh

if after_input=$(probe http://172.21.0.1:32000/); then
  echo "FAIL: proxy source reached host INPUT fixture (HTTP $after_input)" >&2; exit 1
else echo 'PASS: host INPUT denied proxy source'; fi
if after_forward=$(probe http://172.22.0.2:8080/); then
  echo "FAIL: proxy source reached private forwarded fixture (HTTP $after_forward)" >&2; exit 1
else echo 'PASS: forward destination deny blocked private target'; fi

printf 'FORWARD_DENY_COUNTERS '
iptables -nvL SMAARTEX-EGRESS | awk '/DROP/ {sum+=$1} END {print sum+0}'
