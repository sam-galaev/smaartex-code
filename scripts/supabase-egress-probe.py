#!/usr/bin/env python3
"""Check proxy policy and PostgreSQL TLS without sending credentials."""
import argparse
import socket
import ssl
import struct

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--proxy-port', type=int, default=3128)
parser.add_argument('--expect-denied', action='store_true')
parser.add_argument('--ca-file', help='Optional Supabase CA certificate for a verified TLS handshake')
args = parser.parse_args()
host = 'aws-0-eu-west-1.pooler.supabase.com'


def connect(destination, port):
    sock = socket.create_connection(('smaartex-egress', args.proxy_port), timeout=8)
    request = f'CONNECT {destination}:{port} HTTP/1.1\r\nHost: {destination}:{port}\r\n\r\n'
    sock.sendall(request.encode('ascii'))
    header = bytearray()
    while not header.endswith(b'\r\n\r\n'):
        chunk = sock.recv(1)
        if not chunk or len(header) > 16384:
            sock.close()
            raise RuntimeError('Invalid proxy response')
        header.extend(chunk)
    return sock, int(header.split(b' ', 2)[1])


for port in (5432, 6543):
    sock, status = connect(host, port)
    with sock:
        assert status == (403 if args.expect_denied else 200), (port, status)
        if not args.expect_denied:
            sock.sendall(struct.pack('!II', 8, 80877103))  # PostgreSQL SSLRequest
            assert sock.recv(1) == b'S', 'Pooler declined PostgreSQL TLS'
            if args.ca_file:
                with ssl.create_default_context(cafile=args.ca_file).wrap_socket(sock, server_hostname=host) as tls:
                    print(f'{host}:{port} CONNECT={status} {tls.version()} certificate=verified')
            else:
                print(f'{host}:{port} CONNECT={status} PostgreSQL SSLRequest=accepted credentials=not-sent')
        else:
            print(f'{host}:{port} CONNECT={status} expected=denied')

for destination, port in [
    ('github.com', 5432), ('aws-0-eu-west-2.pooler.supabase.com', 6543),
    ('34.241.16.247', 5432), ('127.0.0.1', 5432),
    ('169.254.169.254', 6543), (host, 5433), (host, 22),
]:
    sock, status = connect(destination, port)
    sock.close()
    assert status == 403, (destination, port, status)
print('PASS: unrelated hosts, IP literals, private/metadata destinations and ports denied')
sock, status = connect('github.com', 443)
sock.close()
assert status == 200, status
print('PASS: existing public HTTPS CONNECT works')
