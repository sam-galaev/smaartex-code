#!/bin/bash
# --prepare only arms a future check; this script never reboots the host.
set -euo pipefail
umask 077
exec python3 /opt/smaartex-code/scripts/verify-reboot-acceptance.py "$@"
