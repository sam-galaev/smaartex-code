#!/usr/bin/env bash
set -euo pipefail

if (( $# < 2 || $# > 4 )); then
  echo "Usage: $0 WORKSPACE_IMAGE SECCOMP_PROFILE [WORKSPACE_NETWORK [PUBLIC_URL]]" >&2
  exit 2
fi

image=$1
seccomp_profile=$2
network=${3:-}
url=${4:-}
[[ -r "$seccomp_profile" ]] || { echo 'Seccomp profile is not readable' >&2; exit 2; }

runtime=(--rm --read-only --cap-drop=ALL --security-opt no-new-privileges
  --security-opt "seccomp=$seccomp_profile" --shm-size=512m
  --tmpfs /tmp:rw,nosuid,nodev,size=256m
  --user 1000:1000)

# This verifies Chromium launch with the exact non-root, read-only, seccomp,
# and shared-memory settings without relying on public network access.
docker run "${runtime[@]}" --network none "$image" smaartex-browser --smoke

if [[ -n "$network" || -n "$url" ]]; then
  [[ -n "$network" && -n "$url" ]] || { echo 'WORKSPACE_NETWORK and PUBLIC_URL must be supplied together' >&2; exit 2; }
  # The workspace network reaches public hosts only through the attached Squid
  # proxy. These fixed values mirror the managed runtime environment.
  docker run "${runtime[@]}" --network "$network" \
    --env HTTP_PROXY=http://smaartex-egress:3128 \
    --env HTTPS_PROXY=http://smaartex-egress:3128 \
    --env http_proxy=http://smaartex-egress:3128 \
    --env https_proxy=http://smaartex-egress:3128 \
    --env NO_PROXY=localhost,127.0.0.1,auth-broker \
    --env no_proxy=localhost,127.0.0.1,auth-broker \
    --env NODE_USE_ENV_PROXY=1 \
    "$image" smaartex-http-diagnostic "$url"
  docker run "${runtime[@]}" --network "$network" \
    --env HTTP_PROXY=http://smaartex-egress:3128 \
    --env HTTPS_PROXY=http://smaartex-egress:3128 \
    --env http_proxy=http://smaartex-egress:3128 \
    --env https_proxy=http://smaartex-egress:3128 \
    --env NO_PROXY=localhost,127.0.0.1,auth-broker \
    --env no_proxy=localhost,127.0.0.1,auth-broker \
    --env NODE_USE_ENV_PROXY=1 \
    "$image" smaartex-browser "$url"
fi

echo 'Browser runtime smoke passed.'
