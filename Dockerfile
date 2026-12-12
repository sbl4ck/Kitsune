FROM node:24.22.1-alpine AS base

# 1. Install dependencies only when needed
FROM base AS deps
# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat git

WORKDIR /app

# Install exactly what the lockfile pins (reproducible, faster than npm install)
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 2. Rebuild the source code only when needed
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NODE_ENV=production

# NEXT_PUBLIC_* values are inlined into the browser bundle at build time, so they
# must be provided here (docker compose passes them as build args). Empty ones are
# unset so a .env file in the build context, or the app defaults, still apply.
ARG NEXT_PUBLIC_POCKETBASE_URL
ARG NEXT_PUBLIC_LOCAL_PROXY_URL
ARG NEXT_PUBLIC_COMPANION_RELEASE_URL
ARG DOMAIN_URL

RUN set -e; \
  for v in NEXT_PUBLIC_POCKETBASE_URL NEXT_PUBLIC_LOCAL_PROXY_URL NEXT_PUBLIC_COMPANION_RELEASE_URL DOMAIN_URL; do \
    if [ -z "$(printenv "$v" || true)" ]; then unset "$v"; fi; \
  done; \
  npm run build

# 3. Production image, copy all the files and run next
FROM base AS runner
WORKDIR /app

RUN apk add --no-cache curl

LABEL org.opencontainers.image.title="Kitsune" \
  org.opencontainers.image.source="https://github.com/dovakiin0/Kitsune.git" \
  org.opencontainers.image.vendor="kitsunee.moe"

RUN addgroup -g 1001 -S nodejs
RUN adduser -S nextjs -u 1001

COPY --from=builder /app/public ./public

# Kitsune TV APK, served at /tv (download page) and /apk (direct download).
COPY --from=builder /app/tv ./tv

COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone/ ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static/ ./.next/static/

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

CMD ["node", "server.js"]
