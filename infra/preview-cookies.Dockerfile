ARG PREVIEW_BASE_IMAGE=smaartex-platform:public-runtime-20261009
FROM ${PREVIEW_BASE_IMAGE}
COPY services/preview-gateway/src/index.ts services/preview-gateway/src/cookies.ts /app/services/preview-gateway/src/
