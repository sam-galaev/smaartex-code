#!/bin/bash
set -euo pipefail
umask 077
ROOT=/opt/smaartex-code
DATA=/srv/smaartex-code
exec 9>"$DATA/backups/.backup.lock"
flock -n 9 || { echo 'Backup or restore already active'; exit 1; }
DAILY=0
case "${1:-}" in
 --daily) DAILY=1 ;;
 '') ;;
 *) echo "Usage: $0 [--daily]"; exit 2 ;;
esac
python3 "$ROOT/scripts/backup-maintenance.py" preflight
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
PARTIAL="$DATA/backups/$STAMP.tar.gpg.partial"
STAGE=$(mktemp -d "$DATA/backups/.stage.XXXXXXXX")
WAS_RUNNING=$(docker ps -q --filter label=smaartex.workspace)
cleanup() {
 if [ -f "$PARTIAL" ]; then rm -f -- "$PARTIAL"; fi
 "$ROOT/scripts/compose.sh" start control-plane auth-broker workspace-manager preview-gateway >/dev/null || true
 if [ -n "$WAS_RUNNING" ]; then docker start $WAS_RUNNING >/dev/null || true; fi
 if [ -d "$STAGE" ]; then python3 - "$STAGE" <<'PY'
import shutil,sys
shutil.rmtree(sys.argv[1])
PY
 fi
}
trap cleanup EXIT
"$ROOT/scripts/compose.sh" stop control-plane auth-broker workspace-manager preview-gateway >/dev/null
if [ -n "$WAS_RUNNING" ]; then docker stop -t 30 $WAS_RUNNING >/dev/null; fi
"$ROOT/scripts/compose.sh" exec -T postgres pg_dump -U smaartex-code -d smaartex-code -Fc > "$STAGE/database.dump"
TLS_PATHS=()
if [ -d "$DATA/caddy" ]; then TLS_PATHS+=(srv/smaartex-code/caddy); fi
tar --exclude='opt/smaartex-code/node_modules' --exclude='opt/smaartex-code/*/node_modules' --exclude='opt/smaartex-code/apps/web/.next' --exclude='opt/smaartex-code/vendor' --exclude='opt/smaartex-code/.git' --exclude='opt/smaartex-code/test-results' -C "$STAGE" -cf - database.dump -C / srv/smaartex-code/workspaces srv/smaartex-code/users srv/smaartex-code/manager srv/smaartex-code/secrets/app srv/smaartex-code/secrets/openai opt/smaartex-code "${TLS_PATHS[@]}" | gpg --batch --yes --pinentry-mode loopback --passphrase-file "$DATA/secrets/app/backup_key" --symmetric --cipher-algo AES256 --output "$PARTIAL"
mv -- "$PARTIAL" "$DATA/backups/$STAMP.tar.gpg"
sha256sum "$DATA/backups/$STAMP.tar.gpg" > "$DATA/backups/$STAMP.sha256"
echo "Encrypted backup: $DATA/backups/$STAMP.tar.gpg"
if [ "$DAILY" = 1 ]; then
 touch "$DATA/backups/$STAMP.daily"
 # Restart services before potentially lengthy checksum verification.
 cleanup
 trap - EXIT
 python3 "$ROOT/scripts/backup-maintenance.py" prune
fi
