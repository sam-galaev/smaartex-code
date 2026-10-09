#!/bin/bash
set -euo pipefail
umask 077
[ "$#" -ge 1 ] || { echo "Usage: $0 BACKUP.tar.gpg [--verify-only]"; exit 2; }
ROOT=/opt/smaartex-code
DATA=/srv/smaartex-code
ARCHIVE=$(realpath "$1")
exec 9>"$DATA/backups/.backup.lock"
flock -n 9 || { echo 'Backup or restore already active'; exit 1; }
STAGE=$(mktemp -d "$DATA/backups/.restore.XXXXXXXX")
trap 'python3 -c "import shutil,sys;shutil.rmtree(sys.argv[1])" "$STAGE"' EXIT
gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$DATA/secrets/app/backup_key" --decrypt "$ARCHIVE" > "$STAGE/backup.tar"
python3 "$ROOT/scripts/extract-backup.py" "$STAGE"
if [ "${2:-}" = --verify-only ]; then
 "$ROOT/scripts/compose.sh" exec -T postgres createdb -U smaartex-code smaartex_restore_verify
 trap '"$ROOT/scripts/compose.sh" exec -T postgres dropdb --if-exists -U smaartex-code smaartex_restore_verify >/dev/null; python3 -c "import shutil,sys;shutil.rmtree(sys.argv[1])" "$STAGE"' EXIT
 "$ROOT/scripts/compose.sh" exec -T postgres pg_restore -U smaartex-code -d smaartex_restore_verify --no-owner --no-acl < "$STAGE/payload/database.dump"
 "$ROOT/scripts/compose.sh" exec -T postgres psql -U smaartex-code -d smaartex_restore_verify -Atc 'SELECT count(*) FROM workspaces;'
 echo 'Database restore verified in isolated temporary database. Live state unchanged.'
 exit 0
fi
printf 'Type RESTORE to replace platform state (current state will be retained in a dated recovery directory): '
read -r ANSWER
[ "$ANSWER" = RESTORE ] || exit 1
"$ROOT/scripts/compose.sh" stop control-plane auth-broker workspace-manager preview-gateway web caddy
IDS=$(docker ps -aq --filter label=smaartex.workspace)
if [ -n "$IDS" ]; then docker stop $IDS >/dev/null; docker rm $IDS >/dev/null; fi
RECOVERY="$DATA/backups/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir "$RECOVERY"
"$ROOT/scripts/compose.sh" exec -T postgres pg_dump -U smaartex-code -d smaartex-code -Fc > "$RECOVERY/database.dump"
for sub in workspaces users manager; do mv "$DATA/$sub" "$RECOVERY/$sub"; cp -a "$STAGE/payload/srv/smaartex-code/$sub" "$DATA/$sub"; done
# Restore current cryptographic keys and config; old rotating OAuth tokens are deliberately not reactivated.
cp -a "$STAGE/payload/srv/smaartex-code/secrets" "$RECOVERY/restored-secrets"
cp -a "$STAGE/payload/opt/smaartex-code/infra/.env" "$ROOT/infra/.env"
# Older archives can carry previous database labels. Keep the current deployment's canonical names.
python3 - "$ROOT/infra/.env" <<'ENVFIX'
import pathlib,sys
p=pathlib.Path(sys.argv[1]);lines=p.read_text().splitlines()
for key in ['POSTGRES_DB','POSTGRES_USER']:
 lines=[line for line in lines if not line.startswith(key+'=')]
 lines.append(key+'=smaartex-code')
p.write_text('\n'.join(lines)+'\n');p.chmod(0o600)
ENVFIX
cp -a "$STAGE/payload/opt/smaartex-code/infra/Caddyfile" "$ROOT/infra/Caddyfile"
for config in Caddyfile.public compose.public.yaml; do
 if [ -f "$STAGE/payload/opt/smaartex-code/infra/$config" ]; then
  cp -a "$STAGE/payload/opt/smaartex-code/infra/$config" "$ROOT/infra/$config"
 fi
done
if [ -d "$STAGE/payload/srv/smaartex-code/caddy" ]; then
 if [ -d "$DATA/caddy" ]; then mv "$DATA/caddy" "$RECOVERY/caddy"; fi
 cp -a "$STAGE/payload/srv/smaartex-code/caddy" "$DATA/caddy"
fi
"$ROOT/scripts/compose.sh" exec -T postgres dropdb -U smaartex-code smaartex-code
"$ROOT/scripts/compose.sh" exec -T postgres createdb -U smaartex-code smaartex-code
"$ROOT/scripts/compose.sh" exec -T postgres pg_restore -U smaartex-code -d smaartex-code --no-owner --no-acl < "$STAGE/payload/database.dump"
chown -hR 1000:1000 "$DATA/workspaces" "$DATA/users"
python3 "$ROOT/scripts/provision-secrets.py"
"$ROOT/scripts/firewall.sh"
"$ROOT/scripts/compose.sh" up -d
"$ROOT/scripts/compose.sh" exec -T control-plane node --import tsx -e 'import("./packages/db/index.ts").then(async({pool})=>{await pool.query("DELETE FROM user_sessions");await pool.query("DELETE FROM preview_tickets");await pool.end()})'
echo 'Restored. Review workspace status and reconnect ChatGPT when required. Previous state remains protected in backups/pre-restore-*.'
