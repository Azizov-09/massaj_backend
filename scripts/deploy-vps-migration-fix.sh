#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
cd /var/www/massaj_backend_next
test "$(git branch --show-current)" = final-backend
test -z "$(git status --porcelain)"
export NODE_OPTIONS=--max-old-space-size=384
# Full locked install is intentional: this server builds Nest and runs Prisma CLI.
npm ci --include=dev --no-audit --no-fund
npm run build
node --env-file=.env scripts/deploy-vps-migration-fix.cjs
