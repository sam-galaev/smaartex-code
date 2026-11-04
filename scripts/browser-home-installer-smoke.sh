#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${BROWSER_WORKER_IMAGE:-smaartex-workspace:0.161.0-browser-gateway-v1}
tmp=$(mktemp -d /tmp/smaartex-browser-home-smoke.XXXXXX)
cleanup(){ rm -rf "$tmp"; }
trap cleanup EXIT
mkdir -p "$tmp/home"
chown 1000:1000 "$tmp/home"
chmod 0700 "$tmp/home"
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({workspaceId:"12345678-1234-4234-8234-123456789abc",role:"shell",token:"a".repeat(64),clientSource:fs.readFileSync(process.argv[2],"utf8")}))' "$tmp/request.json" "$ROOT/services/browser-gateway/client.mjs"
cat "$tmp/request.json" | docker run --rm -i --network none --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true \
  --memory 128m --memory-swap 128m --pids-limit 32 --tmpfs /tmp:rw,nosuid,nodev,size=16m \
  --mount "type=bind,src=$tmp/home,dst=/home/dev" \
  --mount "type=bind,src=$ROOT/services/browser-gateway/home-installer.mjs,dst=/tmp/home-installer.mjs,readonly" \
  "$IMAGE" node /tmp/home-installer.mjs >/dev/null
node -e 'const fs=require("node:fs"),path=require("node:path");const root=process.argv[1],base=path.join(root,".smaartex-tools/browser/12345678-1234-4234-8234-123456789abc/shell");const config=JSON.parse(fs.readFileSync(path.join(base,"browser.json"),"utf8"));if(config.token!=="a".repeat(64)||config.role!=="shell")process.exit(1);const m=fs.statSync(path.join(base,"browser.json")).mode&0o777;if(m!==0o400)process.exit(2);if(!fs.readFileSync(path.join(root,".smaartex-tools/browser/README.md"),"utf8").includes("browser-client.mjs"))process.exit(3);' "$tmp/home"
echo 'PASS: managed client/token installed by UID1000 in read-only-root isolated container; no project or user startup files mounted.'
