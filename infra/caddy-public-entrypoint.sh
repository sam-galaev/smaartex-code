#!/bin/sh
set -eu
# Keep the credential out of Compose interpolation, image layers and command arguments.
CF_API_TOKEN=$(cat /run/secrets/cloudflare_api_token)
if ! printf '%s' "$CF_API_TOKEN" | LC_ALL=C grep -Eq '^([A-Za-z0-9_-]{35,50}|cf(ut|at)_[A-Za-z0-9_-]{32,255}[A-Za-z0-9_-]?)$'; then
  echo 'Invalid Cloudflare DNS token format in Docker secret' >&2
  exit 1
fi
export CF_API_TOKEN
exec "$@"
