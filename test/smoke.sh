#!/bin/sh
# Usage: test/smoke.sh http://localhost:8080
# Start the server against the mocks with: AV_DAILY_BUDGET=12 AV_RESERVE=5 AV_PER_MINUTE=100 AV_RETRY_BASE_MS=200
#   AI_FALLBACK_BASE_URL=http://127.0.0.1:9104/v1 AI_FALLBACK_MODEL=fbmodel   (and no AI_VISION_MODEL; AI_CONSENSUS unset)
# The admin checks need the same ADMIN_TOKEN (32+ chars) exported for both the server and this script, e.g.
#   export ADMIN_TOKEN=$(openssl rand -hex 32)
# They start two more short-lived instances (ADMIN_OFF_PORT 8092 with a too-short token, ADMIN_LOCK_PORT 8093 for lockout + Basic auth).
# The stock-check checks start a short-lived instance on FUND_PORT (default 8094) with SEC_CONTACT_EMAIL and the mock SEC on :9103
# (SEC_BASE_URL / SEC_DATA_URL point at it) plus Alpha Vantage with its own budget; the main instance runs without SEC, so it covers sec_off.
# test/unit-fundamentals.mjs and test/unit-alpaca.mjs (pure helper tests) run in the main sequence.
# The Breakout watch checks use the fake Alpaca on :9105 (start the main server with ALPACA_KEY_ID=MOCKKEYID0000000000
#   ALPACA_SECRET_KEY=MOCKSECRET0000000000000000000000000000 ALPACA_DATA_URL=http://127.0.0.1:9105 ALPACA_TRADING_URL=http://127.0.0.1:9105 ALPACA_RETRY_BASE_MS=200).
# At the end three short-lived instances cover: no keys (ALPACA_OFF_PORT 8095, alpaca_off 501), concurrent first scans sharing one upstream run
# (ALPACA_PORT 8096) and wrong keys (ALPACA_BAD_PORT 8097, 502 and an error on the admin status without any secret in it).
# The "Keys and settings" checks at the end start their own short-lived instance on SETTINGS_PORT (default 8098) with no keys at all, a temp data
# folder (settings.json lands next to its cache folder) and the Alpaca mock URLs, restart it once to prove persistence, and need ADMIN_TOKEN.
# The sequential "Test now" and Ollama-500 hint checks start their own short server on AIHINT_PORT (default 8100): both models point at the fake AI on :9102
#   (model names containing "slow" answer after 400 ms, containing "500" answer HTTP 500, and GET :9102/stats shows how many calls ran at once).
# The Cloudflare tunnel checks start their own short server on TUNNEL_PORT (default 8099) with CLOUDFLARED_BIN=test/fake-cloudflared.mjs (a stub that never
#   touches the network), a temp data folder and no TUNNEL_TOKEN; they need ADMIN_TOKEN. test/unit-tunnel.mjs (the supervisor itself) runs in the main sequence.
# The AI_CONSENSUS checks at the end start their own short server on CONSENSUS_PORT (default 8091) with AI_CONSENSUS=3,
# a separate temp cache dir and the same mocks (so run from the repo root with the mocks up), then stop that one process.
B=${1:-http://localhost:8080}; fail=0
chk(){ if echo "$2" | grep -q -- "$3"; then echo "PASS $1"; else echo "FAIL $1 -> $2"; fail=1; fi; }
chk healthz "$(curl -s $B/healthz)" '"ok":true'
chk config "$(curl -s $B/api/config)" '"data":{"enabled":true'
chk index "$(curl -s $B/ | head -c 200)" '<!doctype html>'
chk gzip "$(curl -s -H 'Accept-Encoding: gzip' -D - -o /dev/null $B/)" 'Content-Encoding: gzip'
chk csp "$(curl -s -D - -o /dev/null $B/)" "Content-Security-Policy: default-src 'self'"
chk manifest "$(curl -s $B/manifest.webmanifest)" '"Payoff Lab"'
chk sw "$(curl -s $B/sw.js)" 'payofflab-'
chk traversal "$(curl -s --path-as-is -o /dev/null -w '%{http_code}' $B/../server/server.mjs)" '404'
chk rate "$(curl -s -X POST $B/api/data -H 'Content-Type: application/json' -d '{"tool":"TREASURY_YIELD","input":{"maturity":"3month","interval":"daily"}}')" '3.91'
chk weekly-miss "$(curl -s -D - -X POST $B/api/data -d '{"tool":"TIME_SERIES_WEEKLY","input":{"symbol":"spy"}}' | tr -d '\r')" 'X-Cache: miss'
chk weekly-hit "$(curl -s -D - -X POST $B/api/data -d '{"tool":"TIME_SERIES_WEEKLY","input":{"symbol":"SPY"}}' | tr -d '\r')" 'X-Cache: hit'
chk weekly-csv "$(curl -s -X POST $B/api/data -d '{"tool":"TIME_SERIES_WEEKLY","input":{"symbol":"SPY"}}' | head -1)" 'timestamp,open'
chk daily "$(curl -s -X POST $B/api/data -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"AAPL"}}')" 'Time Series (Daily)'
chk badticker-passthru "$(curl -s -X POST $B/api/data -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"ZZZZ"}}')" 'Invalid API call'
chk badsymbol "$(curl -s -X POST $B/api/data -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"A&B=C"}}')" 'Invalid ticker'
chk notallowed "$(curl -s -X POST $B/api/data -d '{"tool":"COMPANY_OVERVIEW","input":{}}')" 'not allowed'
chk ai "$(curl -s -X POST $B/api/ai/chat/completions -d '{"model":"gpt-evil","messages":[{"role":"system","content":"rules"},{"role":"user","content":"What is theta?"}]}')" 'mock(testmodel, max=700, n=2): What is theta'
chk ai-badrole "$(curl -s -X POST $B/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"x"}]}')" 'must end with a question'
chk spa "$(curl -s -o /dev/null -w '%{http_code}' $B/learn/anything)" '200'
chk api404 "$(curl -s $B/api/nope)" 'Not found'
chk insiders "$(curl -s -X POST $B/api/data -d '{"tool":"INSIDER_TRANSACTIONS","input":{"symbol":"NVDA","from_date":"2024-10-20"}}')" "${INS_EXPECT:-KRESS, COLETTE}"
chk congress-slim "$(curl -s -X POST $B/api/data -d '{"tool":"CONGRESS_TRADES","input":{"symbol":"NVDA"}}' | grep -c extraction_artifact)" '^0$'
chk congress-recent "$(curl -s -X POST $B/api/data -d '{"tool":"CONGRESS_TRADES","input":{"symbol":"NVDA"}}' | grep -o '"transaction_date":"[0-9-]*"' | tr '\n' ' ')" '^"transaction_date":"2026-09-23" $'
chk congress-partial "$(curl -s -X POST $B/api/data -d '{"tool":"CONGRESS_TRADES","input":{"symbol":"NVDA"}}')" 'type_box_partial_transaction'
chk config-sec "$(curl -s $B/api/config)" '"sec":'
chk unit-fundamentals "$(node "$(dirname "$0")/unit-fundamentals.mjs" 2>&1)" 'unit ok: [0-9]* checks passed'
chk config-fundamentals-av "$(curl -s $B/api/config)" '"fundamentals":"av"'
chk fund-sec-off "$(curl -s -w ' %{http_code}' "$B/api/fundamentals?symbol=FUNDCO")" '"error":"sec_off","note":"Set SEC_CONTACT_EMAIL.* 501$'
chk fund-bad-symbol "$(curl -s -w ' %{http_code}' "$B/api/fundamentals?symbol=A%26B")" 'Invalid ticker.* 400$'

# ---- config shape ----
C=$(curl -s $B/api/config)
chk config-remaining "$C" '"remaining":[0-9]'
chk config-reserve "$C" '"reserve":5'
chk config-ai "$C" '"ai":{"model":"testmodel","fallback":"fbmodel","status":"[a-z]*","latencyMs":[0-9n]*,"vision":false,"consensus":1}'
# ---- AI: primary, fallback, vision ----
chk ai-no-consensus-header "$(curl -s -D - -o /dev/null -X POST $B/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"hello"}]}' | tr -d '\r' | grep -ci 'x-ai-consensus')" '^0$'
chk ai-primary-header "$(curl -s -D - -o /dev/null -X POST $B/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"hello"}]}' | tr -d '\r')" 'X-AI-Upstream: primary'
chk ai-fallback-header "$(curl -s -D - -X POST $B/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"please FAIL"}]}' | tr -d '\r')" 'X-AI-Upstream: fallback'
chk ai-fallback-body "$(curl -s -X POST $B/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"please FAIL"}]}')" 'fallback ok'
chk vision-off "$(curl -s -w ' %{http_code}' -X POST $B/api/ai/chat/completions -d '{"messages":[{"role":"user","content":[{"type":"text","text":"what is this"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}')" '"error":"vision_off".* 400$'
# ---- Alpha Vantage: retry, reserve, daily limit ----
dq(){ curl -s -w ' %{http_code}' -X POST $B/api/data "$@"; }
chk av-retry "$(dq -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"RETRYME"}}')" 'Time Series (Daily).* 200$'
chk av-paid "$(dq -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"PREMIUM"}}')" 'paid Alpha Vantage plan.* 403$'
# ---- News & sentiment: ok, cached (no budget), bad input, paid flag ----
rem(){ curl -s $B/api/config | sed -n 's/.*"remaining":\([0-9]*\).*/\1/p'; }
chk config-news-on "$(curl -s $B/api/config)" '"news":true}'
R0=$(rem)
chk news-ok "$(dq -D /tmp/news-h.$$ -d '{"tool":"NEWS_SENTIMENT","input":{"tickers":"NEWSOK"}}')" '"time_published":"20261001T120000".*"ticker_sentiment_score":"0.401".* 200$'
chk news-miss-header "$(tr -d '\r' </tmp/news-h.$$)" 'X-Cache: miss'
R1=$(rem); chk news-spent-one "$((R0-R1))" '^1$'
chk news-cached "$(dq -D /tmp/news-h.$$ -d '{"tool":"NEWS_SENTIMENT","input":{"tickers":"newsok","limit":50,"sort":"latest"}}')" 'NEWSOK.* 200$'
chk news-hit-header "$(tr -d '\r' </tmp/news-h.$$)" 'X-Cache: hit'
rm -f /tmp/news-h.$$
chk news-no-extra-budget "$(rem)" "^$R1\$"
chk news-bad-time_from "$(dq -d '{"tool":"NEWS_SENTIMENT","input":{"tickers":"NEWSOK","time_from":"2026-10-01"}}')" 'Invalid time_from.* 400$'
chk news-bad-limit "$(dq -d '{"tool":"NEWS_SENTIMENT","input":{"tickers":"NEWSOK","limit":99}}')" 'Invalid limit.* 400$'
chk news-bad-ticker "$(dq -d '{"tool":"NEWS_SENTIMENT","input":{"tickers":"AAPL,MSFT"}}')" 'Invalid ticker.* 400$'
R2=$(rem)
chk news-paid "$(dq -d '{"tool":"NEWS_SENTIMENT","input":{"tickers":"NEWSPAID"}}')" 'paid Alpha Vantage plan.* 403$'
chk config-news-off "$(curl -s $B/api/config)" '"news":false}'
R3=$(rem)
chk news-paid-spent-one "$((R2-R3))" '^1$'
chk news-paid-refused "$(dq -d '{"tool":"NEWS_SENTIMENT","input":{"tickers":"NEWSOK","limit":10}}')" 'paid Alpha Vantage plan.* 403$'
chk news-paid-refused-no-budget "$(rem)" "^$R3\$"
i=0
while [ $i -lt 30 ]; do
  rem=$(curl -s $B/api/config | sed -n 's/.*"remaining":\([0-9]*\).*/\1/p')
  [ -n "$rem" ] && [ "$rem" -le 5 ] && break
  i=$((i+1)); dq -d "{\"tool\":\"TIME_SERIES_DAILY\",\"input\":{\"symbol\":\"BURN$i\"}}" >/dev/null
done
chk av-reserve-bg "$(dq -H 'X-Priority: background' -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"BGONLY"}}')" '"error":"reserved","note":"Saving the last free requests for things you open yourself."} 429$'
chk av-reserve-fg "$(dq -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"FGONLY"}}')" 'Time Series (Daily).* 200$'
chk av-daylimit "$(dq -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"DAYLIMIT"}}')" 'daily market data limit.* 429$'
chk av-day-spent "$(curl -s $B/api/config)" '"remaining":0,'
chk av-day-spent-refuses "$(dq -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"AFTERLIMIT"}}')" 'daily market data limit.* 429$'
chk av-cache-still-works "$(dq -d '{"tool":"TIME_SERIES_DAILY","input":{"symbol":"FGONLY"}}')" 'Time Series (Daily).* 200$'
# ---- Breakout watch: Alpaca (fake Alpaca on :9105; this main instance has the mock keys) ----
jv(){ node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(String(eval(process.argv[1])))}catch(e){console.log("ERR "+e.message)}})' "$1"; }
ah(){ curl -s http://127.0.0.1:9105/hits | sed -n "s/.*\"$1\":\([0-9]*\).*/\1/p"; }
chk unit-alpaca "$(node "$(dirname "$0")/unit-alpaca.mjs" 2>&1)" 'unit ok: [0-9]* checks passed'
chk unit-settings "$(node "$(dirname "$0")/unit-settings.mjs" 2>&1)" 'unit ok: [0-9]* checks passed'
chk unit-tunnel "$(node "$(dirname "$0")/unit-tunnel.mjs" 2>&1)" 'unit ok: [0-9]* checks passed'
chk unit-app "$(node "$(dirname "$0")/unit-app.mjs" 2>&1)" 'unit ok: [0-9]* checks passed'
chk config-has-no-tunnel-info "$(curl -s $B/api/config | grep -ci 'tunnel\|cloudflare')" '^0$'
chk config-alpaca-on "$(curl -s $B/api/config)" '"alpaca":true,"scan":{"maxPrice":20,"minPrice":1}}$'
chk alpaca-nothing-yet "$(ah total)" '^0$'
SH=$(curl -s -D /tmp/scan-h.$$ -o /tmp/scan-b.$$ -w '%{http_code}' $B/api/scan); S1=$(cat /tmp/scan-b.$$)
chk scan-status "$SH" '^200$'
chk scan-miss-header "$(tr -d '\r' </tmp/scan-h.$$)" 'X-Cache: miss'
chk scan-shape "$(echo "$S1" | jv 'Object.keys(j).join()')" '^asOf,source,feedNote,filter,universe,items$'
chk scan-source "$(echo "$S1" | jv 'j.source+"|"+j.feedNote')" '^alpaca|Volume is from the IEX exchange only (free plan); it is a slice of total volume, used here only relative to its own average\.$'
chk scan-asof "$(echo "$S1" | jv 'j.asOf')" '^20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]T'
chk scan-filter-text "$(echo "$S1" | jv 'j.filter')" '\$1 to \$20.*NYSE, NASDAQ, AMEX, ARCA or BATS (no OTC).*Warrant, Unit, Right, Preferred, ETF, Fund or Trust'
chk scan-universe "$(echo "$S1" | jv 'JSON.stringify(j.universe)')" '^{"mostActive":10,"gainers":3,"afterFilter":4}$'
chk scan-default-only-hot "$(echo "$S1" | jv 'j.items.map(i=>i.sym).join()')" '^BRKO$'
chk scan-item-fields "$(echo "$S1" | jv 'Object.keys(j.items[0]).join()')" '^sym,name,exchange,price,chg,heat,score,signs,record,recordText$'
chk scan-item-values "$(echo "$S1" | jv '[j.items[0].sym,j.items[0].name,j.items[0].exchange,j.items[0].price,j.items[0].chg,j.items[0].heat,j.items[0].score].join("|")')" '^BRKO|Breakout Robotics Inc. Common Stock|NASDAQ|5.8|0.0642|hot|4$'
chk scan-item-signs "$(echo "$S1" | jv 'j.items[0].signs.map(s=>s.id+":"+s.on+":"+(s.label.length>0&&s.detail.length>0)).join()')" '^volume:true:true,squeeze:true:true,high:true:true,momentum:true:true$'
chk scan-item-record "$(echo "$S1" | jv '["need","n","hits","rate","baseRate"].every(k=>k in j.items[0].record)')" '^true$'
chk scan-item-record-text "$(echo "$S1" | jv 'j.items[0].recordText')" "^In this stock's own history"
SA=$(curl -s "$B/api/scan?all=1")
chk scan-all-more-items "$(echo "$SA" | jv 'j.items.map(i=>i.sym).join()')" '^BRKO,DRIFT,CALM$'
chk scan-all-sorted "$(echo "$SA" | jv 'j.items.every((x,i,a)=>i===0||a[i-1].score>x.score||(a[i-1].score===x.score&&(a[i-1].record.rate??-1)>=(x.record.rate??-1)))')" '^true$'
chk scan-filtered-out "$(echo "$SA" | jv 'j.items.filter(i=>/^(BIGC|OTCX|BRKOW|ETFX|CHEAP|PRICEY|GHOST|FRESH)$/.test(i.sym)).length')" '^0$'
chk scan-all-has-cold "$(echo "$SA" | jv 'j.items.filter(i=>i.score<2).length')" '^2$'
chk scan-cached-same-asof "$(echo "$SA" | jv 'j.asOf')" "^$(echo "$S1" | jv 'j.asOf')\$"
# upstream traffic of that first scan: one most-actives, one movers, one assets, bars in pages (500 per page) for the 6 symbols that survived the name/exchange/early price rules
chk scan-upstream-calls "$(ah actives) $(ah movers) $(ah assets)" '^1 1 1$'
chk scan-bars-paged "$([ "$(ah barPages)" -ge 3 ] && echo paged)" '^paged$'
chk scan-bars-symbols "$(curl -s http://127.0.0.1:9105/hits | jv 'j.lastSymbols')" '^BRKO,CALM,DRIFT,BIGC,CHEAP,FRESH$'
chk scan-no-bad-auth "$(ah badAuth)" '^0$'
H1=$(ah total)
SH2=$(curl -s -D /tmp/scan-h.$$ -o /dev/null -w '%{http_code}' $B/api/scan)
chk scan-second-status "$SH2" '^200$'
chk scan-hit-header "$(tr -d '\r' </tmp/scan-h.$$)" 'X-Cache: hit'
chk scan-cached-no-extra-hits "$(ah total)" "^$H1\$"
# one stock: served from the saved prices and names, so still no upstream calls
BO=$(curl -s -w ' %{http_code}' "$B/api/breakout?symbol=brko")
chk breakout-status "$BO" ' 200$'
BOJ=$(echo "$BO" | sed 's/ 200$//')
chk breakout-heat "$(echo "$BOJ" | jv '[j.sym,j.name,j.heat,j.score,j.enough,j.period].join("|")')" '^BRKO|Breakout Robotics Inc. Common Stock|hot|4|true|day$'
chk breakout-record-text "$(echo "$BOJ" | jv 'j.recordText')" "^In this stock's own history"
chk breakout-signs "$(echo "$BOJ" | jv 'j.signs.map(s=>s.id).join()+" "+typeof j.record.baseRate')" '^volume,squeeze,high,momentum number$'
chk breakout-cached-no-hits "$(ah total)" "^$H1\$"
chk breakout-not-found "$(curl -s -w ' %{http_code}' "$B/api/breakout?symbol=NOBARS")" '"error":"not_found".* 404$'
chk breakout-bad-symbol "$(curl -s -w ' %{http_code}' "$B/api/breakout?symbol=A%26B")" 'Invalid ticker.* 400$'
BR=$(curl -s "$B/api/bars?symbol=BRKO&tf=1Day")
chk bars-shape "$(echo "$BR" | jv 'Object.keys(j).join()+" "+j.sym+" "+j.tf+" "+j.source')" '^sym,tf,source,feedNote,rows BRKO 1Day alpaca$'
chk bars-rows "$(echo "$BR" | jv 'j.rows.length+" "+Object.keys(j.rows[0]).join()+" "+j.rows[j.rows.length-1].t+" "+j.rows[j.rows.length-1].c')" '^300 t,o,h,l,c,v 2026-10-30 5.8$'
chk bars-ascending "$(echo "$BR" | jv 'j.rows.every((r,i,a)=>i===0||a[i-1].t<r.t)')" '^true$'
chk bars-default-tf "$(curl -s "$B/api/bars?symbol=BRKO" | jv 'j.tf')" '^1Day$'
chk bars-bad-tf "$(curl -s -w ' %{http_code}' "$B/api/bars?symbol=BRKO&tf=1Hour")" 'Only tf=1Day.* 400$'
chk bars-not-found "$(curl -s -w ' %{http_code}' "$B/api/bars?symbol=NOBARS")" '"error":"not_found".* 404$'
chk bars-cached-no-hits "$(ah total)" "^$((H1 + 1))\$"   # +1 = the one download for NOBARS (an empty answer is saved too); BRKO came from the saved prices
B0=$(ah bars)
chk bars-retry-429 "$(curl -s "$B/api/bars?symbol=RETRYAL" | jv 'j.rows.length')" '^300$'
chk bars-retry-two-calls "$(( $(ah bars) - B0 ))" '^2$'
chk alpaca-keys-not-in-responses "$(printf '%s\n%s\n%s\n%s\n%s\n' "$S1" "$SA" "$BOJ" "$BR" "$(curl -s $B/api/config)" | grep -c 'MOCKKEYID\|MOCKSECRET')" '^0$'
chk alpaca-keys-not-in-headers "$(curl -s -D - -o /dev/null $B/api/scan | grep -ci 'mockkeyid\|mocksecret\|apca-')" '^0$'
rm -f /tmp/scan-h.$$ /tmp/scan-b.$$
# ---- Admin page (main server runs with ADMIN_TOKEN; extra short-lived instances cover "off" and lockout) ----
T=${ADMIN_TOKEN:-}
if [ ${#T} -lt 24 ]; then echo "FAIL admin-token-env -> export ADMIN_TOKEN (24+ chars) for both the server and this script"; fail=1; else
A=$B/api/admin; JSON='Content-Type: application/json'
adm(){ curl -s -w ' %{http_code}' -H "Authorization: Bearer $T" "$@"; }
post(){ p=$1; shift; adm -X POST -H "$JSON" "$@" $A$p; }
chk admin-page "$(curl -s -D - $B/admin | tr -d '\r')" 'Payoff Lab admin'
chk admin-page-200 "$(curl -s -o /dev/null -w '%{http_code}' $B/admin)" '200'
chk admin-page-html "$(curl -s -o /dev/null -w '%{http_code}' $B/admin.html)" '200'
chk admin-page-csp "$(curl -s -D - -o /dev/null $B/admin)" "Content-Security-Policy: default-src 'self'"
chk admin-page-post-405 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/admin)" '405'
chk admin-status-no-token "$(curl -s -w ' %{http_code}' $A/status)" '401$'
chk admin-status-wrong-token "$(curl -s -w ' %{http_code}' -H 'Authorization: Bearer wrong-token-wrong-token-wrong' $A/status)" '401$'
chk admin-token-not-in-query "$(curl -s -w ' %{http_code}' "$A/status?token=$T")" '401$'
S=$(adm -D /tmp/adm-h.$$ $A/status)
chk admin-status-ok "$S" '"remaining":[0-9].* 200$'
chk admin-status-no-store "$(tr -d '\r' </tmp/adm-h.$$)" 'Cache-Control: no-store'
rm -f /tmp/adm-h.$$
chk admin-status-shape "$S" '"version":.*"uptimeSec":.*"features":{"data":true.*"av":{"budget":12.*"cache":{"dir":.*"byTool".*"ai":{"primary":{"base":"127.0.0.1:9102".*"requests":{"total":.*"settings":\[.*"recentLog":\['
chk admin-secret-av-key "$(echo "$S" | grep -c TESTKEY)" '^0$'
chk admin-secret-token "$(echo "$S" | grep -cF "$T")" '^0$'
chk admin-secret-alpaca-id "$(echo "$S" | grep -c MOCKKEYID0000000000)" '^0$'
chk admin-secret-alpaca-secret "$(echo "$S" | grep -c MOCKSECRET)" '^0$'
chk admin-alpaca-key-masked "$S" '"name":"ALPACA_KEY_ID","value":"set (••••0000)"'
chk admin-alpaca-secret-masked "$S" '"name":"ALPACA_SECRET_KEY","value":"set (••••)"'
chk admin-alpaca-url-settings "$S" '"name":"ALPACA_DATA_URL","value":"http://127.0.0.1:9105".*"name":"SCAN_MAX_PRICE","value":"20"'
chk admin-alpaca-feature "$S" '"ai":true,"news":[a-z]*,"alpaca":true}'
chk admin-alpaca-routes-counted "$S" '"/api/scan":[1-9]'
chk admin-alpaca-routes-counted-breakout "$S" '"/api/breakout":[1-9]'
chk admin-alpaca-routes-counted-bars "$S" '"/api/bars":[1-9]'
chk admin-alpaca-status "$S" '"alpaca":{"configured":true,"lastOk":"20[^"]*","lastError":null,"requestsToday":[1-9][0-9]*,"perMinute":150,"scanAsOf":"20[^"]*","scanTtlMin":30}'
chk admin-cache-alpaca-groups "$S" '"ALPACA_BARS":{"files":[1-9][0-9]*,.*"ALPACA_ASSETS":{"files":1,\|"ALPACA_ASSETS":{"files":1,.*"ALPACA_BARS":{"files":[1-9]'
chk admin-secret-masked "$S" '"name":"AV_API_KEY","value":"set (••••)"'
chk admin-status-tunnel-off "$S" '"tunnel":{"state":"off","connections":0,"startedAt":null,"restarts":0,"lastError":"","binary":"[a-z]*","version":"[^"]*","pid":null}'
chk admin-tunnel-token-row "$S" '"name":"TUNNEL_TOKEN","value":"not set"'
chk admin-secret-unset "$S" '"name":"BASIC_AUTH_PASS","value":"not set"'
chk admin-log-has-failures "$S" 'admin: failed sign-in from'
chk admin-get-on-post-405 "$(adm $A/cache/clear)" '405$'
chk admin-post-on-status-405 "$(post /status -d '{}')" '405$'
chk admin-unknown-404 "$(adm $A/nope)" '404$'
chk admin-origin-403 "$(post /ai/circuit/reset -H 'Origin: http://evil.example' -d '{}')" '403$'
chk admin-origin-same-ok "$(post /ai/circuit/reset -H "Origin: $B" -d '{}')" '"ok":true.* 200$'
chk admin-content-type-415 "$(curl -s -w ' %{http_code}' -X POST -H "Authorization: Bearer $T" -H 'Content-Type: text/plain' -d '{}' $A/ai/circuit/reset)" '415$'
chk admin-cache-bad-tool "$(post /cache/clear -d '{"tool":"../../etc/passwd"}')" '400$'
chk admin-cache-has-files "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"cache":{"dir":"[^"]*","files":[1-9]'
chk admin-cache-by-tool "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"TIME_SERIES_WEEKLY":{"files":1'
chk admin-cache-clear-one "$(post /cache/clear -d '{"tool":"TIME_SERIES_WEEKLY"}')" '"deleted":1,.* 200$'
chk admin-cache-one-gone "$(curl -s -H "Authorization: Bearer $T" $A/status | grep -c '"TIME_SERIES_WEEKLY":{')" '^0$'
chk admin-cache-other-kept "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"TIME_SERIES_DAILY":{'
chk admin-cache-clear-alpaca-bars "$(post /cache/clear -d '{"tool":"ALPACA_BARS"}')" '"tool":"ALPACA_BARS","deleted":[1-9][0-9]*,.* 200$'
AH0=$(ah actives)
chk admin-cache-clear-drops-scan "$(curl -s -D - -o /dev/null $B/api/scan | tr -d '\r')" 'X-Cache: miss'
chk admin-cache-clear-scan-refetched "$(( $(ah actives) - AH0 ))" '^1$'
chk admin-paid-flag-listed "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"paidSkips":\[{"tool":"NEWS_SENTIMENT"'
chk admin-cache-clear-all "$(post /cache/clear -d '{}')" '"tool":"all".* 200$'
chk admin-cache-empty "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"cache":{"dir":"[^"]*","files":0,"bytes":0,"byTool":{}}'
chk admin-clear-keeps-paid-flag "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"paidSkips":\[{"tool":"NEWS_SENTIMENT"'
chk admin-paid-bad-tool "$(post /av/paid/reset -d '{"tool":"TIME_SERIES_DAILY"}')" '400$'
chk admin-paid-reset "$(post /av/paid/reset -d '{}')" '"cleared":\["NEWS_SENTIMENT"\].* 200$'
chk admin-paid-gone "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"paidSkips":\[\]'
chk admin-paid-config-news-on "$(curl -s $B/api/config)" '"news":true}'
chk admin-budget-bad-action "$(post /av/budget -d '{"action":"nope"}')" '400$'
chk admin-budget-reset "$(post /av/budget -d '{"action":"reset"}')" "\"used\":0,\"remaining\":12,.*still applies.* 200\$"
chk admin-budget-reset-status "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"used":0,"remaining":12,.*"daySpent":false'
chk admin-budget-spend "$(post /av/budget -d '{"action":"spend"}')" '"remaining":0,.* 200$'
chk admin-budget-spend-config "$(curl -s $B/api/config)" '"remaining":0,'
chk admin-budget-spend-status "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"remaining":0,.*"daySpent":true'
chk admin-budget-reset-again "$(post /av/budget -d '{"action":"reset"}')" '"remaining":12,'
chk admin-budget-reset-config "$(curl -s $B/api/config)" '"remaining":12,'
AT=$(post /ai/test -d '{}')
chk admin-ai-test-primary "$AT" '"primary":{"ok":true,"ms":[0-9]*,"sample":"mock(testmodel'
chk admin-ai-test-fallback "$AT" '"fallback":{"ok":true,"ms":[0-9]*,"sample":"fallback ok"'
chk admin-ai-circuit-reset "$(post /ai/circuit/reset -d '{}')" '"circuit":{"open":false,"until":null}.* 200$'
chk admin-ratelimit-reset "$(post /ratelimit/reset -d '{}')" '"cleared":{"visitors":[0-9]*,"adminLockouts":[0-9]*}.* 200$'
chk admin-log-has-actions "$(curl -s -H "Authorization: Bearer $T" $A/status)" 'admin: ai/test from'
chk admin-requests-counted "$(curl -s -H "Authorization: Bearer $T" $A/status)" '"byRoute":{[^}]*"/api/data":[1-9]'
# Second instance: ADMIN_TOKEN too short -> admin is off (404 everywhere) and the startup log explains why
OP=${ADMIN_OFF_PORT:-8092}; OB=http://localhost:$OP; OD=$(mktemp -d); OL=$OD/log
PORT=$OP CACHE_DIR=$OD/c ADMIN_TOKEN=tooshort node "$(dirname "$0")/../server/server.mjs" >$OL 2>&1 &
OPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $OB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
chk admin-off-page "$(curl -s -o /dev/null -w '%{http_code}' $OB/admin)" '404'
chk admin-off-page-html "$(curl -s -o /dev/null -w '%{http_code}' $OB/admin.html)" '404'
chk admin-off-api "$(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer tooshort' $OB/api/admin/status)" '404'
chk admin-off-api-post "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer tooshort' -H "$JSON" -d '{}' $OB/api/admin/cache/clear)" '404'
chk admin-off-app-works "$(curl -s -o /dev/null -w '%{http_code}' $OB/)" '200'
chk admin-off-log-note "$(cat $OL)" 'ADMIN_TOKEN is set but only 8 characters'
chk admin-off-log-no-token "$(grep -c tooshort $OL)" '^0$'
kill $OPID 2>/dev/null; wait $OPID 2>/dev/null; rm -rf "$OD"
# Third instance: per-IP lockout (TRUST_PROXY so each check can use its own client IP) and Basic auth in front
LP=${ADMIN_LOCK_PORT:-8093}; LB=http://localhost:$LP; LD=$(mktemp -d)
PORT=$LP CACHE_DIR=$LD TRUST_PROXY=true ADMIN_TOKEN=$T BASIC_AUTH_USER=bu BASIC_AUTH_PASS=bp node "$(dirname "$0")/../server/server.mjs" >/dev/null 2>&1 &
LPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $LB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
chk basic-page-needs-basic "$(curl -s -o /dev/null -w '%{http_code}' $LB/admin)" '401'
chk basic-page-with-basic "$(curl -s -o /dev/null -w '%{http_code}' -u bu:bp $LB/admin)" '200'
chk basic-api-bearer-ok "$(curl -s -w ' %{http_code}' -H "Authorization: Bearer $T" -H 'CF-Connecting-IP: 198.51.100.50' $LB/api/admin/status)" '"version":.* 200$'
chk basic-api-no-creds "$(curl -s -o /dev/null -w '%{http_code}' $LB/api/admin/status)" '401'
chk basic-rest-of-site "$(curl -s -o /dev/null -w '%{http_code}' $LB/api/config)" '401'
IPA='CF-Connecting-IP: 198.51.100.7'; IPB='CF-Connecting-IP: 198.51.100.8'
lk(){ curl -s -o /dev/null -w '%{http_code}' -H "$1" -H "Authorization: Bearer $2" $LB/api/admin/status; }
codes=""; for n in 1 2 3 4 5; do codes="$codes $(lk "$IPA" "bad-token-bad-token-bad-token-$n")"; done
chk lockout-sequence "$codes" '^ 401 401 401 401 429$'
chk lockout-good-token-refused "$(lk "$IPA" "$T")" '429'
chk lockout-retry-after "$(curl -s -D - -o /dev/null -H "$IPA" -H "Authorization: Bearer $T" $LB/api/admin/status | tr -d '\r')" 'Retry-After: [0-9]'
chk lockout-other-ip-ok "$(lk "$IPB" "$T")" '200'
chk lockout-reset "$(curl -s -w ' %{http_code}' -X POST -H "$IPB" -H "Authorization: Bearer $T" -H "$JSON" -d '{}' $LB/api/admin/ratelimit/reset)" '"adminLockouts":1}.* 200$'
chk lockout-cleared "$(lk "$IPA" "$T")" '200'
kill $LPID 2>/dev/null; wait $LPID 2>/dev/null; rm -rf "$LD"
fi
# ---- AI consensus (own server instance, AI_CONSENSUS=3) ----
CP=${CONSENSUS_PORT:-8091}; CB=http://localhost:$CP; CD=$(mktemp -d)
PORT=$CP CACHE_DIR=$CD AI_CONSENSUS=3 AI_BASE_URL=http://127.0.0.1:9102/v1 AI_MODEL=testmodel \
  AI_FALLBACK_BASE_URL=http://127.0.0.1:9104/v1 AI_FALLBACK_MODEL=fbmodel node "$(dirname "$0")/../server/server.mjs" >/dev/null 2>&1 &
CPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $CB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
chk consensus-config "$(curl -s $CB/api/config)" '"vision":false,"consensus":3}'
H=$(curl -s -D - -X POST $CB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"Explain theta CONSENSUS"}]}' | tr -d '\r')
chk consensus-header "$H" 'X-AI-Consensus: 3'
chk consensus-upstream "$H" 'X-AI-Upstream: primary'
chk consensus-picks-near-identical-pair "$H" 'loses \(each\|every\) day'
chk consensus-rejects-outlier "$(echo "$H" | grep -c -i banana)" '^0$'
chk consensus-plain-question "$(curl -s -D - -X POST $CB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"hello"}]}' | tr -d '\r')" 'X-AI-Consensus: 3'
chk consensus-all-fail-falls-back "$(curl -s -D - -X POST $CB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"please FAIL"}]}' | tr -d '\r')" 'X-AI-Upstream: fallback'
kill $CPID 2>/dev/null; wait $CPID 2>/dev/null; rm -rf "$CD"
# ---- Stock check: fundamentals from SEC filings + Alpha Vantage statement tools (own instance, SEC_CONTACT_EMAIL set) ----
FP=${FUND_PORT:-8094}; FB=http://localhost:$FP; FD=$(mktemp -d)
PORT=$FP CACHE_DIR=$FD AV_API_KEY=TESTKEY AV_BASE_URL=http://127.0.0.1:9101/ AV_DAILY_BUDGET=12 AV_RESERVE=5 AV_PER_MINUTE=100 AV_RETRY_BASE_MS=200 \
  SEC_CONTACT_EMAIL=tester@example.com SEC_BASE_URL=http://127.0.0.1:9103 SEC_DATA_URL=http://127.0.0.1:9103 ADMIN_TOKEN=$T node "$(dirname "$0")/../server/server.mjs" >/dev/null 2>&1 &
FPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $FB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
jv(){ node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(String(eval(process.argv[1])))}catch(e){console.log("ERR "+e.message)}})' "$1"; }
sh_hits(){ curl -s http://127.0.0.1:9103/hits | sed -n 's/.*"hits":\([0-9]*\).*/\1/p'; }
chk config-fundamentals-sec "$(curl -s $FB/api/config)" '"fundamentals":"sec"'
H0=$(sh_hits)
FH=$(curl -s -D /tmp/fund-h.$$ -o /tmp/fund-b.$$ -w '%{http_code}' "$FB/api/fundamentals?symbol=fundco"); F=$(cat /tmp/fund-b.$$)
chk fund-ok-status "$FH" '^200$'
chk fund-miss-header "$(tr -d '\r' </tmp/fund-h.$$)" 'X-Cache: miss'
chk fund-meta "$(echo "$F" | jv '[j.v,j.sym,j.name,j.industry,j.source,j.fyEnd].join("|")')" '^1|FUNDCO|FundCo Industries Inc|Services-Prepackaged Software|sec|12-31$'
chk fund-tenk "$(echo "$F" | jv 'j.tenK.date+" "+j.tenK.url')" '^2026-02-20 https://www.sec.gov/Archives/edgar/data/1999999/000199999926000010/fundco-20251231.htm$'
chk fund-lengths "$(echo "$F" | jv 'j.annual.length+" "+j.quarterly.length')" '^2 8$'
chk fund-annual-rev-ni "$(echo "$F" | jv 'j.annual[0].end+" "+j.annual[0].rev+" "+j.annual[0].ni+" "+j.annual[1].end+" "+j.annual[1].rev+" "+j.annual[1].ni')" '^2025-12-31 540000000 55000000 2024-12-31 460000000 46000000$'
chk fund-annual-other "$(echo "$F" | jv '[j.annual[0].opInc,j.annual[0].capex,j.annual[0].intExp,j.annual[0].ocf,j.annual[0].eps].join(" ")')" '^80000000 20000000 5000000 180000000 0.55$'
chk fund-q4-revenue-derived "$(echo "$F" | jv 'j.quarterly[0].end+" "+j.quarterly[0].rev')" '^2025-12-31 150000000$'
chk fund-q4-2024-revenue-derived "$(echo "$F" | jv 'j.quarterly[4].end+" "+j.quarterly[4].rev')" '^2024-12-31 130000000$'
chk fund-q-revenue-direct "$(echo "$F" | jv 'j.quarterly.slice(1,4).map(q=>q.end+":"+q.rev).join(" ")')" '^2025-09-30:140000000 2025-06-30:130000000 2025-03-31:120000000$'
chk fund-q-ni-restated-and-q4 "$(echo "$F" | jv 'j.quarterly.slice(0,4).map(q=>q.ni).join(" ")')" '^16000000 14000000 13000000 12000000$'
chk fund-q-ocf-ytd-differenced "$(echo "$F" | jv 'j.quarterly.map(q=>q.ocf).join(" ")')" '^60000000 50000000 40000000 30000000 45000000 35000000 30000000 25000000$'
chk fund-q-eps "$(echo "$F" | jv 'j.quarterly.slice(0,4).map(q=>q.eps).join(" ")')" '^0.16 0.14 0.13 0.12$'
chk fund-q-intexp-derived "$(echo "$F" | jv 'j.quarterly.slice(0,4).map(q=>q.intExp).join(" ")')" '^1300000 1200000 1300000 1200000$'
chk fund-q-capex-null "$(echo "$F" | jv 'j.quarterly[0].capex')" '^null$'
chk fund-debt-summed "$(echo "$F" | jv 'j.quarterly[0].debt+" "+j.annual[0].debt')" '^385000000 385000000$'
chk fund-debt-long-plus-short "$(echo "$F" | jv 'j.quarterly[1].debt')" '^360000000$'
chk fund-debt-reported-zero "$(echo "$F" | jv 'j.quarterly[3].debt')" '^0$'
chk fund-debt-missing-null "$(echo "$F" | jv 'j.annual[1].debt')" '^null$'
chk fund-cash-plus-short-term "$(echo "$F" | jv 'j.quarterly[0].cash+" "+j.annual[1].cash')" '^100000000 60000000$'
chk fund-balance "$(echo "$F" | jv '[j.annual[0].assets,j.annual[0].curAssets,j.annual[0].curLiab,j.annual[0].equity].join(" ")')" '^1050000000 300000000 200000000 400000000$'
chk fund-shares-fallbacks "$(echo "$F" | jv 'j.quarterly.slice(0,4).map(q=>q.shares).join(" ")')" '^50000000 49500000 49000000 48700000$'
chk fund-null-not-zero "$(echo "$F" | jv 'j.quarterly[1].equity')" '^null$'
chk fund-asof "$(echo "$F" | jv 'j.asOf')" '^20[0-9][0-9]-'
H1=$(sh_hits); chk fund-sec-calls-first "$((H1-H0))" '^3$'
chk fund-cache-hit-header "$(curl -s -D - -o /dev/null "$FB/api/fundamentals?symbol=FUNDCO" | tr -d '\r')" 'X-Cache: hit'
chk fund-cache-same-body "$(curl -s "$FB/api/fundamentals?symbol=FUNDCO" | jv 'j.annual[0].rev')" '^540000000$'
H2=$(sh_hits); chk fund-cached-no-extra-sec-hits "$H2" "^$H1\$"
chk fund-ua-contact "$(curl -s http://127.0.0.1:9103/hits)" 'tester@example.com'
chk fund-cache-group "$(curl -s -H "Authorization: Bearer $T" $FB/api/admin/status)" '"SEC_FUNDAMENTALS":{"files":1'
chk fund-cache-small "$(ls -l $FD/fund-0001999999.json | awk '{print ($5 < 20000) ? "small" : "big"}')" '^small$'
chk fund-unknown-404 "$(curl -s -w ' %{http_code}' "$FB/api/fundamentals?symbol=NOSUCH")" '"error":"not_found","note":"No SEC filings found for that ticker (funds and non-US companies often have none)\."} 404$'
chk fund-no-facts-404 "$(curl -s -w ' %{http_code}' "$FB/api/fundamentals?symbol=AAPL")" '"error":"not_found".* 404$'
chk fund-missing-symbol "$(curl -s -w ' %{http_code}' "$FB/api/fundamentals")" 'Invalid ticker.* 400$'
chk fund-post-404 "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$FB/api/fundamentals?symbol=FUNDCO")" '404'
chk fund-never-spends-av "$(curl -s $FB/api/config)" '"remaining":12,'
chk fund-counted-route "$(curl -s -H "Authorization: Bearer $T" $FB/api/admin/status)" '"/api/fundamentals":[1-9]'
# Alpha Vantage statement tools: allowed, spend one call each, cached for 7 days, slimmed, symbol only
fdq(){ curl -s -w ' %{http_code}' -X POST $FB/api/data "$@"; }
chk av-income "$(fdq -d '{"tool":"INCOME_STATEMENT","input":{"symbol":"fundav"}}')" '"totalRevenue":"1000".* 200$'
chk av-income-slim "$(curl -s -X POST $FB/api/data -d '{"tool":"INCOME_STATEMENT","input":{"symbol":"FUNDAV"}}' | grep -c -E 'grossProfit|costOfRevenue|researchAndDevelopment')" '^0$'
chk av-income-keeps-none-fields "$(curl -s -X POST $FB/api/data -d '{"tool":"INCOME_STATEMENT","input":{"symbol":"FUNDAV"}}' | jv 'j.annualReports[0].fiscalDateEnding+" "+j.quarterlyReports.length+" "+("interestExpense" in j.annualReports[0])')" '^2025-12-31 2 true$'
chk av-balance "$(fdq -d '{"tool":"BALANCE_SHEET","input":{"symbol":"FUNDAV"}}')" '"totalShareholderEquity":"2500".*"shortLongTermDebtTotal":"900".* 200$'
chk av-cashflow "$(fdq -d '{"tool":"CASH_FLOW","input":{"symbol":"FUNDAV"}}')" '"operatingCashflow":"200","capitalExpenditures":"50".* 200$'
chk av-earnings "$(fdq -d '{"tool":"EARNINGS","input":{"symbol":"FUNDAV"}}')" '"reportedEPS":"1.2","estimatedEPS":"1.1".* 200$'
chk av-earnings-slim "$(curl -s -X POST $FB/api/data -d '{"tool":"EARNINGS","input":{"symbol":"FUNDAV"}}' | grep -c -E 'junk|reportTime')" '^0$'
chk av-fund-spent-four "$(curl -s $FB/api/config)" '"remaining":8,'
chk av-fund-cached "$(curl -s -D - -o /dev/null -X POST $FB/api/data -d '{"tool":"CASH_FLOW","input":{"symbol":"FUNDAV"}}' | tr -d '\r')" 'X-Cache: hit'
chk av-fund-cached-no-budget "$(curl -s $FB/api/config)" '"remaining":8,'
chk av-fund-bad-symbol "$(fdq -d '{"tool":"BALANCE_SHEET","input":{"symbol":"A&B"}}')" 'Invalid ticker.* 400$'
chk av-fund-cache-groups "$(curl -s -H "Authorization: Bearer $T" $FB/api/admin/status)" '"INCOME_STATEMENT":{"files":1.*"BALANCE_SHEET":{"files":1\|"BALANCE_SHEET":{"files":1.*"INCOME_STATEMENT":{"files":1'
rm -f /tmp/fund-h.$$ /tmp/fund-b.$$
kill $FPID 2>/dev/null; wait $FPID 2>/dev/null; rm -rf "$FD"
# ---- Alpaca: no keys, concurrent first scans, wrong keys (own instances) ----
AT0=$(ah total); AOP=${ALPACA_OFF_PORT:-8095}; AOB=http://localhost:$AOP; AOD=$(mktemp -d)
env -u ALPACA_KEY_ID -u ALPACA_SECRET_KEY PORT=$AOP CACHE_DIR=$AOD node "$(dirname "$0")/../server/server.mjs" >/dev/null 2>&1 &
AOPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $AOB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
AOFF='"error":"alpaca_off","note":"Add your free Alpaca paper-trading API keys (ALPACA_KEY_ID, ALPACA_SECRET_KEY) to turn on the Breakout watch scanner\."} 501$'
chk alpaca-off-scan "$(curl -s -w ' %{http_code}' $AOB/api/scan)" "$AOFF"
chk alpaca-off-breakout "$(curl -s -w ' %{http_code}' "$AOB/api/breakout?symbol=BRKO")" "$AOFF"
chk alpaca-off-bars "$(curl -s -w ' %{http_code}' "$AOB/api/bars?symbol=BRKO")" "$AOFF"
chk alpaca-off-config "$(curl -s $AOB/api/config)" '"alpaca":false}$'
chk alpaca-off-no-scan-key "$(curl -s $AOB/api/config | grep -c '"scan"')" '^0$'
chk alpaca-off-no-upstream-calls "$(ah total)" "^$AT0\$"
kill $AOPID 2>/dev/null; wait $AOPID 2>/dev/null; rm -rf "$AOD"
AKP=${ALPACA_PORT:-8096}; AKB=http://localhost:$AKP; AKD=$(mktemp -d)
ALPACA_KEY_ID=MOCKKEYID0000000000 ALPACA_SECRET_KEY=MOCKSECRET0000000000000000000000000000 ALPACA_DATA_URL=http://127.0.0.1:9105 ALPACA_TRADING_URL=http://127.0.0.1:9105 \
  SCAN_MAX_PRICE=50 SCAN_TTL_MIN=5 PORT=$AKP CACHE_DIR=$AKD node "$(dirname "$0")/../server/server.mjs" >/dev/null 2>&1 &
AKPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $AKB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
chk alpaca-custom-range-config "$(curl -s $AKB/api/config)" '"scan":{"maxPrice":50,"minPrice":1}'
AC0=$(ah actives)
CW=""; for n in 1 2 3; do curl -s "$AKB/api/scan?all=1" -o /tmp/scan-c$n.$$ -D /tmp/scan-ch$n.$$ & CW="$CW $!"; done; wait $CW
chk scan-concurrent-one-upstream-run "$(( $(ah actives) - AC0 ))" '^1$'
chk scan-concurrent-same-answer "$(for n in 1 2 3; do jv 'j.asOf' </tmp/scan-c$n.$$; done | sort -u | wc -l | tr -d ' ')" '^1$'
chk scan-concurrent-headers "$(cat /tmp/scan-ch1.$$ /tmp/scan-ch2.$$ /tmp/scan-ch3.$$ | tr -d '\r' | grep -c 'X-Cache: miss')" '^1$'
chk scan-custom-max-price "$(jv 'j.items.map(i=>i.sym).sort().join()' </tmp/scan-c1.$$)" '^BIGC,BRKO,CALM,DRIFT,PRICEY$'
rm -f /tmp/scan-c?.$$ /tmp/scan-ch?.$$
kill $AKPID 2>/dev/null; wait $AKPID 2>/dev/null; rm -rf "$AKD"
ABP=${ALPACA_BAD_PORT:-8097}; ABB=http://localhost:$ABP; ABD=$(mktemp -d)
ALPACA_KEY_ID=MOCKKEYID0000000000 ALPACA_SECRET_KEY=wrongsecretwrongsecretwrongsecret ALPACA_DATA_URL=http://127.0.0.1:9105 ALPACA_TRADING_URL=http://127.0.0.1:9105 \
  PORT=$ABP CACHE_DIR=$ABD ADMIN_TOKEN=${ADMIN_TOKEN:-} node "$(dirname "$0")/../server/server.mjs" >/dev/null 2>&1 &
ABPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $ABB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
chk alpaca-badkeys-scan "$(curl -s -w ' %{http_code}' $ABB/api/scan)" '"error":"upstream","note":"Alpaca rejected the API keys. Check ALPACA_KEY_ID and ALPACA_SECRET_KEY\."} 502$'
chk alpaca-badkeys-bars "$(curl -s -w ' %{http_code}' "$ABB/api/bars?symbol=BRKO")" '"error":"upstream".* 502$'
if [ ${#T} -ge 24 ]; then
  ABS=$(curl -s -H "Authorization: Bearer $T" $ABB/api/admin/status)
  chk alpaca-badkeys-admin-error "$ABS" '"lastOk":null,"lastError":{"at":"20[^"]*","message":"Alpaca rejected the API keys (HTTP 403)"}'
  chk alpaca-badkeys-admin-no-secret "$(echo "$ABS" | grep -c 'wrongsecret\|MOCKKEYID0000000000')" '^0$'
fi
kill $ABPID 2>/dev/null; wait $ABPID 2>/dev/null; rm -rf "$ABD"
# ---- Keys and settings: saved in the app, applied live, persisted, reset (own instance, no keys in its environment) ----
if [ ${#T} -ge 24 ]; then
SP=${SETTINGS_PORT:-8098}; SB=http://localhost:$SP; SA=$SB/api/admin; SD=$(mktemp -d); mkdir -p $SD/data; SJ='Content-Type: application/json'
AL_ID=MOCKKEYID0000000000; AL_SEC=MOCKSECRET0000000000000000000000000000; AVK=AVKEY_abcdef123456WXYZ
sinst(){ env -u ALPACA_KEY_ID -u ALPACA_SECRET_KEY -u AV_API_KEY -u FRED_API_KEY -u AI_BASE_URL -u AI_MODEL -u AI_API_KEY -u AI_FALLBACK_BASE_URL -u AI_FALLBACK_MODEL -u AI_VISION_MODEL -u AI_CONSENSUS \
  -u SEC_CONTACT_EMAIL -u SETTINGS_FILE -u SCAN_MIN_PRICE -u SCAN_MAX_PRICE -u AV_DAILY_BUDGET -u AV_RESERVE \
  PORT=$SP CACHE_DIR=$SD/data/cache ADMIN_TOKEN=$T ALPACA_DATA_URL=http://127.0.0.1:9105 ALPACA_TRADING_URL=http://127.0.0.1:9105 ALPACA_RETRY_BASE_MS=200 "$@" \
  node "$(dirname "$0")/../server/server.mjs" >>$SD/log 2>&1 &
  SPID=$!; i=0; while [ $i -lt 50 ] && ! curl -s $SB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done; }
sstop(){ kill $SPID 2>/dev/null; wait $SPID 2>/dev/null; }
sg(){ curl -s -w ' %{http_code}' -H "Authorization: Bearer $T" "$@"; }
sput(){ curl -s -w ' %{http_code}' -X PUT -H "Authorization: Bearer $T" -H "$SJ" "$@" $SA/settings; }
spost(){ p=$1; shift; curl -s -w ' %{http_code}' -X POST -H "Authorization: Bearer $T" -H "$SJ" "$@" $SA$p; }
srow(){ curl -s -H "Authorization: Bearer $T" $SA/settings | jv "j.find(x=>x.key==='$1').$2"; }
body(){ sed 's/ [0-9][0-9][0-9]$//'; }
cfg(){ curl -s $SB/api/config | jv "$1"; }
sinst
chk set-get-no-token "$(curl -s -w ' %{http_code}' $SA/settings)" '401$'
chk set-get-wrong-token "$(curl -s -w ' %{http_code}' -H 'Authorization: Bearer wrong-token-wrong-token-wrong' $SA/settings)" '401$'
chk set-put-no-token "$(curl -s -w ' %{http_code}' -X PUT -H "$SJ" -d '{}' $SA/settings)" '401$'
chk set-get-ok "$(sg -D $SD/h $SA/settings | tail -c 4)" '200$'
chk set-get-no-store "$(tr -d '\r' <$SD/h)" 'Cache-Control: no-store'
SL=$(curl -s -H "Authorization: Bearer $T" $SA/settings)
chk set-list-fields "$(echo "$SL" | jv 'Object.keys(j[0]).slice(0,8).join()')" '^key,label,group,secret,value,source,editable,note$'
chk set-list-editable-count "$(echo "$SL" | jv 'j.filter(x=>x.editable).length')" '^18$'
chk set-list-editable-keys "$(echo "$SL" | jv 'j.filter(x=>x.editable).map(x=>x.key).sort().join()')" '^AI_API_KEY,AI_BASE_URL,AI_CONSENSUS,AI_FALLBACK_API_KEY,AI_FALLBACK_BASE_URL,AI_FALLBACK_MODEL,AI_MODEL,AI_VISION_MODEL,ALPACA_KEY_ID,ALPACA_SECRET_KEY,AV_API_KEY,AV_DAILY_BUDGET,AV_RESERVE,FRED_API_KEY,SCAN_MAX_PRICE,SCAN_MIN_PRICE,SEC_CONTACT_EMAIL,TUNNEL_TOKEN$'
chk set-list-secrets "$(echo "$SL" | jv 'j.filter(x=>x.secret&&x.editable).map(x=>x.key).sort().join()')" '^AI_API_KEY,AI_FALLBACK_API_KEY,ALPACA_KEY_ID,ALPACA_SECRET_KEY,AV_API_KEY,FRED_API_KEY,TUNNEL_TOKEN$'
chk set-list-groups "$(echo "$SL" | jv 'j.filter(x=>x.editable).map(x=>x.group).filter((g,i,a)=>a.indexOf(g)===i).join()')" '^Market data,Scanner,AI tutor,Limits,Publishing$'
chk set-list-fixed-readonly "$(echo "$SL" | jv 'j.filter(x=>!x.editable).map(x=>x.key).join()')" '^ADMIN_TOKEN,BASIC_AUTH_USER,BASIC_AUTH_PASS,TRUST_PROXY,PORT,CACHE_DIR,SETTINGS_FILE,RATE_LIMIT_AI,RATE_LIMIT_DATA,RATE_LIMIT_WINDOW_MS$'
chk set-list-tunnel-token-editable "$(echo "$SL" | jv 'var r=j.find(x=>x.key==="TUNNEL_TOKEN");[r.editable,r.secret,r.group,r.label,r.source,r.value,r.input].join("|")')" '^true|true|Publishing|Cloudflare tunnel token|unset|not set|password$'
chk set-list-admin-token-masked "$(echo "$SL" | jv 'j.find(x=>x.key==="ADMIN_TOKEN").value')" '^set (••••'"$(printf %s "$T" | tail -c 4)"')$'
chk set-list-admin-token-not-in-list "$(echo "$SL" | grep -cF "$T")" '^0$'
chk set-list-defaults "$(echo "$SL" | jv '["AV_DAILY_BUDGET","AV_RESERVE","AI_CONSENSUS","SCAN_MIN_PRICE","SCAN_MAX_PRICE"].map(k=>{const r=j.find(x=>x.key===k);return r.value+":"+r.source}).join()')" '^25:default,5:default,1:default,1:default,20:default$'
chk set-list-unset "$(echo "$SL" | jv 'j.find(x=>x.key==="ALPACA_KEY_ID").source+"|"+j.find(x=>x.key==="ALPACA_KEY_ID").value+"|"+j.find(x=>x.key==="AI_MODEL").source')" '^unset|not set|unset$'
chk set-file-default-location "$(echo "$SL" | jv 'j.find(x=>x.key==="SETTINGS_FILE").value')" "^$SD/data/settings.json\$"
chk set-config-alpaca-off "$(curl -s $SB/api/config)" '"alpaca":false}$'
# bad input: 400, a friendly message per field, and nothing saved or applied
BADP=$(sput -d '{"values":{"ALPACA_KEY_ID":"bad key!","SEC_CONTACT_EMAIL":"nope","AV_DAILY_BUDGET":"5000","AI_BASE_URL":"ftp://x.example"}}')
chk set-put-invalid-400 "$BADP" '400$'
chk set-put-invalid-fields "$(echo "$BADP" | body | jv 'Object.keys(j.error.fields).sort().join()+"|"+j.error.message')" '^AI_BASE_URL,ALPACA_KEY_ID,AV_DAILY_BUDGET,SEC_CONTACT_EMAIL|Some settings need fixing. Nothing was saved.$'
chk set-put-invalid-email-message "$(echo "$BADP" | body | jv 'j.error.fields.SEC_CONTACT_EMAIL')" 'does not look like an email'
chk set-put-invalid-range-message "$(echo "$BADP" | body | jv 'j.error.fields.AV_DAILY_BUDGET')" 'from 1 to 1000'
chk set-put-invalid-no-file "$([ -e $SD/data/settings.json ] && echo file || echo none)" '^none$'
chk set-put-invalid-unchanged "$(srow ALPACA_KEY_ID source)|$(srow SEC_CONTACT_EMAIL source)|$(srow AV_DAILY_BUDGET source)" '^unset|unset|default$'
MIX=$(sput -d '{"values":{"AI_MODEL":"okmodel","AV_RESERVE":"abc"}}')
chk set-put-all-or-nothing "$MIX" '"AV_RESERVE":.* 400$'
chk set-put-all-or-nothing-valid-one-not-saved "$(srow AI_MODEL source)|$(cfg 'j.ai')" '^unset|null$'
chk set-put-readonly-refused "$(sput -d '{"values":{"ADMIN_TOKEN":"x"}}')" 'only be changed in .env.* 400$'
chk set-put-unknown-refused "$(sput -d '{"values":{"AV_BASE_URL":"http://x.example"}}')" '"AV_BASE_URL":"Unknown setting\.".* 400$'
chk set-put-cross-field "$(sput -d '{"values":{"AV_RESERVE":"30"}}')" 'daily calls (25).* 400$'
chk set-put-scan-range "$(sput -d '{"values":{"SCAN_MIN_PRICE":"25"}}')" 'must be less than the highest.* 400$'
chk set-put-bad-json "$(sput -d '{bad')" 'Invalid JSON.* 400$'
chk set-put-bad-shape "$(sput -d '{"values":["x"]}')" '400$'
chk set-put-text-plain-415 "$(curl -s -w ' %{http_code}' -X PUT -H "Authorization: Bearer $T" -H 'Content-Type: text/plain' -d '{}' $SA/settings)" '415$'
chk set-put-origin-403 "$(sput -H 'Origin: http://evil.example' -d '{"values":{"AI_MODEL":"evilmodel"}}')" '403$'
chk set-put-origin-nothing-saved "$(srow AI_MODEL source)" '^unset$'
chk set-test-origin-403 "$(spost /test/alpaca -H 'Origin: http://evil.example' -d '{}')" '403$'
chk set-origin-same-ok "$(sput -H "Origin: $SB" -d '{"values":{}}')" '"applied":\[\].* 200$'
chk set-post-405 "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $T" -H "$SJ" -d '{}' $SA/settings)" '^405$'
chk set-delete-405 "$(curl -s -D - -o /dev/null -X DELETE -H "Authorization: Bearer $T" $SA/settings | tr -d '\r')" 'Allow: GET, PUT'
chk set-test-alpaca-without-keys "$(spost /test/alpaca -d '{}')" '"ok":false,"error":"Save both the Alpaca key ID and the secret key first\..* 200$'
# save the Alpaca keys: the scanner switches on at once, no restart
AC0=$(ah account)
PV=$(sput -d "{\"values\":{\"ALPACA_KEY_ID\":\"$AL_ID\",\"ALPACA_SECRET_KEY\":\"$AL_SEC\"}}")
chk set-put-ok "$PV" '"ok":true,"applied":\["ALPACA_KEY_ID","ALPACA_SECRET_KEY"\],"settings":\[.* 200$'
chk set-put-returns-list "$(echo "$PV" | body | jv 'j.settings.length+" "+j.settings.find(x=>x.key==="ALPACA_KEY_ID").source')" '^28 app$'
chk set-live-config-alpaca "$(curl -s $SB/api/config)" '"alpaca":true,"scan":{"maxPrice":20,"minPrice":1}}$'
chk set-masked-key-id "$(srow ALPACA_KEY_ID value)" '^set (••••0000)$'
chk set-masked-secret-no-tail "$(srow ALPACA_SECRET_KEY value)" '^set (••••)$'
SC=$(curl -s -w ' %{http_code}' "$SB/api/scan?all=1")
chk set-live-scan-works "$SC" ' 200$'
chk set-live-scan-items "$(echo "$SC" | body | jv 'j.items.map(i=>i.sym).join()')" '^BRKO,DRIFT,CALM$'
chk set-live-breakout-works "$(curl -s -w ' %{http_code}' "$SB/api/breakout?symbol=BRKO")" ' 200$'
chk set-live-bars-works "$(curl -s -w ' %{http_code}' "$SB/api/bars?symbol=BRKO")" ' 200$'
ST=$(curl -s -H "Authorization: Bearer $T" $SA/status)
chk set-live-admin-status-alpaca "$ST" '"alpaca":{"configured":true,"lastOk":"20'
chk set-live-features "$ST" '"alpaca":true}'
chk set-log-names-only "$ST" 'admin: settings changed ALPACA_KEY_ID,ALPACA_SECRET_KEY from'
chk set-secrets-not-in-responses "$(printf '%s\n%s\n%s\n%s\n%s\n' "$PV" "$SC" "$ST" "$(curl -s -H "Authorization: Bearer $T" $SA/settings)" "$(curl -s $SB/api/config)" | grep -c 'MOCKKEYID0000000000\|MOCKSECRET')" '^0$'
chk set-secrets-not-in-log "$(grep -c 'MOCKKEYID0000000000\|MOCKSECRET' $SD/log)" '^0$'
# test keys against the mock (GET /v2/account)
TA=$(spost /test/alpaca -d '{}')
chk set-test-alpaca-ok "$TA" '"ok":true,"status":"ACTIVE","paper":false} 200$'
chk set-test-alpaca-hit-mock "$(( $(ah account) - AC0 ))" '^1$'
chk set-test-alpaca-no-echo "$(echo "$TA" | grep -c 'MOCK\|PAMOCK\|acct-1')" '^0$'
chk set-test-av-no-spend "$(spost /test/av -d '{}')" '"ok":false,"checked":false,"message":"No Alpha Vantage key is set yet\."} 200$'
# wrong secret: the test says so, and the finished scan was dropped, so the new keys are really in use
sput -d '{"values":{"ALPACA_SECRET_KEY":"wrongsecretwrongsecret"}}' >/dev/null
TB=$(spost /test/alpaca -d '{}')
chk set-test-alpaca-rejected "$TB" '"ok":false,"paper":false,"error":"Alpaca rejected these keys\..* 200$'
chk set-test-alpaca-rejected-no-echo "$(echo "$TB" | grep -c 'wrongsecret\|MOCKKEYID')" '^0$'
chk set-new-keys-drop-scan-cache "$(curl -s -w ' %{http_code}' $SB/api/scan)" '"error":"upstream","note":"Alpaca rejected the API keys.* 502$'
chk set-badkeys-admin-error-no-secret "$(curl -s -H "Authorization: Bearer $T" $SA/status | grep -c 'wrongsecret\|MOCKKEYID0000000000')" '^0$'
sput -d "{\"values\":{\"ALPACA_SECRET_KEY\":\"$AL_SEC\"}}" >/dev/null
chk set-fixed-keys-scan-again "$(curl -s -w ' %{http_code}' "$SB/api/scan")" ' 200$'
chk set-fixed-keys-error-cleared "$(curl -s -H "Authorization: Bearer $T" $SA/status)" '"lastError":null'
# persistence: settings.json is next to the cache folder, private, and survives cache clearing and a restart
chk set-file-mode-600 "$(ls -l $SD/data/settings.json | cut -c1-10)" '^-rw-------$'
chk set-file-not-in-cache "$(ls $SD/data/cache | grep -c settings)" '^0$'
chk set-file-no-temp-left "$(ls -A $SD/data | grep -c 'tmp')" '^0$'
chk set-file-format "$(jv 'j.v+" "+Object.keys(j.values).sort().join()' <$SD/data/settings.json)" '^1 ALPACA_KEY_ID,ALPACA_SECRET_KEY$'
chk set-cache-clear-keeps-settings "$(spost /cache/clear -d '{}' >/dev/null; [ -f $SD/data/settings.json ] && echo kept)" '^kept$'
sstop; sinst
chk set-persist-config "$(curl -s $SB/api/config)" '"alpaca":true,"scan":{"maxPrice":20,"minPrice":1}}$'
chk set-persist-source "$(srow ALPACA_KEY_ID source)|$(srow ALPACA_SECRET_KEY source)" '^app|app$'
chk set-persist-scan-works "$(curl -s -w ' %{http_code}' $SB/api/scan)" ' 200$'
chk set-persist-startup-log "$(cat $SD/log)" 'settings saved in the app (override .env): ALPACA_KEY_ID,ALPACA_SECRET_KEY'
chk set-persist-file-mode "$(ls -l $SD/data/settings.json | cut -c1-10)" '^-rw-------$'
# reset: back to unset, scanner off again, secrets gone from the file
RS=$(sput -d '{"reset":["ALPACA_KEY_ID","ALPACA_SECRET_KEY"]}')
chk set-reset-ok "$RS" '"applied":\["ALPACA_KEY_ID","ALPACA_SECRET_KEY"\].* 200$'
chk set-reset-unset "$(srow ALPACA_KEY_ID source)|$(srow ALPACA_KEY_ID value)|$(srow ALPACA_SECRET_KEY source)" '^unset|not set|unset$'
chk set-reset-config-alpaca-off "$(curl -s $SB/api/config)" '"alpaca":false}$'
chk set-reset-scan-off "$(curl -s -w ' %{http_code}' $SB/api/scan)" '"error":"alpaca_off".* 501$'
chk set-reset-file-clean "$(grep -c 'MOCKKEYID\|MOCKSECRET' $SD/data/settings.json)" '^0$'
chk set-reset-file-mode "$(ls -l $SD/data/settings.json | cut -c1-10)" '^-rw-------$'
chk set-reset-again-noop "$(sput -d '{"reset":["ALPACA_KEY_ID"]}')" '"applied":\[\].* 200$'
sstop
# precedence over .env, live limits, SEC, AV and AI settings (second start of the same instance, now with .env values)
sinst ALPACA_KEY_ID=$AL_ID ALPACA_SECRET_KEY=$AL_SEC SCAN_MAX_PRICE=50 AV_DAILY_BUDGET=40
chk set-env-source "$(srow ALPACA_KEY_ID source)|$(srow SCAN_MAX_PRICE source)|$(srow SCAN_MAX_PRICE value)|$(srow AV_DAILY_BUDGET value)" '^env|env|50|40$'
chk set-env-config "$(curl -s $SB/api/config)" '"alpaca":true,"scan":{"maxPrice":50,"minPrice":1}}$'
chk set-env-scan-includes-pricey "$(curl -s "$SB/api/scan?all=1" | jv 'j.items.map(i=>i.sym).sort().join()')" '^BIGC,BRKO,CALM,DRIFT,PRICEY$'
SR=$(sput -d '{"values":{"SCAN_MIN_PRICE":"2","SCAN_MAX_PRICE":"30"}}')
chk set-app-beats-env "$SR" '"applied":\["SCAN_MIN_PRICE","SCAN_MAX_PRICE"\].* 200$'
chk set-app-beats-env-source "$(srow SCAN_MAX_PRICE source)|$(srow SCAN_MAX_PRICE value)" '^app|30$'
chk set-app-beats-env-config "$(curl -s $SB/api/config)" '"scan":{"maxPrice":30,"minPrice":2}}$'
chk set-price-change-drops-scan "$(curl -s "$SB/api/scan?all=1" | jv 'j.items.map(i=>i.sym).sort().join()+"|"+j.filter')" '^BRKO,CALM,DRIFT|.*\$2 to \$30'
chk set-scan-min-above-env-max-refused "$(sput -d '{"values":{"SCAN_MIN_PRICE":"40"}}')" '"SCAN_MIN_PRICE":"The lowest price (40) must be less than the highest (30)\..* 400$'
chk set-scan-config-unchanged-after-refusal "$(curl -s $SB/api/config)" '"scan":{"maxPrice":30,"minPrice":2}}$'
sput -d '{"reset":["SCAN_MAX_PRICE"]}' >/dev/null
chk set-reset-back-to-env "$(srow SCAN_MAX_PRICE source)|$(cfg 'j.scan.maxPrice+" "+j.scan.minPrice')" '^env|50 2$'
sput -d '{"reset":["SCAN_MIN_PRICE"]}' >/dev/null
chk set-reset-min-default "$(srow SCAN_MIN_PRICE source)|$(cfg 'j.scan.minPrice')" '^default|1$'
# Alpha Vantage: key and limits apply live, no call is made, the key is masked
chk set-av-off-first "$(cfg 'j.data')" '^false$'
AVR=$(sput -d "{\"values\":{\"AV_API_KEY\":\"$AVK\",\"AV_RESERVE\":\"3\"}}")
chk set-av-put "$AVR" '"applied":\["AV_API_KEY","AV_RESERVE"\].* 200$'
chk set-av-live-config "$(cfg 'JSON.stringify(j.data)')" '^{"enabled":true,"budget":40,"remaining":40,"reserve":3,"news":true}$'
chk set-av-masked "$(srow AV_API_KEY value)" '^set (••••WXYZ)$'
chk set-av-not-in-responses "$(printf '%s\n%s\n%s\n' "$AVR" "$(curl -s -H "Authorization: Bearer $T" $SA/settings)" "$(curl -s -H "Authorization: Bearer $T" $SA/status)" | grep -c 'AVKEY_abcdef')" '^0$'
chk set-av-reserve-over-budget "$(sput -d '{"values":{"AV_RESERVE":"41"}}')" 'daily calls (40).* 400$'
chk set-av-budget-under-reserve "$(sput -d '{"values":{"AV_DAILY_BUDGET":"2"}}')" '"AV_DAILY_BUDGET":"Must be at least the calls kept in reserve (3).* 400$'
chk set-av-budget-live "$(sput -d '{"values":{"AV_DAILY_BUDGET":"50"}}' >/dev/null; cfg 'j.data.budget+" "+j.data.remaining')" '^50 50$'
chk set-test-av-key-set-no-spend "$(spost /test/av -d '{}')" '"ok":true,"checked":false,"message":"A key is saved\. It will be checked the first time market data is used.* 200$'
# SEC email switches on insiders + fundamentals; a blank saved value turns it off even though .env is empty
chk set-sec-off-first "$(cfg 'j.sec+" "+j.fundamentals')" '^false av$'
sput -d '{"values":{"SEC_CONTACT_EMAIL":"me@example.com"}}' >/dev/null
chk set-sec-live "$(cfg 'j.sec+" "+j.fundamentals')" '^true sec$'
sput -d '{"values":{"SEC_CONTACT_EMAIL":""}}' >/dev/null
chk set-sec-blank-turns-off "$(cfg 'j.sec')|$(srow SEC_CONTACT_EMAIL source)" '^false|app$'
# AI tutor: settings apply live; health and circuit start clean after a change
chk set-ai-off-first "$(cfg 'j.ai')" '^null$'
sput -d '{"values":{"AI_BASE_URL":"http://127.0.0.1:9102/v1","AI_MODEL":"testmodel2"}}' >/dev/null
chk set-ai-live-config "$(cfg 'j.ai.model+" "+j.ai.consensus+" "+j.ai.fallback')" '^testmodel2 1 null$'
chk set-ai-live-chat "$(curl -s -X POST $SB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"What is theta?"}]}')" 'mock(testmodel2, max=700, n=1): What is theta'
curl -s -o /dev/null -X POST $SB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"please FAIL"}]}'
chk set-ai-health-recorded "$(curl -s -H "Authorization: Bearer $T" $SA/status | jv 'j.ai.primary.samples')" '^[1-9]$'
sput -d '{"values":{"AI_MODEL":"testmodel3","AI_CONSENSUS":"3"}}' >/dev/null
chk set-ai-health-reset "$(curl -s -H "Authorization: Bearer $T" $SA/status | jv 'j.ai.primary.samples+" "+j.ai.primary.failRate+" "+j.ai.primary.latencyMs+" "+j.ai.circuit.open')" '^0 0 null false$'
chk set-ai-consensus-live "$(cfg 'j.ai.model+" "+j.ai.consensus')" '^testmodel3 3$'
chk set-ai-consensus-chat "$(curl -s -D - -o /dev/null -X POST $SB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"hello"}]}' | tr -d '\r')" 'X-AI-Consensus: 3'
chk set-ai-bad-url "$(sput -d '{"values":{"AI_BASE_URL":"javascript:alert(1)"}}')" 'http:// or https://.* 400$'
sput -d '{"reset":["AI_BASE_URL"]}' >/dev/null
chk set-ai-reset-turns-off "$(cfg 'j.ai')|$(curl -s -o /dev/null -w '%{http_code}' -X POST $SB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"hi"}]}')" '^null|404$'
chk set-file-mode-after-many-saves "$(ls -l $SD/data/settings.json | cut -c1-10)" '^-rw-------$'
chk set-secrets-not-in-log-at-end "$(grep -c 'MOCKKEYID0000000000\|MOCKSECRET\|wrongsecret\|AVKEY_abcdef' $SD/log)" '^0$'
sstop; rm -rf "$SD"
fi
# ---- Sequential "Test now" and the Ollama 500 hint (own instance; both models on the fake AI :9102) ----
if [ ${#T} -ge 24 ]; then
HP=${AIHINT_PORT:-8100}; HB=http://localhost:$HP; HA=$HB/api/admin; HD=$(mktemp -d); HJ='Content-Type: application/json'   # settings.json goes next to the cache folder, so keep that one inside its own temp folder
PORT=$HP CACHE_DIR=$HD/data/cache ADMIN_TOKEN=$T AI_BASE_URL=http://127.0.0.1:9102/v1 AI_MODEL=slow-main AI_FALLBACK_BASE_URL=http://127.0.0.1:9102/v1 AI_FALLBACK_MODEL=slow-500 \
  node "$(dirname "$0")/../server/server.mjs" >$HD/log 2>&1 &
HPID=$!
i=0; while [ $i -lt 50 ] && ! curl -s $HB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done
hpost(){ p=$1; shift; curl -s -w ' %{http_code}' -X POST -H "Authorization: Bearer $T" -H "$HJ" "$@" $HA$p; }
hstat(){ curl -s -H "Authorization: Bearer $T" $HA/status | jv "$1"; }
HINT='The model server returned an error. If you use Ollama on a small GPU, this often means it ran out of graphics memory while loading another model; try again, or use a smaller backup model.'
curl -s 'http://127.0.0.1:9102/stats?reset=1' >/dev/null
t0=$(date +%s%N); HT=$(hpost /ai/test -d '{}'); t1=$(date +%s%N)
chk aitest-main-ok "$HT" '"primary":{"ok":true,"ms":[0-9]*,"sample":"mock(slow-main'
chk aitest-backup-500-error "$HT" '"fallback":{"ok":false,"ms":[0-9]*,"error":"The AI model returned an error (500)\.","hint":"The model server returned an error\. If you use Ollama on a small GPU'
chk aitest-hint-text "$(echo "$HT" | sed 's/ [0-9][0-9][0-9]$//' | jv 'j.fallback.hint')" "^$HINT\$"
chk aitest-main-has-no-hint "$(echo "$HT" | sed 's/ [0-9][0-9][0-9]$//' | jv '"hint" in j.primary')" '^false$'
chk aitest-one-at-a-time "$(curl -s http://127.0.0.1:9102/stats | jv 'j.total+" "+j.maxInflight')" '^2 1$'
chk aitest-took-both-delays "$(( (t1 - t0) / 1000000 >= 780 ))" '^1$'
chk aitest-status-hint-backup "$(hstat 'j.ai.fallback.hint')" "^$HINT\$"
chk aitest-status-no-hint-main "$(hstat 'j.ai.primary.hint')" '^null$'
chk aitest-tutor-chat-ok "$(curl -s -X POST $HB/api/ai/chat/completions -d '{"model":"x","messages":[{"role":"user","content":"hi"}]}')" 'mock(slow-main'
chk aitest-circuit-reset-clears-hint "$(hpost /ai/circuit/reset -d '{}' >/dev/null; hstat 'j.ai.fallback.hint')" '^null$'
# main model failing with 500: the same hint on the main result and the status; a plain network error never gets the GPU hint
curl -s -o /dev/null -X PUT -H "Authorization: Bearer $T" -H "$HJ" -d '{"values":{"AI_MODEL":"slow-500"}}' $HA/settings
HT2=$(hpost /ai/test -d '{}' | sed 's/ [0-9][0-9][0-9]$//')
chk aitest-main-500-hint-both "$(echo "$HT2" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d),h=process.argv[1];console.log([j.primary.ok,j.primary.hint===h,j.fallback.ok,j.fallback.hint===h].join(" "))})' "$HINT")" '^false true false true$'
chk aitest-tutor-error-unchanged "$(curl -s -w ' %{http_code}' -X POST $HB/api/ai/chat/completions -d '{"messages":[{"role":"user","content":"hi"}]}')" '{"error":{"message":"The AI model returned an error (500)\."}} 502$'
chk aitest-main-500-status "$(hstat 'j.ai.primary.hint!==null&&j.ai.fallback.hint!==null')" '^true$'
curl -s -o /dev/null -X PUT -H "Authorization: Bearer $T" -H "$HJ" -d '{"values":{"AI_BASE_URL":"http://127.0.0.1:9/v1"}}' $HA/settings
HT3=$(hpost /ai/test -d '{}' | sed 's/ [0-9][0-9][0-9]$//')
chk aitest-unreachable-no-gpu-hint "$(echo "$HT3" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);console.log(j.primary.ok+" "+("hint" in j.primary)+" "+j.primary.error)})')" '^false false The AI model could not be reached\.$'
kill $HPID 2>/dev/null; wait $HPID 2>/dev/null; rm -rf "$HD"
fi

# ---- Cloudflare tunnel run by the app (own instance; CLOUDFLARED_BIN is the stub, so nothing touches the network) ----
if [ ${#T} -ge 24 ]; then
TP=${TUNNEL_PORT:-8099}; TB=http://localhost:$TP; TA=$TB/api/admin; TD=$(mktemp -d); mkdir -p $TD/data; TJ='Content-Type: application/json'
TBIN=$(cd "$(dirname "$0")" && pwd)/fake-cloudflared.mjs
mktok(){ node -e 'console.log(Buffer.from(JSON.stringify({a:"acct-xxxxxxxxxxxxxxxxxxxx",t:"00000000-0000-0000-0000-000000000000",s:process.argv[1]})).toString("base64"))' "$1"; }
TK_A=$(mktok good-AAAA-secret); TK_B=$(mktok good-BBBB-secret); TK_BAD=$(mktok nope-wrong-secret)
tinst(){ env -u TUNNEL_TOKEN PORT=$TP CACHE_DIR=$TD/data/cache ADMIN_TOKEN=$T CLOUDFLARED_BIN=$TBIN "$@" node "$(dirname "$0")/../server/server.mjs" >>$TD/log 2>&1 &
  TPID=$!; i=0; while [ $i -lt 50 ] && ! curl -s $TB/healthz | grep -q '"ok":true'; do i=$((i+1)); sleep 0.1; done; }
tstop(){ kill $TPID 2>/dev/null; wait $TPID 2>/dev/null; }
tget(){ curl -s -w ' %{http_code}' -H "Authorization: Bearer $T" "$@"; }
tput(){ curl -s -w ' %{http_code}' -X PUT -H "Authorization: Bearer $T" -H "$TJ" "$@" $TA/settings; }
tpost(){ p=$1; shift; curl -s -w ' %{http_code}' -X POST -H "Authorization: Bearer $T" -H "$TJ" "$@" $TA$p; }
tst(){ curl -s -H "Authorization: Bearer $T" $TA/status | jv "$1"; }
tsave(){ tput -d "{\"values\":{\"TUNNEL_TOKEN\":\"$1\"}}"; }
twait(){ i=0; while [ $i -lt ${2:-48} ]; do [ "$(tst "$1")" = true ] && { echo yes; return 0; }; i=$((i+1)); sleep 0.25; done; echo no; return 1; }
gone(){ i=0; while [ $i -lt 40 ]; do kill -0 $1 2>/dev/null || { echo gone; return 0; }; i=$((i+1)); sleep 0.2; done; echo alive; return 1; }
CONN='j.tunnel.state==="connected"&&j.tunnel.connections===4'
stubs(){ pgrep -f '^node .*fake-cloudflared.mjs tunnel' | wc -l | tr -d ' '; }
tinst
# 1. no token: off, nothing running
chk tunnel-off-status "$(tst 'JSON.stringify(j.tunnel)')" '^{"state":"off","connections":0,"startedAt":null,"restarts":0,"lastError":"","binary":"ok","version":"cloudflared version 2026.7.0-stub[^"]*","pid":null}$'
chk tunnel-off-log-empty "$(tget $TA/tunnel/log)" '^{"lines":\[\]} 200$'
chk tunnel-off-no-process "$(stubs)" '^0$'
chk tunnel-off-startup-log "$(cat $TD/log)" 'Cloudflare tunnel: off (add a token on the admin page'
chk tunnel-restart-needs-token "$(tpost /tunnel/restart -d '{}')" 'no tunnel token yet.* 409$'
CFG0=$(curl -s $TB/api/config)
# 2. validation: friendly refusal, nothing saved
for v in "short" "cloudflared service install $TK_A" "$(printf 'a%.0s' $(seq 1 90))!"; do
  chk "tunnel-put-refused" "$(tsave "$v")" 'Paste the token from Cloudflare: the long text after --token in the install command\..* 400$'
done
chk tunnel-put-refused-nothing-saved "$([ -e $TD/data/settings.json ] && echo file || echo none)|$(tst 'j.tunnel.state')" '^none|off$'
# 3. good token: connects within seconds, live, no restart of the app
PV=$(tsave "$TK_A")
chk tunnel-put-applied "$PV" '"ok":true,"applied":\["TUNNEL_TOKEN"\],"settings":\[.* 200$'
chk tunnel-connects-four "$(twait "$CONN" 40)" '^yes$'
ST=$(tget $TA/status); LG=$(tget $TA/tunnel/log); SL=$(tget $TA/settings)
PID1=$(echo "$ST" | sed 's/ 200$//' | jv 'j.tunnel.pid')
chk tunnel-status-fields "$(echo "$ST" | sed 's/ 200$//' | jv 'var t=j.tunnel;[t.state,t.connections,typeof t.startedAt,t.restarts,JSON.stringify(t.lastError),t.binary,typeof t.version,t.pid>0].join("|")')" '^connected|4|string|0|""|ok|string|true$'
chk tunnel-log-four-registered "$(echo "$LG" | sed 's/ 200$//' | jv 'j.lines.filter(l=>/Registered tunnel connection/.test(l.msg)).length')" '^4$'
chk tunnel-log-line-shape "$(echo "$LG" | sed 's/ 200$//' | jv 'Object.keys(j.lines[0]).join()')" '^t,msg$'
chk tunnel-process-running "$(kill -0 $PID1 2>/dev/null && echo up)" '^up$'
chk tunnel-one-process "$(stubs)" '^1$'
chk tunnel-token-row "$(echo "$SL" | sed 's/ 200$//' | jv 'var r=j.find(x=>x.key==="TUNNEL_TOKEN");[r.source,r.value,r.group].join("|")')" "^app|set (••••$(printf %s "$TK_A" | tail -c 4))|Publishing\$"
chk tunnel-log-says-connected "$(cat $TD/log)" 'tunnel: connected to Cloudflare'
chk tunnel-settings-log-names-only "$(cat $TD/log)" 'admin: settings changed TUNNEL_TOKEN from'
# the token is nowhere in what the server says: not in status, log, settings list, the PUT answer, /api/config or the server log
for what in status log settings put config serverlog; do
  case $what in status) X="$ST";; log) X="$LG";; settings) X="$SL";; put) X="$PV";; config) X="$(curl -s $TB/api/config)";; serverlog) X="$(cat $TD/log)";; esac
  chk "tunnel-no-token-in-$what" "$(printf '%s' "$X" | grep -cF -e "$TK_A" -e 'good-AAAA-secret')" '^0$'
