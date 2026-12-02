# Multi-stage production build for 74 STUDIO SOCIAL HUB on Google Cloud Run
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install Bun (matching project bun.lock) and build essentials if required
COPY --from=oven/bun:1-slim /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

# Production runtime stage
FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV FFMPEG_PATH=/usr/bin/ffmpeg
ENV FFPROBE_PATH=/usr/bin/ffprobe

# Install Bun (matching project bun.lock) and FFmpeg/FFprobe with H.264 (libx264) and AAC support
COPY --from=oven/bun:1-slim /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -version | head -n 1 \
    && ffprobe -version | head -n 1

# Install production dependencies only from bun.lock
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Copy built frontend assets and server codebase
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/server ./server
COPY --from=builder /app/public ./public
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/firebase-applet-config.json ./firebase-applet-config.json

# Ensure data directory exists with restricted permissions owned by node user
RUN mkdir -p /app/.data && chown node:node /app/.data && chmod 700 /app/.data

EXPOSE 8080

USER node

CMD ["node", "./node_modules/tsx/dist/cli.mjs", "server.ts"]
