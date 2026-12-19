#!/bin/bash
# Ships the site and its API to the Railway service `desk-web`, which replaced Vercel. It
# stages what server.mjs needs, with Dockerfile.web as the Dockerfile and railway.web.json as
# railway.json, and uploads that, so the worker's Dockerfile and railway.json stay as they are
# (and web/.railwayignore, which leaves out public/, does not apply). Run from anywhere.
set -euo pipefail
WEB="$(cd "$(dirname "$0")" && pwd)"
STAGE=$(mktemp -d); trap 'rm -rf "$STAGE"' EXIT
cp "$WEB/package.json" "$WEB/package-lock.json" "$WEB/vercel.json" "$WEB/server.mjs" "$STAGE/"
cp "$WEB/Dockerfile.web" "$STAGE/Dockerfile"
cp "$WEB/railway.web.json" "$STAGE/railway.json"
cp -R "$WEB/api" "$WEB/mcp" "$WEB/copyd" "$WEB/public" "$STAGE/"
find "$STAGE" -name .DS_Store -delete
PROJECT=$(cd "$WEB" && railway status --json | jq -r .id) # the link lives in web/
cd "$STAGE"
railway up --project "$PROJECT" --environment production --service desk-web --detach "$@"
