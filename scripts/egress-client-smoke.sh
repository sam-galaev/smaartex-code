#!/bin/bash
set -euo pipefail

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo 'SMOKE: public HTTPS via curl'
curl --connect-timeout 4 --max-time 15 --fail --silent --show-error --output /dev/null https://example.com
echo 'PASS: curl public HTTPS'

opendota_ok=0
for attempt in 1 2 3; do
  if meta=$(curl --connect-timeout 4 --max-time 20 --silent --show-error --user-agent kuzya-analytics/1.0 --dump-header "$tmp/headers" --output "$tmp/body" --write-out '%{http_code}|%{content_type}' https://api.opendota.com/api/heroStats 2>"$tmp/curl-error"); then
    code=${meta%%|*}; content_type=${meta#*|}
    if [ "$code" = 200 ] && echo "$content_type" | grep -Eqi '^application/json([;[:space:]]|$)'; then
      if python3 -c "import json; data=json.load(open(\"$tmp/body\")); assert isinstance(data,list) and data" 2>/dev/null; then opendota_ok=1; break; fi
      echo "OpenDota smoke attempt $attempt returned invalid JSON" >&2
    elif [ "$code" = 403 ]; then
      echo 'OpenDota origin returned HTTP 403' >&2; break
    else
      echo "OpenDota smoke attempt $attempt returned HTTP $code or unexpected content type" >&2
    fi
  else
    curl_code=$?
    error_class=$(sed -nE 's/.*curl: \(([0-9]+)\).*/curl_exit_\1/p' "$tmp/curl-error" | head -n1)
    echo "OpenDota smoke attempt $attempt failed: ${error_class:-curl_exit_$curl_code}" >&2
  fi
  sleep 1
done
[ "$opendota_ok" = 1 ] || exit 1
echo 'PASS: curl OpenDota HTTP 200 application/json'

if ! python3 -c "import json,urllib.request; r=urllib.request.urlopen(urllib.request.Request(\"https://api.opendota.com/api/heroStats\",headers={\"User-Agent\":\"kuzya-analytics/1.0\"}),timeout=15); assert r.status==200 and \"application/json\" in r.headers.get(\"Content-Type\",\"\"); data=json.load(r); assert isinstance(data,list) and data" 2>/dev/null; then
  echo 'FAIL: Python urllib OpenDota status/content-type/JSON' >&2; exit 1
fi
echo 'PASS: Python OpenDota HTTP 200 application/json'

if ! node -e 'fetch("https://api.opendota.com/api/heroStats",{headers:{"user-agent":"kuzya-analytics/1.0"}}).then(async r=>{if(r.status!==200||!r.headers.get("content-type")?.includes("application/json")||!Array.isArray(await r.json()))process.exit(1)}).catch(()=>process.exit(2))'; then
  echo 'FAIL: Node fetch OpenDota status/content-type/JSON via env proxy' >&2; exit 1
fi
echo 'PASS: Node fetch OpenDota HTTP 200 application/json'

if curl --connect-timeout 2 --max-time 3 --noproxy '*' --fail --silent https://example.com >/dev/null 2>&1; then
  echo 'FAIL: direct egress unexpectedly succeeded' >&2; exit 1
else
  direct_exit=$?; echo "PASS: direct egress denied (curl_exit=$direct_exit)"
fi

http_status=$(curl --max-time 5 --silent --output /dev/null --write-out '%{http_code}' http://example.com || true)
[ "$http_status" = 403 ] || { echo "FAIL: unlisted HTTP returned $http_status (expected 403)" >&2; exit 1; }
echo 'PASS: unlisted HTTP denied (HTTP 403)'

http_status=$(curl --max-time 5 --silent --output /dev/null --write-out '%{http_code}' http://169.254.169.254/latest/meta-data/ || true)
[ "$http_status" = 403 ] || { echo "FAIL: metadata HTTP returned $http_status (expected 403)" >&2; exit 1; }
echo 'PASS: metadata HTTP denied (HTTP 403)'

private_exit=0
private_result=$(curl --connect-timeout 4 --max-time 5 --insecure --silent --show-error --output /dev/null --write-out '%{http_connect}|%{http_code}' https://10.1.2.3/ 2>"$tmp/private-error") || private_exit=$?
private_connect=${private_result%%|*}; private_origin=${private_result#*|}
[ "$private_connect" = 403 ] || { echo "FAIL: private HTTPS CONNECT returned proxy=$private_connect origin=$private_origin curl_exit=$private_exit (expected proxy 403)" >&2; sed -E 's#https?://[^[:space:]]+#<url>#g' "$tmp/private-error" >&2; exit 1; }
echo "PASS: private HTTPS CONNECT denied (proxy=$private_connect origin=$private_origin curl_exit=$private_exit)"

nonstandard_exit=0
nonstandard_result=$(curl --connect-timeout 4 --max-time 5 --insecure --silent --show-error --output /dev/null --write-out '%{http_connect}|%{http_code}' https://example.com:8443/ 2>"$tmp/nonstandard-error") || nonstandard_exit=$?
nonstandard_connect=${nonstandard_result%%|*}
[ "$nonstandard_connect" = 403 ] || { echo "FAIL: CONNECT to port 8443 returned proxy=$nonstandard_connect curl_exit=$nonstandard_exit (expected proxy 403)" >&2; exit 1; }
echo "PASS: non-443 CONNECT denied (proxy=$nonstandard_connect curl_exit=$nonstandard_exit)"
