FROM node:26-bookworm-slim AS base

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app


FROM base AS build

COPY package.json package-lock.json ./
COPY prisma.config.ts ./
COPY prisma/schema.prisma ./prisma/
COPY src/lib/databaseUrl.ts ./src/lib/
RUN npm ci && npx prisma generate

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY public ./public
RUN npm run web:build

# Drop the dev dependencies, except tsx, which runs the server, and esbuild, its only dependency.
# The Prisma CLI stays by itself, as an optional peer of @prisma/client.
# Some npm versions leave tsx's .bin link behind when they prune and others remove it, so -f covers both.
RUN mkdir /keep \
  && mv node_modules/tsx node_modules/esbuild node_modules/@esbuild /keep/ \
  && npm prune --omit=dev --no-audit --no-fund \
  && rm -rf node_modules/@esbuild \
  && mv /keep/* node_modules/ \
  && ln -sf ../tsx/dist/cli.mjs node_modules/.bin/tsx


FROM base

# Everything here stays owned by root, so the app can't change its own code.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/web ./dist/web
COPY package.json tsconfig.json prisma.config.ts ./
COPY prisma/schema.prisma ./prisma/
COPY src ./src
COPY public ./public

# Docker gives a new named volume the owner of the folder it is mounted over.
RUN mkdir /data && chown node:node /data

# HOME: the root filesystem may be read-only, so anything that wants a cache gets /tmp.
# CHECKPOINT_DISABLE and NPM_CONFIG_UPDATE_NOTIFIER: Prisma and npm don't look for updates.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATABASE_URL=file:/data/finance.db \
    HOME=/tmp \
    CHECKPOINT_DISABLE=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

USER node

EXPOSE 3000

# 1. Stop if the app can't write its data: /data has no volume on a read-only root, or the volume is
#    from when this image ran as root. It would otherwise crash with an unclear SQLite error.
# 2. Apply the schema. Prisma refuses, and the container stops, if that would lose data.
# 3. Replace the shell with node, so node gets Docker's stop signal.
CMD ["sh", "-c", "\
  for f in /data /data/finance.db*; do \
    if [ -e $f ] && [ ! -w $f ]; then \
      echo \"$f is not writable by user $(id -u). Mount a volume on /data. If it has one from an image that ran as root, see 'Upgrading' in README.md.\" >&2; \
      exit 1; \
    fi; \
  done; \
  ./node_modules/.bin/prisma db push \
  && exec node --import tsx src/server.ts"]
