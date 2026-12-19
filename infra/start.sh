#!/bin/sh
# Container start: apply migrations, then run the server.
# Render's free plan has no preDeployCommand, so the migration runs here
# (docs/09 §4.5). Working directory is /app/apps/server (Dockerfile WORKDIR).
set -e

node node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma
exec node dist/index.js
