#!/usr/bin/env bash
set -euo pipefail

# Build and run a disposable network-policy lab. Docker receives no host network
# or mounts; all interfaces, routes, namespaces, and firewall changes live in
# this container's private network namespace.
ROOT=${SMAARTEX_ROOT:-/opt/smaartex-code}

if [[ "${SMAARTEX_NETWORK_HARNESS_INNER:-}" == 1 ]]; then
  worker_pid=''
  proxy_pid=''
  private_pid=''
  public_pid=''
  servers=()
  cleanup_inner(){
    for pid in "${servers[@]}"; do kill "$pid" 2>/dev/null || true; done
    for pid in "$worker_pid" "$proxy_pid" "$private_pid" "$public_pid"; do
      [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true
    done
  }
  trap cleanup_inner EXIT

  # Docker discovery is stubbed at the CLI boundary. Packet paths below still
  # use the real bridge, veths, namespaces, conntrack, and iptables rules.
  fakebin=/tmp/browser-docker-bin
  mkdir -p "$fakebin"
  cat >"$fakebin/docker" <<'DOCKER_STUB'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >>/tmp/browser-docker-commands
case "$1 ${2:-}" in
  'network inspect')
    [[ "${3:-}" == smaartex-browser-jobs && -e /tmp/browser-network-created ]] || exit 1
    cat <<'JSON'
{"Name":"smaartex-browser-jobs","Driver":"bridge","Internal":true,"EnableIPv6":false,"IPAM":{"Config":[{"Subnet":"172.22.0.0/24"}]},"Options":{"com.docker.network.bridge.name":"br-sma-browser"},"Labels":{"smaartex.browser":"jobs"}}
JSON
    ;;
  'network create')
    [[ "$*" == 'network create --driver bridge --internal --ipv6=false --opt com.docker.network.bridge.name=br-sma-browser --subnet 172.22.0.0/24 --label smaartex.browser=jobs smaartex-browser-jobs' ]]
    touch /tmp/browser-network-created
    ;;
  'network connect')
    [[ "$*" == 'network connect --ip 172.22.0.2 --alias smaartex-egress smaartex-browser-jobs smaartex-egress' ]]
    touch /tmp/browser-proxy-connected
    ;;
  'inspect smaartex-egress')
    if [[ -e /tmp/browser-proxy-connected ]]; then
      cat <<'JSON'
[{"Name":"/smaartex-egress","State":{"Running":true},"Config":{"Labels":{"com.docker.compose.service":"egress"}},"NetworkSettings":{"Networks":{"smaartex-browser-jobs":{"IPAddress":"172.22.0.2","Aliases":["smaartex-egress"]}}}}]
JSON
    else
      cat <<'JSON'
[{"Name":"/smaartex-egress","State":{"Running":true},"Config":{"Labels":{"com.docker.compose.service":"egress"}},"NetworkSettings":{"Networks":{}}}]
JSON
    fi
    ;;
  *) echo "Unexpected Docker CLI request in isolated packet test: $*" >&2; exit 99;;
