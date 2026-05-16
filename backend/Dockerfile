# ─── Build stage — compile shared-js + backend to JS ──────────────────────────
FROM node:20-alpine AS builder
WORKDIR /app
# be/package.json workspaces are ["shared-js", "backend"], so files must
# land at /app/shared-js/ and /app/backend/ to match.
COPY be/package.json be/package-lock.json ./
COPY be/shared-js/ shared-js/
COPY be/backend/ backend/
RUN npm ci
# Build shared-js first so backend's tsc can resolve its compiled types.
RUN npm --prefix shared-js run build
RUN npm --prefix backend run build

# ─── Runtime stage — pure node, no ts-node, only production deps ──────────────
FROM node:20-alpine
WORKDIR /app
COPY be/package.json be/package-lock.json ./
COPY be/backend/package.json ./backend/
COPY be/backend/migrations ./backend/migrations
# Compiled output of both packages.
COPY --from=builder /app/shared-js/dist ./shared-js/dist
COPY --from=builder /app/shared-js/package.json ./shared-js/package.json
COPY --from=builder /app/backend/dist ./backend/dist
# node-pg-migrate is in devDependencies but the entrypoint runs it on boot;
# install all deps so migrate:up is available. Production tip: the omit-dev
# variant is possible if migrations are run in a separate init container.
RUN npm ci

WORKDIR /app/backend

# Entrypoint: run migrations if DATABASE_URL is set, then start the server.
COPY be/backend/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 3001
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
