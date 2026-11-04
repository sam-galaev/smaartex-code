FROM debian:bookworm-slim@sha256:7c7b2c966bc9ee8cedfeef67e0e279108992c77681fa595db4a9d65c06ccc587
RUN apt-get update && apt-get install -y --no-install-recommends iptables ipset iproute2 util-linux python3 curl jq && rm -rf /var/lib/apt/lists/*
COPY tests/firewall-harness/docker-stub.sh /usr/local/bin/docker
COPY tests/firewall-harness/ufw-stub.sh /usr/local/bin/ufw
RUN chmod 755 /usr/local/bin/docker /usr/local/bin/ufw
CMD ["sleep","infinity"]