esac
DOCKER_STUB
  chmod 755 "$fakebin/docker"
  : >/tmp/browser-docker-commands

  for tool in ip iptables iptables-restore ip6tables ip6tables-restore ipset unshare nsenter curl jq; do
    command -v "$tool" >/dev/null || { echo "Missing isolated test tool: $tool" >&2; exit 2; }
  done
  [[ "$(cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || printf 0)" == 1 ]] || {
    echo 'SKIP: this kernel does not expose bridge IPv4 netfilter in the disposable container' >&2; exit 77;
  }
  [[ "$(cat /proc/sys/net/bridge/bridge-nf-call-ip6tables 2>/dev/null || printf 0)" == 1 ]] || {
    echo 'SKIP: this kernel does not expose bridge IPv6 netfilter in the disposable container' >&2; exit 77;
  }

  iptables -N DOCKER-USER
  iptables -I FORWARD 1 -j DOCKER-USER
  ip6tables -N DOCKER-USER
  ip6tables -I FORWARD 1 -j DOCKER-USER
  iptables -P INPUT ACCEPT
  iptables -P FORWARD ACCEPT
  ip6tables -P INPUT ACCEPT
  ip6tables -P FORWARD ACCEPT
  [[ "$(cat /proc/sys/net/ipv4/ip_forward)" == 1 ]] || {
    echo 'SKIP: Docker did not enable IPv4 forwarding in its isolated network namespace' >&2; exit 77;
  }
  ip link add br-sma-browser type bridge
  ip addr add 172.22.0.1/24 dev br-sma-browser
  ip -6 addr add fd22:22::1/64 dev br-sma-browser
  ip link set br-sma-browser up

  for role in worker proxy private public; do
    unshare -n -- sleep infinity &
    case "$role" in worker) worker_pid=$!;; proxy) proxy_pid=$!;; private) private_pid=$!;; public) public_pid=$!;; esac
  done
  for pid in "$worker_pid" "$proxy_pid" "$private_pid" "$public_pid"; do
    for _ in $(seq 1 50); do [[ -e "/proc/$pid/ns/net" ]] && break; sleep 0.05; done
    [[ -e "/proc/$pid/ns/net" ]] || { echo "Failed creating $role network namespace" >&2; exit 1; }
  done
  for pid in "$worker_pid" "$proxy_pid" "$private_pid" "$public_pid"; do nsenter -t "$pid" -n ip link set lo up; done

  ip link add worker-host type veth peer name worker0
  ip link set worker0 netns "$worker_pid"
  ip link set worker-host master br-sma-browser
  ip link set worker-host up
  nsenter -t "$worker_pid" -n ip addr add 172.22.0.10/24 dev worker0
  nsenter -t "$worker_pid" -n ip -6 addr add fd22:22::10/64 dev worker0
  nsenter -t "$worker_pid" -n ip link set worker0 up
  nsenter -t "$worker_pid" -n ip route add default via 172.22.0.1

  ip link add proxy-host type veth peer name proxy0
  ip link set proxy0 netns "$proxy_pid"
  ip link set proxy-host master br-sma-browser
  ip link set proxy-host up
  nsenter -t "$proxy_pid" -n ip addr add 172.22.0.2/24 dev proxy0
  nsenter -t "$proxy_pid" -n ip link set proxy0 up
  nsenter -t "$proxy_pid" -n ip route add default via 172.22.0.1

  ip link add private-host type veth peer name private0
  ip link set private0 netns "$private_pid"
  ip addr add 192.168.44.1/24 dev private-host
  ip link set private-host up
  nsenter -t "$private_pid" -n ip addr add 192.168.44.2/24 dev private0
  nsenter -t "$private_pid" -n ip link set private0 up
  nsenter -t "$private_pid" -n ip route add default via 192.168.44.1

  ip link add public-host type veth peer name public0
  ip link set public0 netns "$public_pid"
  ip addr add 198.18.1.1/24 dev public-host
  ip link set public-host up
  nsenter -t "$public_pid" -n ip addr add 198.18.1.2/24 dev public0
  nsenter -t "$public_pid" -n ip link set public0 up
  nsenter -t "$public_pid" -n ip route add default via 198.18.1.1

  cat >/tmp/browser-proxy.py <<'PY'
import socket
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
s.bind(('172.22.0.2',3128)); s.listen(32)
while True:
    c,_=s.accept()
    try:
        c.recv(8192)
        c.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\nproxy-reply!')
    finally: c.close()
PY
  cat >/tmp/browser-http-fixture.py <<'PY'
import socket,sys
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
s.bind((sys.argv[1],int(sys.argv[2]))); s.listen(32)
while True:
    c,_=s.accept()
    try:
        c.recv(8192)
        c.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')
    finally: c.close()
