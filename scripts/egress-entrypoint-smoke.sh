#!/bin/bash
set -euo pipefail
cd /opt/smaartex-code
image=${1:-smaartex-egress:1.0.1}
revision=$(cat infra/egress-policy-revision)
boot_id=$(cat /proc/sys/kernel/random/boot_id)
tmp=$(mktemp -d /tmp/smaartex-egress-entrypoint.XXXXXX)
chmod 755 "$tmp"
valid="$tmp/valid";wrong="$tmp/wrong";missing="$tmp/missing"
mkdir -m 755 "$valid" "$wrong" "$missing"
printf '%s %s\n' "$boot_id" "$revision" > "$valid/ready"
printf '%s %s\n' "$boot_id" "$((revision+1))" > "$wrong/ready"
chmod 644 "$valid/ready" "$wrong/ready"
prefix="smaartex-egress-gate-test-$$"
cleanup(){ docker rm -f "$prefix-valid" "$prefix-wrong" "$prefix-missing" >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT
start(){ docker run -d --name "$1" --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --tmpfs /tmp:size=64m,mode=1777 --tmpfs /var/log/squid:size=16m,mode=777 --tmpfs /var/spool/squid:size=16m,mode=777 --volume "$2:/run/smaartex-egress-gate:ro" "$image" >/dev/null; }
listening(){ docker exec "$1" sh -c 'awk '\''$2 ~ /:0C38$/ && $4=="0A" {ready=1} END {exit !ready}'\'' /proc/net/tcp /proc/net/tcp6' >/dev/null 2>&1; }
wait_listener(){
  for attempt in $(seq 1 20); do listening "$1" && return 0; sleep 0.25; done
  echo "entrypoint smoke: Squid did not listen for gate case $2" >&2
  docker logs --tail 12 "$1" 2>&1 | grep -E 'FATAL|ERROR|WARNING|egress gate mismatch' | sed -E 's#https?://[^[:space:]]+#<url>#g' | head -n 6 >&2 || true
  return 1
}
start "$prefix-valid" "$valid";wait_listener "$prefix-valid" valid
start "$prefix-wrong" "$wrong";sleep 1
if listening "$prefix-wrong"; then echo 'entrypoint smoke: wrong revision opened Squid' >&2;exit 1;fi
docker logs "$prefix-wrong" 2>&1 | grep -q "expected_revision=$revision actual_boot=$boot_id actual_revision=$((revision+1))" || { echo 'entrypoint smoke: wrong marker diagnostic missing' >&2;exit 1; }
start "$prefix-missing" "$missing";sleep 1
if listening "$prefix-missing"; then echo 'entrypoint smoke: missing marker opened Squid' >&2;exit 1;fi
echo 'PASS: valid current gate opened Squid; wrong and missing gates stayed closed'
