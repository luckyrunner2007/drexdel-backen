# PROJECT DREXDEL — API + WORKERS CONTAINER
# Build: docker build -t drexdel-backend -f Dockerfile .
# Run API:  docker run --env-file .env -p 5050:5050 drexdel-backend
# Run worker: docker run --env-file .env drexdel-backend node dist/workers/index.js

FROM node:20-bookworm-slim AS base
WORKDIR /app

# Prisma needs openssl at runtime for query engine.
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# -------- Install deps (reproducible via lockfile) --------
FROM base AS install
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

# -------- Build (tsc) --------
FROM install AS build
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npx tsc --noEmit
# Compile to dist/ (mirrors src layout).
RUN npx tsc -p tsconfig.json --outDir dist

# -------- Runtime --------
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/dist ./dist
COPY --from=build /app/scripts ./scripts

# Prisma client binaries are resolved from node_modules; regenerated at build.
RUN npx prisma generate

EXPOSE 5050
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||5050)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/app.js"]