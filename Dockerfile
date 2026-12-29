# syntax=docker/dockerfile:1

# ── Build: the client with Vite, the server bundled into one file ─────────────
FROM docker.io/oven/bun:1.4-alpine AS build
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

# ── Run: just the Bun runtime and the two build outputs ───────────────────────
FROM docker.io/oven/bun:1.4-alpine
WORKDIR /app

ENV NODE_ENV=production \
    MOORSE_HOST=0.0.0.0 \
    MOORSE_PORT=7070 \
    MOORSE_CONFIG=/config/moorse.yaml \
    MOORSE_STATIC=/app/dist/client

COPY --from=build /app/dist ./dist

EXPOSE 7070
VOLUME /config

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch(`http://127.0.0.1:${process.env.MOORSE_PORT}/api/health`).catch(() => null); process.exit(r?.ok ? 0 : 1)"]

CMD ["bun", "dist/server.js"]
