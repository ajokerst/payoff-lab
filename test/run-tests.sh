#!/bin/sh
# Builds the app, starts the mock services and a server on :8090, runs test/smoke.sh, then stops what it started.
# Run from anywhere: sh test/run-tests.sh
cd "$(dirname "$0")/.." || exit 1
chmod +x test/fake-cloudflared.mjs
node scripts/build.mjs || exit 1
ADMIN_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"); export ADMIN_TOKEN
CD=$(mktemp -d)
node test/mock-upstreams.mjs & MOCK=$!
PORT=8090 CACHE_DIR="$CD/cache" AV_API_KEY=TESTKEY AV_BASE_URL=http://127.0.0.1:9101/ \
  AV_DAILY_BUDGET=12 AV_RESERVE=5 AV_PER_MINUTE=100 AV_RETRY_BASE_MS=200 \
  ALPACA_KEY_ID=MOCKKEYID0000000000 ALPACA_SECRET_KEY=MOCKSECRET0000000000000000000000000000 \
  ALPACA_DATA_URL=http://127.0.0.1:9105 ALPACA_TRADING_URL=http://127.0.0.1:9105 ALPACA_RETRY_BASE_MS=200 \
  AI_BASE_URL=http://127.0.0.1:9102/v1 AI_MODEL=testmodel \
  AI_FALLBACK_BASE_URL=http://127.0.0.1:9104/v1 AI_FALLBACK_MODEL=fbmodel node server/server.mjs & SRV=$!
trap 'kill $SRV $MOCK 2>/dev/null; rm -rf "$CD"' EXIT
sleep 2
sh test/smoke.sh http://localhost:8090
RC=$?
exit $RC
