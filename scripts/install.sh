#!/bin/bash
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'Run as root'; exit 1; }
ROOT=/opt/smaartex-code
cd "$ROOT"
. /etc/os-release
[ "$ID" = ubuntu ] && [ "$VERSION_ID" = 26.04 ] && [ "$(uname -m)" = x86_64 ] || { echo 'Supported host: Ubuntu 26.04 amd64'; exit 1; }
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
apt-get update
apt-get install -y ca-certificates curl gnupg jq ufw fail2ban openssl python3 git ipset ripgrep
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
cat >/etc/apt/sources.list.d/docker.sources <<'APT'
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: resolute
Components: stable
Architectures: amd64
Signed-By: /etc/apt/keyrings/docker.asc
APT
apt-get update
apt-get install -y docker-ce=5:29.8.2-1~ubuntu.26.04~resolute docker-ce-cli=5:29.8.2-1~ubuntu.26.04~resolute containerd.io docker-buildx-plugin docker-compose-plugin
if ! command -v node >/dev/null || [ "$(node --version)" != v24.21.0 ]; then
 curl -fsSL https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.xz -o /tmp/node-v24.21.0-linux-x64.tar.xz
 curl -fsSL https://nodejs.org/dist/v24.21.0/SHASUMS256.txt -o /tmp/smaartex-node-shasums.txt
 (cd /tmp && grep ' node-v24.21.0-linux-x64.tar.xz$' smaartex-node-shasums.txt | sha256sum -c -)
 tar -xJf /tmp/node-v24.21.0-linux-x64.tar.xz -C /usr/local --strip-components=1
fi
npm ci
python3 scripts/provision-secrets.py
[ -f infra/.env ] || cp infra/.env.example infra/.env
chmod 600 infra/.env
install -d -m 0755 /etc/smaartex
touch /etc/smaartex/browser-gateway-enabled
scripts/firewall.sh
if [ ! -x vendor/codex ]; then
 mkdir -p vendor
 curl -fL https://github.com/openai/codex/releases/download/rust-v0.161.0/codex-x86_64-unknown-linux-musl.tar.gz -o /tmp/smaartex-codex.tar.gz
 tar -xzf /tmp/smaartex-codex.tar.gz -C vendor
 mv vendor/codex-x86_64-unknown-linux-musl vendor/codex
fi
printf '%s  %s\n' '9a820c17865fa825d04db416818679a9d63bd72e50835c396f496e5684626c9c' vendor/codex | sha256sum -c -
scripts/build-browser-gateway-images.sh
scripts/compose.sh build
scripts/compose.sh up -d
install -m 0644 infra/smaartex-firewall.service /etc/systemd/system/
install -m 0644 infra/smaartex-browser-firewall.service /etc/systemd/system/
install -m 0644 infra/smaartex-browser-prune.service infra/smaartex-browser-prune.timer /etc/systemd/system/
install -m 0644 infra/smaartex.service /etc/systemd/system/
install -m 0644 infra/smaartex-backup.service /etc/systemd/system/
install -m 0644 infra/smaartex-backup.timer /etc/systemd/system/
install -m 0644 infra/smaartex-verify-boot.service /etc/systemd/system/
install -m 0644 infra/smaartex-reboot-acceptance.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now smaartex-firewall.service smaartex-browser-firewall.service smaartex-browser-prune.timer smaartex.service smaartex-backup.timer
scripts/healthcheck.sh
scripts/verify-after-boot.sh --baseline
systemctl enable smaartex-verify-boot.service smaartex-reboot-acceptance.service
echo 'Create administrator: /opt/smaartex-code/scripts/create-admin.sh'

install -m 0644 infra/smaartex-codex-update.service infra/smaartex-codex-update.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now smaartex-codex-update.timer
