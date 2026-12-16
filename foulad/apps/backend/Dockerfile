# syntax=docker/dockerfile:1.7
# Foulad OS backend (Medusa 2.23.1). Reproducible: pinned base image, npm ci from lockfile.
FROM node:22.22-bookworm-slim AS build
# Same npm as the lockfile author for byte-identical dependency resolution.
RUN npm install -g npm@11.19.1 --no-audit --no-fund
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 MEDUSA_DISABLE_TELEMETRY=true
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npx medusa build && cd .medusa/server && npm ci --omit=dev --no-audit --no-fund

FROM node:22.22-bookworm-slim AS runtime
# Railway passes the commit SHA as a build arg; baking it in keeps /foulad/health accurate after rollbacks.
ARG RAILWAY_GIT_COMMIT_SHA=unknown
ENV FOULAD_BUILD_SHA=${RAILWAY_GIT_COMMIT_SHA}
ENV NODE_ENV=production MEDUSA_DISABLE_TELEMETRY=true PORT=9000
WORKDIR /app
# pg_dump matching the Railway Postgres major version (18) from the official PGDG repository,
# used by the nightly encrypted backup job.
RUN apt-get -o Acquire::Retries=5 update && apt-get install -y --no-install-recommends ca-certificates curl && \
    install -d /usr/share/postgresql-common/pgdg && \
    curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 15 -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc && \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list && \
    apt-get -o Acquire::Retries=5 update && apt-get -o Acquire::Retries=5 install -y --no-install-recommends postgresql-client-18 && \
    apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
# Run as the unprivileged "node" user; the image contains no secrets.
COPY --from=build --chown=node:node /app/.medusa/server ./
COPY --chown=node:node scripts/start.sh ./start.sh
# Upstream licence and attribution travel with every image.
COPY --chown=node:node LICENSE-MEDUSA NOTICE ./
USER node
# MEDUSA_DISABLE_TELEMETRY only stops events being queued; the flush timer still forks a telemetry
# child process unless telemetry is switched off in the CLI config (~/.config/medusa/config.json).
RUN node node_modules/@medusajs/cli/cli.js telemetry --disable
# sharp loads lazily at runtime (first image upload); load it once here so a broken native build fails the image build.
RUN node -e "require('sharp')"
EXPOSE 9000
CMD ["sh", "./start.sh"]
