# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# The build stage runs natively on the builder; only the runtime stage is per-platform.
# That holds while dist is pure JS, so the build fails on any native addon.
FROM --platform=$BUILDPLATFORM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN pnpm run build && mkdir /data
RUN if find dist -name '*.node' | grep .; then echo "native addon in dist" >&2; exit 1; fi

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
LABEL org.opencontainers.image.source=https://github.com/uinaf/gatewai
WORKDIR /app
COPY --from=build --chown=1000:1000 /app/package.json ./package.json
COPY --from=build --chown=1000:1000 /app/dist ./dist
COPY --from=build --chown=1000:1000 /app/src/host.ts ./src/host.ts
# Pre-owned so a fresh named volume inherits UID 1000; bind mounts must be chowned on the host.
COPY --from=build --chown=1000:1000 /data /data
ENV NODE_ENV=production \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning \
    HOST=0.0.0.0 \
    PORT=8080 \
    GATEWAI_DB_PATH=/data/console.sqlite
USER 1000:1000
VOLUME ["/data"]
EXPOSE 8080
CMD ["node", "src/host.ts"]
