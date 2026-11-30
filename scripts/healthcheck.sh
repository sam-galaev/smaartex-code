#!/bin/bash
set -euo pipefail
cd /opt/smaartex-code
scripts/compose.sh ps
curl --fail --silent http://127.0.0.1:8080/healthz
printf '\n'
if ss -lnt | awk 'NR>1 {print $4}' | rg -q '^(0\.0\.0\.0|\[::\]):(8080|8081|1455|3000|3001|3002|3003|5432|8082|8083|2375|2376)$'; then
 echo 'FAIL: private service publicly bound'; exit 1
fi
scripts/compose.sh exec -T control-plane node --import tsx -e 'fetch("http://workspace-manager:3002/health",{headers:{authorization:"Bearer "+require("fs").readFileSync("/run/secrets/manager_key","utf8").trim()}}).then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)})'
if [ -e /etc/smaartex/browser-gateway-enabled ]; then
 scripts/compose.sh exec -T browser-controller node -e '
   fetch("http://127.0.0.1:3003/healthz", {signal: AbortSignal.timeout(3000)})
     .then(async response => {
       if (!response.ok || !(await response.json()).browser_service_available) throw Error("unavailable");
       console.log("Browser controller ready");
     })
     .catch(() => { console.error("FAIL: browser controller unavailable"); process.exitCode = 1; });
 '
fi
