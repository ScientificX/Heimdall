# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS base
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json* ./
RUN --mount=type=cache,target=/root/.npm npm ci --prefer-offline --no-audit --no-fund

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV DOCKER_BUILD="1"
RUN --mount=type=cache,target=/app/.next/cache NODE_OPTIONS="--no-warnings" npm run build

FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
ENV HOME=/tmp
ENV NODE_OPTIONS="--no-warnings"
WORKDIR /app

COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

RUN mkdir -p /app/data /app/.next/cache \
  && chown 1000:1000 /app/data \
  && chmod 1777 /app/.next/cache

EXPOSE 3000
VOLUME ["/app/data"]
# Default to built-in `node` UID/GID 1000; Ansible overrides via `user:` to match host `deploy`.
USER 1000:1000
CMD ["node", "server.js"]