done
chk tunnel-config-unchanged "$([ "$(curl -s $TB/api/config)" = "$CFG0" ] && echo same)" '^same$'
chk tunnel-config-no-tunnel-word "$(curl -s $TB/api/config | grep -ci 'tunnel\|cloudflare')" '^0$'
chk tunnel-settings-file-mode "$(ls -l $TD/data/settings.json | cut -c1-10)" '^-rw-------$'
# 4. a different good token restarts it: new process, old one gone
chk tunnel-change-put "$(tsave "$TK_B")" '"applied":\["TUNNEL_TOKEN"\].* 200$'
chk tunnel-change-reconnects "$(twait "$CONN && j.tunnel.pid!==$PID1" 48)" '^yes$'
chk tunnel-change-old-process-gone "$(gone $PID1)" '^gone$'
chk tunnel-change-one-process "$(stubs)" '^1$'
chk tunnel-same-token-noop "$(PIDB=$(tst 'j.tunnel.pid'); tput -d "{\"values\":{\"TUNNEL_TOKEN\":\"$TK_B\"}}" >/dev/null; sleep 0.5; [ "$(tst 'j.tunnel.pid')" = "$PIDB" ] && echo same)" '^same$'
# 5. a wrong token: retrying with the reason, and it keeps retrying (not crashing the app)
chk tunnel-bad-put "$(tsave "$TK_BAD")" '"applied":\["TUNNEL_TOKEN"\].* 200$'
chk tunnel-bad-retrying "$(twait 'j.tunnel.state==="retrying"&&/Unauthorized/.test(j.tunnel.lastError)' 40)" '^yes$'
chk tunnel-bad-last-error "$(tst 'j.tunnel.lastError')" '^Unauthorized: Invalid tunnel secret$'
chk tunnel-bad-zero-connections "$(tst 'j.tunnel.connections')" '^0$'
chk tunnel-bad-restarts-counted "$(twait 'j.tunnel.restarts>=1' 40)" '^yes$'
chk tunnel-bad-app-still-serves "$(curl -s -o /dev/null -w '%{http_code}' $TB/api/config)" '^200$'
chk tunnel-bad-no-token-in-status "$(tget $TA/status | grep -cF -e "$TK_BAD" -e 'nope-wrong-secret')" '^0$'
chk tunnel-bad-no-token-in-log "$(tget $TA/tunnel/log | grep -cF -e "$TK_BAD" -e 'nope-wrong-secret')" '^0$'
# 6. Restart button endpoint and its guards
chk tunnel-restart-ok "$(tpost /tunnel/restart -d '{}')" '"ok":true,"tunnel":{"state":"starting".* 200$'
chk tunnel-restart-then-retrying "$(twait 'j.tunnel.state==="retrying"' 40)" '^yes$'
chk tunnel-restart-origin-403 "$(tpost /tunnel/restart -H 'Origin: http://evil.example' -d '{}')" '403$'
chk tunnel-restart-get-405 "$(tget $TA/tunnel/restart)" '405$'
chk tunnel-log-post-405 "$(tpost /tunnel/log -d '{}')" '405$'
chk tunnel-log-needs-token "$(curl -s -w ' %{http_code}' $TA/tunnel/log)" '401$'
chk tunnel-restart-needs-token-401 "$(curl -s -w ' %{http_code}' -X POST -H "$TJ" -d '{}' $TA/tunnel/restart)" '401$'
# 7. good again, then reset: off at once, the process is gone and none is left over
tsave "$TK_A" >/dev/null
chk tunnel-good-again "$(twait "$CONN" 48)" '^yes$'
PID3=$(tst 'j.tunnel.pid')
RS=$(tput -d '{"reset":["TUNNEL_TOKEN"]}')
chk tunnel-reset-applied "$RS" '"applied":\["TUNNEL_TOKEN"\].* 200$'
chk tunnel-reset-off "$(tst 'j.tunnel.state+" "+j.tunnel.connections+" "+j.tunnel.pid+" "+JSON.stringify(j.tunnel.lastError)')" '^off 0 null ""$'
chk tunnel-reset-process-gone "$(gone $PID3)" '^gone$'
chk tunnel-reset-no-stub-left "$(stubs)" '^0$'
chk tunnel-reset-setting-unset "$(curl -s -H "Authorization: Bearer $T" $TA/settings | jv 'var r=j.find(x=>x.key==="TUNNEL_TOKEN");r.source+"|"+r.value')" '^unset|not set$'
chk tunnel-reset-file-clean "$(grep -cF -e "$TK_A" -e "$TK_B" -e "$TK_BAD" $TD/data/settings.json)" '^0$'
sleep 2.5
chk tunnel-reset-stays-off "$(tst 'j.tunnel.state+" "+j.tunnel.restarts')" '^off [0-9]*$'
chk tunnel-reset-no-stub-after-backoff "$(stubs)" '^0$'
tstop
# 8. .env token, then app beats .env, blank turns it off, reset returns to .env
tinst TUNNEL_TOKEN=$TK_A
chk tunnel-env-connects "$(twait "$CONN" 48)" '^yes$'
chk tunnel-env-source "$(curl -s -H "Authorization: Bearer $T" $TA/settings | jv 'var r=j.find(x=>x.key==="TUNNEL_TOKEN");r.source+"|"+r.value')" "^env|set (••••$(printf %s "$TK_A" | tail -c 4))\$"
chk tunnel-env-startup-log "$(cat $TD/log)" 'Cloudflare tunnel: token found, starting cloudflared'
PIDE=$(tst 'j.tunnel.pid')
tsave "$TK_B" >/dev/null
chk tunnel-app-beats-env "$(twait "$CONN && j.tunnel.pid!==$PIDE" 48)" '^yes$'
chk tunnel-app-beats-env-source "$(curl -s -H "Authorization: Bearer $T" $TA/settings | jv 'j.find(x=>x.key==="TUNNEL_TOKEN").source')" '^app$'
PIDF=$(tst 'j.tunnel.pid')
tsave "" >/dev/null
chk tunnel-blank-turns-off "$(tst 'j.tunnel.state+" "+j.tunnel.pid')" '^off null$'
chk tunnel-blank-process-gone "$(gone $PIDF)" '^gone$'
tput -d '{"reset":["TUNNEL_TOKEN"]}' >/dev/null
chk tunnel-reset-back-to-env "$(twait "$CONN" 48)" '^yes$'
chk tunnel-env-token-not-listed-anywhere "$( (tget $TA/status; tget $TA/settings; tget $TA/tunnel/log; curl -s $TB/api/config; cat $TD/log) | grep -cF -e "$TK_A" -e "$TK_B" -e good-AAAA -e good-BBBB)" '^0$'
tstop
# 9. a saved token survives a restart and connects by itself; stopping the app stops the tunnel too
tinst
tsave "$TK_B" >/dev/null; twait "$CONN" 48 >/dev/null; PIDP=$(tst 'j.tunnel.pid')
tstop
chk tunnel-sigterm-stops-child "$(gone $PIDP)" '^gone$'
chk tunnel-sigterm-logged "$(cat $TD/log)" 'SIGTERM received, shutting down'
chk tunnel-sigterm-no-stub-left "$(stubs)" '^0$'
tinst
chk tunnel-persisted-connects "$(twait "$CONN" 48)" '^yes$'
chk tunnel-persisted-source "$(curl -s -H "Authorization: Bearer $T" $TA/settings | jv 'j.find(x=>x.key==="TUNNEL_TOKEN").source')" '^app$'
PIDQ=$(tst 'j.tunnel.pid')
tstop
chk tunnel-final-child-gone "$(gone $PIDQ)" '^gone$'
chk tunnel-no-secret-in-server-log-at-end "$(grep -cF -e "$TK_A" -e "$TK_B" -e "$TK_BAD" -e good-AAAA -e good-BBBB -e nope-wrong $TD/log)" '^0$'
rm -rf "$TD"
fi

exit $fail
