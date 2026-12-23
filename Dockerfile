# Payoff Lab: static app + tiny zero-dependency Node server (market data + AI tutor proxy).
ARG NODE_IMAGE=node:22-alpine
ARG CF_IMAGE=cloudflare/cloudflared:2026.7.0

# The official cloudflared image is distroless; all we need is its static binary, which the app starts itself when a tunnel token is set.
FROM ${CF_IMAGE} AS cloudflared

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY scripts ./scripts
COPY src ./src
COPY static ./static
RUN node scripts/build.mjs

FROM ${NODE_IMAGE}
ARG APP_VERSION=1.0.0
LABEL org.opencontainers.image.title="Payoff Lab" \
      org.opencontainers.image.description="Open-source options-trading education app with a paper-trading simulator" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${APP_VERSION}"
ENV NODE_ENV=production PORT=8080 CACHE_DIR=/data/cache LISTEN_HOST=* APP_VERSION=${APP_VERSION}
WORKDIR /app
COPY --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/cloudflared
COPY --chown=node:node server ./server
COPY --chown=node:node --from=build /app/public ./public
RUN mkdir -p /data/cache && chown -R node:node /data
USER node
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "server/healthcheck.mjs"]
CMD ["node", "server/server.mjs"]
