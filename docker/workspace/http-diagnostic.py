#!/usr/bin/env python3
"""Report safe HTTP response metadata while using the managed egress proxy."""
import ipaddress
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

PROXY = "http://smaartex-egress:3128"
MAX_REDIRECTS = 8


def checked_url(value):
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("expected an HTTP(S) URL without credentials")
    host = parsed.hostname.rstrip(".").lower()
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")) or "." not in host:
        raise ValueError("local and single-label destinations are not allowed")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if not address.is_global:
            raise ValueError("non-public IP destinations are not allowed")
    return parsed, host


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def proxy_opener():
    # Check the fixed managed proxy explicitly; never fall back to direct access.
    configured = next((os.environ.get(key) for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy") if os.environ.get(key)), None)
    if configured != PROXY:
        raise ValueError("managed workspace proxy is missing or has been overridden")
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": PROXY, "https": PROXY}), NoRedirect()
    )


def diagnose(value, opener=None):
    parsed, original_host = checked_url(value)
    opener = opener or proxy_opener()
    redirects = []
    current = urllib.parse.urlunsplit(parsed)
    for _ in range(MAX_REDIRECTS + 1):
        request = urllib.request.Request(current, headers={"User-Agent": "smaartex-http-diagnostic/1"}, method="GET")
        try:
            response = opener.open(request, timeout=12)
            status, headers = response.status, response.headers
        except urllib.error.HTTPError as error:
            status, headers, response = error.code, error.headers, error
        except Exception as error:  # Do not serialize exception text; it can contain URLs.
            reason = getattr(error, "reason", None)
            name = type(reason).__name__ if reason is not None else type(error).__name__
            return {"hostname": original_host, "status": None, "content_type": None,
                    "redirect_hosts": redirects, "error_class": name}
        try:
            location = headers.get("Location") if 300 <= status < 400 else None
            if location:
                next_url = urllib.parse.urljoin(current, location)
                try:
                    _, next_host = checked_url(next_url)
                except ValueError:
                    return {"hostname": original_host, "status": status,
                            "content_type": headers.get("Content-Type", "").split(";", 1)[0].strip() or None,
                            "redirect_hosts": redirects, "error_class": "BlockedRedirect"}
                redirects.append(next_host)
                if len(redirects) > MAX_REDIRECTS:
                    return {"hostname": original_host, "status": status, "content_type": None,
                            "redirect_hosts": redirects, "error_class": "RedirectLimit"}
                current = next_url
                continue
            return {"hostname": original_host, "status": status,
                    "content_type": headers.get("Content-Type", "").split(";", 1)[0].strip() or None,
                    "redirect_hosts": redirects, "error_class": None}
        finally:
            response.close()
    return {"hostname": original_host, "status": None, "content_type": None,
            "redirect_hosts": redirects, "error_class": "RedirectLimit"}


def main(argv):
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print("Usage: smaartex-http-diagnostic https://public-host/path")
        return 0 if len(argv) == 2 else 2
    try:
        result = diagnose(argv[1])
    except ValueError as error:
        # The error message is intentionally static and never includes the URL.
        result = {"hostname": None, "status": None, "content_type": None,
                  "redirect_hosts": [], "error_class": "InvalidRequest"}
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
