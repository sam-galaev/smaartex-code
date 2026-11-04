#!/usr/bin/env python3
"""Connect OpenSSH to the Railway relay through the managed egress proxy."""
import os
import select
import socket
import sys


def main():
    if sys.argv[1:] != ["ssh.railway.com", "22"]:
        raise ValueError("Only ssh.railway.com:22 is supported")
    with socket.create_connection(("smaartex-egress", 3128), timeout=15) as relay:
        relay.sendall(b"CONNECT ssh.railway.com:22 HTTP/1.1\r\nHost: ssh.railway.com:22\r\n\r\n")
        headers = bytearray()
        while not headers.endswith(b"\r\n\r\n"):
            byte = relay.recv(1)
            if not byte or len(headers) >= 16384:
                raise ConnectionError("Invalid proxy response")
            headers.extend(byte)
        status = bytes(headers).split(b"\r\n", 1)[0].split()
        if len(status) < 2 or status[1] != b"200":
            raise ConnectionError("Proxy rejected Railway SSH tunnel")
        relay.settimeout(None)
        sources = [relay, sys.stdin.buffer]
        while True:
            readable, _, _ = select.select(sources, [], [])
            for source in readable:
                if source is relay:
                    data = relay.recv(65536)
                    if not data:
                        return
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()
                else:
                    data = os.read(sys.stdin.fileno(), 65536)
                    if data:
                        relay.sendall(data)
                    else:
                        sources.remove(sys.stdin.buffer)
                        relay.shutdown(socket.SHUT_WR)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        print(f"Railway SSH proxy: {error}", file=sys.stderr)
        sys.exit(1)
