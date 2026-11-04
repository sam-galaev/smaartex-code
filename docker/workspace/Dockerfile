FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
ARG CODEX_VERSION=0.161.0
ARG CODEX_INTEGRITY
ARG GH_VERSION=2.102.0
ARG GH_SHA256=bb766f710eef8ede859c18578c72c327597cd4c8a85b06001b1f3843c6019386
ARG PLAYWRIGHT_VERSION=1.64.0
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv python3-pip git openssh-client bash curl jq ripgrep build-essential ca-certificates tini procps \
    && sed -i 's#http://deb.debian.org#https://deb.debian.org#g' /etc/apt/sources.list.d/debian.sources \
    && rm -rf /var/lib/apt/lists/* \
    && if [ -n "$CODEX_INTEGRITY" ]; then test "$(npm view @openai/codex@${CODEX_VERSION} dist.integrity)" = "$CODEX_INTEGRITY"; fi \
    && npm install --global @openai/codex@${CODEX_VERSION} pnpm@10.32.1 \
    && groupmod -n dev node && usermod -l dev -d /home/dev node && mkdir -p /home/dev /workspace /etc/codex \
    && chown -R 1000:1000 /home/dev /workspace
RUN curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" -o /tmp/gh.tar.gz \
    && printf '%s  %s\n' "$GH_SHA256" /tmp/gh.tar.gz | sha256sum --check --strict - \
    && tar -xzf /tmp/gh.tar.gz -C /tmp "gh_${GH_VERSION}_linux_amd64/bin/gh" \
    && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
    && rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_amd64" \
    && gh --version
RUN npm install --prefix /opt/smaartex-browser --no-save --omit=dev --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}" \
    && node /opt/smaartex-browser/node_modules/playwright/cli.js install-deps chromium \
    && PLAYWRIGHT_BROWSERS_PATH=/opt/smaartex-browser/browsers node /opt/smaartex-browser/node_modules/playwright/cli.js install chromium --only-shell
COPY docker/workspace/files.py /usr/local/lib/smaartex-files.py
COPY docker/workspace/policy/ /etc/codex/
COPY --chmod=0555 docker/workspace/browser.mjs /usr/local/bin/smaartex-browser
COPY docker/workspace/browser-capture.mjs /usr/local/bin/browser-capture.mjs
RUN mkdir -p /usr/local/lib/smaartex-browser
COPY docker/workspace/browser.mjs /usr/local/lib/smaartex-browser/browser.mjs
COPY docker/workspace/browser-capture.mjs /usr/local/lib/smaartex-browser/browser-capture.mjs
COPY --chmod=0555 services/browser-gateway/worker.mjs /usr/local/bin/smaartex-browser-worker
COPY --chmod=0555 docker/workspace/http-diagnostic.py /usr/local/bin/smaartex-http-diagnostic
COPY --chmod=0555 docker/workspace/workspace-packages.mjs /usr/local/bin/workspace-packages
RUN chmod 0555 /usr/local/lib/smaartex-files.py && chmod 0444 /etc/codex/*
ENV HOME=/home/dev CODEX_HOME=/home/dev/.codex GH_CONFIG_DIR=/home/dev/.config/gh GIT_CONFIG_GLOBAL=/home/dev/.git/gitconfig
ENV PLAYWRIGHT_MODULE=/opt/smaartex-browser/node_modules/playwright/index.mjs PLAYWRIGHT_BROWSERS_PATH=/opt/smaartex-browser/browsers
LABEL smaartex.capabilities="browser-packages-v1,browser-gateway-worker-v1"
USER 1000:1000
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
