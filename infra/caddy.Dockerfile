FROM caddy:2.11.7-builder-alpine@sha256:d995bae802dc640e494ee7c8dfb95717b95daa8ec5f6bf4dd294b78f6e995c4f AS builder
ENV GOMAXPROCS=2
RUN xcaddy build v2.11.7 --with github.com/caddy-dns/cloudflare@a8737d095ad5a48ca031cea6ab704057dbc2d250

FROM caddy:2.11.7-alpine@sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
COPY caddy-public-entrypoint.sh /usr/local/bin/caddy-public-entrypoint
ENTRYPOINT ["/bin/sh", "/usr/local/bin/caddy-public-entrypoint"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