PY
  python3 /tmp/browser-http-fixture.py 172.22.0.1 32000 >/tmp/browser-host.log 2>&1 & servers+=("$!")
  nsenter -t "$private_pid" -n python3 /tmp/browser-http-fixture.py 192.168.44.2 8080 >/tmp/browser-private.log 2>&1 & servers+=("$!")
  nsenter -t "$public_pid" -n python3 /tmp/browser-http-fixture.py 198.18.1.2 8080 >/tmp/browser-public.log 2>&1 & servers+=("$!")
  nsenter -t "$proxy_pid" -n python3 /tmp/browser-proxy.py >/tmp/browser-proxy.log 2>&1 & servers+=("$!")
  sleep 0.5

  probe(){ nsenter -t "$worker_pid" -n curl --connect-timeout 1 --max-time 3 --silent --show-error "$@"; }
  input_before=$(probe -o /dev/null -w '%{http_code}' http://172.22.0.1:32000/)
  private_before=$(probe -o /dev/null -w '%{http_code}' http://192.168.44.2:8080/) || {
    echo "Private fixture did not respond (input=$input_before, forwarding=$(cat /proc/sys/net/ipv4/ip_forward)); private server log:" >&2
    cat /tmp/browser-private.log >&2; ip -br addr >&2; nsenter -t "$private_pid" -n ip -br addr >&2
    ip route get 192.168.44.2 >&2; iptables -nvL FORWARD >&2; exit 1;
  }
  public_before=$(probe -o /dev/null -w '%{http_code}' http://198.18.1.2:8080/)
  [[ "$input_before" == 200 && "$private_before" == 200 && "$public_before" == 200 ]]
  echo 'PRE_POLICY input=200 private_forward=200 public_fixture=200'

  gate=/tmp/browser-gate
  mkdir -p "$gate" /etc/smaartex
  touch /etc/smaartex/browser-gateway-enabled
  boot=$(cat /proc/sys/kernel/random/boot_id)
  revision=$(cat /opt/smaartex-code/infra/egress-policy-revision)
  printf '%s %s\n' "$boot" "$revision" >"$gate/ready"
  ipset create smaartex-egress-aliases hash:ip
  env PATH="$fakebin:$PATH" SMAARTEX_ROOT=/opt/smaartex-code SMAARTEX_EGRESS_GATE_DIR="$gate" \
    SMAARTEX_BROWSER_FIREWALL_LOCK=/tmp/browser-firewall.lock \
    /opt/smaartex-code/scripts/browser-gateway-firewall.sh
  [[ "$(cat "$gate/browser-ready")" == "$(cat /proc/sys/kernel/random/boot_id) 1" ]]
  grep -Fxq 'network create --driver bridge --internal --ipv6=false --opt com.docker.network.bridge.name=br-sma-browser --subnet 172.22.0.0/24 --label smaartex.browser=jobs smaartex-browser-jobs' /tmp/browser-docker-commands
  grep -Fxq 'network connect --ip 172.22.0.2 --alias smaartex-egress smaartex-browser-jobs smaartex-egress' /tmp/browser-docker-commands

  denied(){
    local label=$1; shift
    if probe "$@" >/dev/null 2>&1; then echo "FAIL: $label was reachable" >&2; exit 1; fi
    echo "PASS: $label blocked"
  }
  denied host-input http://172.22.0.1:32000/
  denied private-forward http://192.168.44.2:8080/
  denied direct-public http://198.18.1.2:8080/
  [[ "$(probe -x http://172.22.0.2:3128 -o /dev/null -w '%{http_code}' http://browser-fixture.invalid/)" == 200 ]]
  echo 'PASS: worker-to-proxy HTTP request and reply completed'
  browser_chain=$(iptables -nvxL SMAARTEX-BROWSER)
  proxy_request_packets=$(awk '/dpt:3128/ {print $1}' <<<"$browser_chain")
  proxy_reply_packets=$(awk '/ctdir REPLY/ {print $1}' <<<"$browser_chain")
  (( ${proxy_request_packets:-0} > 0 && ${proxy_reply_packets:-0} > 0 )) || {
    echo "Proxy request/reply rules did not both pass packets (request=${proxy_request_packets:-0}, reply=${proxy_reply_packets:-0})" >&2; exit 1;
  }
  denied ipv6-host-input -g -6 --interface worker0 'http://[fd22:22::1]:32000/'
  browser_drops=$(iptables -nvxL SMAARTEX-BROWSER | awk '$0 ~ /DROP/ {sum += $1} END {print sum+0}')
  host_drops=$(iptables -nvxL SMAARTEX-BROWSER-HOST | awk '$0 ~ /DROP/ {sum += $1} END {print sum+0}')
  browser6_drops=$(ip6tables -nvxL SMAARTEX-BROWSER6 | awk '$0 ~ /DROP/ {sum += $1} END {print sum+0}')
  (( browser_drops > 0 && host_drops > 0 && browser6_drops > 0 )) || {
    echo "Expected actual DROP counter increments (forward=$browser_drops input=$host_drops ipv6=$browser6_drops)" >&2; exit 1;
  }
  echo "PACKET_COUNTERS proxy_request=$proxy_request_packets conntrack_reply=$proxy_reply_packets forward_drops=$browser_drops input_drops=$host_drops ipv6_drops=$browser6_drops"

  printf '%s %s\n' wrong-boot "$revision" >"$gate/ready"
  if env PATH="$fakebin:$PATH" SMAARTEX_ROOT=/opt/smaartex-code SMAARTEX_EGRESS_GATE_DIR="$gate" \
      SMAARTEX_BROWSER_FIREWALL_LOCK=/tmp/browser-firewall.lock \
      /opt/smaartex-code/scripts/browser-gateway-firewall.sh; then
    echo 'FAIL: firewall apply accepted a stale main-gate readiness marker' >&2; exit 1
  fi
  [[ ! -e "$gate/browser-ready" ]]
  denied readiness-failure-worker-to-proxy -x http://172.22.0.2:3128 http://browser-fixture.invalid/
  fail_closed=$(iptables -nvxL SMAARTEX-BROWSER-FAILCLOSED | awk '$0 ~ /DROP/ {sum += $1} END {print sum+0}')
  (( fail_closed > 0 )) || { echo 'FAIL: readiness failure did not count a fail-closed packet drop' >&2; exit 1; }
  echo "PASS: failed apply leaves readiness absent and traffic blocked (counter=$fail_closed)"
  exit 0
fi

IMAGE="smaartex-browser-network-test:${RANDOM}-$$"
CONTAINER="smaartex-browser-network-test-$$"
cleanup(){
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker image rm -f "$IMAGE" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker build --quiet -t "$IMAGE" -f - "$ROOT" <<'DOCKERFILE'
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      iptables ipset iproute2 util-linux python3 curl jq procps \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/browser-gateway-firewall.sh /opt/smaartex-code/scripts/browser-gateway-firewall.sh
COPY infra/browser-gateway-network.json /opt/smaartex-code/infra/browser-gateway-network.json
COPY infra/browser-firewall-revision /opt/smaartex-code/infra/browser-firewall-revision
COPY infra/egress-policy-revision /opt/smaartex-code/infra/egress-policy-revision
COPY tests/browser-gateway-network-isolated.sh /usr/local/bin/browser-network-test
RUN chmod 755 /usr/local/bin/browser-network-test
ENV SMAARTEX_NETWORK_HARNESS_INNER=1
CMD ["/usr/local/bin/browser-network-test"]
DOCKERFILE

docker run --name "$CONTAINER" --network none --cap-add NET_ADMIN --cap-add SYS_ADMIN \
  --sysctl net.ipv4.ip_forward=1 --sysctl net.ipv6.conf.all.forwarding=1 \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  --pids-limit 128 "$IMAGE"

exit 0

