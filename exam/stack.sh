#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p "${EXAM_STATE_DIR:-.exam-run}"
EXAM_STATE_DIR=$(cd "${EXAM_STATE_DIR:-.exam-run}" && pwd)
export EXAM_STATE_DIR
for secret in postgres_password manager_key broker_key password-a password-b; do
  if [[ ! -s "$EXAM_STATE_DIR/$secret" ]]; then
    openssl rand -hex 24 > "$EXAM_STATE_DIR/$secret"
  fi
done

if [[ ${1:-} == seed ]]; then
  for profile in a b; do
    password=$(<"$EXAM_STATE_DIR/password-$profile")
    printf '{"username":"exam-%s","password":"%s","role":"user"}\n' "$profile" "$password" |
      docker compose -f exam/compose.yaml exec -T control node --import tsx scripts/admin-user.ts
    printf '{"username":"exam-%s","password":"%s"}\n' "$profile" "$password" |
      docker compose -f exam/compose.yaml exec -T control node exam/seed.mjs
  done
else
  exec docker compose -f exam/compose.yaml "$@"
fi
