# ─── Test image — runs active JS/TS suites in the monorepo ───────────────────
# Build context is the repo root; this image carries source + devDependencies
# for the shared protocol package and backend so vitest can run without
# anything on the host.
# Postgres is provided by a sibling service in docker-compose.test.yml; the
# entrypoint applies migrations before the integration suite if DATABASE_URL
# is set.

FROM node:20-alpine
WORKDIR /app

# Install workspace deps once. shared-js + backend share the root
# package-lock.json via npm workspaces.
# be/package.json workspaces are ["shared-js", "backend"], so files must
# land at /app/shared-js/ and /app/backend/ to match.
COPY be/package.json be/package-lock.json ./
COPY be/shared-js/package.json shared-js/
COPY be/backend/package.json backend/
RUN npm ci

# Source for active JS workspaces.
COPY be/shared-js/  shared-js/
COPY be/backend/    backend/
# Specs moved to docs/specification/ — the shared-js fixture test resolves
# the fixtures at <container-root>/specification/..., so copy the new home
# there to keep the path stable for the test suite.
COPY docs/specification/ specification/

# shared-js must be compiled to dist/ before the backend integration tests
# run — backend imports from @match3/shared-js's compiled output.
RUN npm --prefix shared-js run build

COPY be/ops/test/run-tests.sh /usr/local/bin/run-tests.sh
RUN chmod +x /usr/local/bin/run-tests.sh

CMD ["/usr/local/bin/run-tests.sh"]
