# syntax=docker/dockerfile:1
# Forge — production image.
# Multi-stage: build with development tools, prune to production dependencies,
# and copy the Next output plus git/ssh-keygen and Docker CLI into the runtime.

# ---------- Docker CLI ----------
FROM docker:29-cli AS docker-cli

# ---------- builder ----------
FROM node:22-slim AS builder
RUN corepack enable
ENV NODE_USE_ENV_PROXY=1
WORKDIR /app

# Workspace manifests first for install caching.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json turbo.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/git/package.json packages/git/package.json
COPY packages/jobs/package.json packages/jobs/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY packages/sandbox/package.json packages/sandbox/package.json
RUN --mount=type=secret,id=codex-proxy-cert,target=/run/forge-proxy-ca.pem,required=false \
  if [ -f /run/forge-proxy-ca.pem ]; then \
    export NODE_EXTRA_CA_CERTS=/run/forge-proxy-ca.pem npm_config_cafile=/run/forge-proxy-ca.pem; \
  fi; \
  pnpm install --frozen-lockfile

# Sources + build the Next.js output.
COPY . .
RUN pnpm --filter @forge/web exec next build \
  && rm -rf apps/web/.next/cache \
  && pnpm install --prod --frozen-lockfile --offline

# ---------- runtime ----------
FROM node:22-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
ENV NODE_ENV=production FORGE_PORT=3000 FORGE_SSH_PORT=2222 FORGE_STORAGE_ROOT=/data

# Prod dependency graph + the workspace sources.
COPY --from=builder /app ./

# Storage root for bare repos (mount a volume here).
RUN mkdir -p /data
VOLUME /data

EXPOSE 3000 2222
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e 'fetch(`http://localhost:${process.env.FORGE_PORT ?? 3000}/healthz`).then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))'

# Custom server: Next UI + git HTTP + SSH + hooks + worker in one process.
# Run tsx directly so startup works without Corepack or a network download.
WORKDIR /app/apps/web
CMD ["./node_modules/.bin/tsx", "src/server/server.ts"]
