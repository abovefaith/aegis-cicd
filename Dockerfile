# syntax=docker/dockerfile:1.7
#
# Multi-stage build: compile with dev dependencies, ship only production
# dependencies + compiled JS on a minimal, non-root runtime image.

ARG NODE_VERSION=24

# --- production dependencies only ---------------------------------------------
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# --- compile TypeScript ---------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- runtime --------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS runtime

# Patch OS packages, then remove the package managers: the app never needs them
# at runtime and they are the largest source of scanner findings.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* \
 && mkdir -p /data && chown node:node /data

WORKDIR /app
# Application files are owned by root and therefore read-only for the `node` user.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public

ARG GIT_SHA=unknown
ARG APP_VERSION=dev
ENV NODE_ENV=production \
    PORT=8080 \
    DATABASE_PATH=/data/aegis.db \
    GIT_SHA=${GIT_SHA} \
    APP_VERSION=${APP_VERSION}

LABEL org.opencontainers.image.title="aegis" \
      org.opencontainers.image.description="Deployment gate and audit ledger for GitHub Actions" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.licenses="MIT"

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1

CMD ["node", "dist/server.js"]
