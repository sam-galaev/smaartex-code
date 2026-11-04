#!/bin/sh
set -eu
while [ ! -r /run/smaartex-egress-gate/ready ]; do
  sleep 0.2
done
boot_id=$(cat /proc/sys/kernel/random/boot_id)
revision=$(cat /etc/smaartex-egress-policy-revision)
case "$revision" in ''|*[!0-9]*) echo 'invalid egress policy revision in image' >&2; exit 1;; esac
last_mismatch=''
while :; do
  ready_boot=''
  ready_revision=''
  read -r ready_boot ready_revision < /run/smaartex-egress-gate/ready || true
  if [ "$ready_boot" = "$boot_id" ] && [ "$ready_revision" = "$revision" ]; then
    break
  fi
  mismatch="$ready_boot $ready_revision"
  if [ "$mismatch" != "$last_mismatch" ]; then
    echo "egress gate mismatch expected_boot=$boot_id expected_revision=$revision actual_boot=${ready_boot:-missing} actual_revision=${ready_revision:-missing}" >&2
    last_mismatch=$mismatch
  fi
  sleep 0.2
done
exec squid -N -f /etc/squid/squid.conf
