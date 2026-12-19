FROM node:24.21.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY apps/control-plane/package.json apps/control-plane/package.json
COPY apps/web/package.json apps/web/package.json
COPY services/workspace-manager/package.json services/workspace-manager/package.json
COPY services/preview-gateway/package.json services/preview-gateway/package.json
RUN npm ci --omit=dev --workspace=@smaartex/control-plane --workspace=@smaartex/workspace-manager --include-workspace-root
COPY apps/control-plane apps/control-plane
COPY services/workspace-manager services/workspace-manager
COPY packages packages
COPY scripts/admin-user.ts scripts/admin-user.ts
COPY exam/docker-fixture.mjs exam/docker-fixture.mjs
COPY exam/seed.mjs exam/seed.mjs
