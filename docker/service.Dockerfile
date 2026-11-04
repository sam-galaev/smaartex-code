FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates curl tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/control-plane/package.json apps/control-plane/package.json
COPY apps/web/package.json apps/web/package.json
COPY services/workspace-manager/package.json services/workspace-manager/package.json
COPY services/preview-gateway/package.json services/preview-gateway/package.json
RUN npm ci --omit=dev --ignore-scripts=false --workspace=@smaartex/control-plane --workspace=@smaartex/workspace-manager --workspace=@smaartex/preview-gateway --include-workspace-root
COPY apps/control-plane apps/control-plane
COPY packages packages
COPY infra/browser-gateway-network.json infra/browser-firewall-revision infra/egress-policy-revision infra/
COPY services services
COPY scripts scripts
COPY --chmod=0555 vendor/codex vendor/codex
ENV NODE_ENV=production
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["node","--import","tsx","apps/control-plane/src/index.ts"]
