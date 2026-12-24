# Payoff Lab

Payoff Lab is a self-hosted web app for learning options trading with lessons, a payoff builder and a paper-trading simulator. It is for beginners, and for people who want to run such a tool on their own computer with their own data keys and AI model.

**Education only. This is not financial advice, investment advice or a recommendation to buy or sell anything. It never places real trades.** Prices, scores, labels and AI answers can be wrong or out of date. Options can lose all of the money put into them.

![Three pages of Payoff Lab: the lessons, the payoff chart of a long call, and a running paper trade](docs/screenshots/app.png)

*SPRK is an invented stock.*

- **Learn**: 11 courses and 72 short lessons, each with its sources listed, plus a glossary. The newest course, *Testing a strategy honestly*, covers backtests, overfitting, win rates, forecast accuracy and AI claims.
- **Build**: a payoff lab for 28 strategies with live Greeks.
- **Simulate**: paper trading against an algorithmic market (GARCH volatility, jumps, earnings gaps, regimes), Monte Carlo odds broken down by path shape (rally, chop, crash...), exit plans, and real-history replays such as 2008 and 2020.
- **Strategy labs**: six hands-on experiments on made-up data: the win-rate illusion, overfitting, accuracy vs profit, average vs typical, why the average lies (outliers), and explore-or-exploit. The trade journal adds a report card with results split by market type.
- **Stocks**: a plain-English check of any US company in five steps (business, financials, valuation, insider and Congress filings, earnings), with simple rule-of-thumb labels that always show their exact rule. Financials come free from SEC filings on this server.
- **Signals**: a watchlist feed of what company insiders (SEC Form 4) and members of Congress (STOCK Act reports) disclose about the stocks you follow, with routine paperwork filtered out, a research-based strength score that down-weights people whose filings are mostly routine or late, each person's filing history, people who appear on more than one of your stocks, and optional headline tone (context only). Watch-only: it never copies or places trades.
- **Breakout watch** (optional): a scanner for small stocks (under $20 by default) that shows early signs of a big move, from free Alpaca data, with each stock's own track record and no promises about the future. See [Breakout watch](#breakout-watch).
- **AI tutor** (optional): explains whatever is on screen, using a model you choose, with an optional backup model. *Check my math* reads typed or photographed trade arithmetic (the AI only transcribes; the app computes).
- **Encrypted backup**: export your progress, journal and settings to a passphrase-protected file and restore it on another device.

The whole app is one HTML file (`src/app.html`), served by a small Node server that has no third-party packages. The server also runs `cloudflared` if you give it a tunnel token.

---

## Requirements

- Docker with Compose: Docker Desktop on Windows or macOS, or Docker Engine on Linux. Or, without Docker, Node.js 22.9 or newer.
- A current web browser.
- An internet connection for the first build (Docker downloads the Node and cloudflared images).
- Optional: free keys for Alpha Vantage, FRED and Alpaca, a contact email for the SEC, and an OpenAI-compatible AI server such as Ollama.

## Install and start (Docker)

1. Install Docker. On Windows or macOS install Docker Desktop, start it, and wait until it says it is running.
2. Get the code: on the repository page choose **Code > Download ZIP** and unzip it, or run `git clone` with the repository address.
3. Open a terminal in the project folder (the one that holds `docker-compose.yml`). On Windows, open the folder in File Explorer, click the address bar, type `cmd` and press Enter.
4. Make your settings file. Every setting is optional.
   - Windows Command Prompt: `copy .env.example .env`
   - macOS or Linux: `cp .env.example .env`
5. Build and start: `docker compose up -d --build`
6. Check it: `docker compose ps` should show `payoff-lab` as `healthy` after about half a minute.
7. Open <http://localhost:8097> in your browser.

On Windows you can double-click `start-payoff-lab.bat` instead of steps 5 and 6. Do step 4 first.

Other commands, run in the same folder:

- Stop: `docker compose down`
- See the log: `docker compose logs -f payoff-lab` (press Ctrl+C to leave)
- Update after getting newer code: `docker compose up -d --build`
- Remove everything, including saved market data and saved keys: `docker compose down -v`

Without any keys the lessons, payoff lab and simulator work. The AI tutor and real-data features switch on once their settings are filled in.

## Using the app

1. Open the app. The bottom or side navigation leads to each area described above.
2. Start with **Learn**, open a course, then a lesson, and read the pages. Each lesson ends with a question and lists its sources.
3. Open **Build** to pick a strategy and move the price, time and volatility controls to see the profit and loss change.
4. Open **Simulate** to practise on a made-up market. No money is involved.
5. **About and sources** lists where the lesson facts were checked.

## Publish at your own subdomain (Cloudflare Tunnel)

Optional. The app is reachable only from your own computer until you do this. You need a domain that uses Cloudflare. Set `ADMIN_TOKEN` first (see [Admin page](#admin-page)) if you want to paste the token in the browser. Set up Cloudflare Access (below) before you share the address.

The app runs Cloudflare's `cloudflared` connector itself, as a child process inside the same container. It makes an outbound connection to Cloudflare, so no router ports are opened, and it reaches the app at `localhost:8080` inside the container. There is no separate tunnel container, and the token is entered on the admin page, so you never edit `.env` or restart anything.

1. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels → Create a tunnel**, choose **Cloudflared**, and name it (for example `payoff-lab`).
2. On the install screen, copy the long token from the install command (the text after `--token`). You don't need to run the command shown.
3. Open the admin page (`/admin`, see [Admin page](#admin-page)), paste the token under **Keys and settings → Publishing → Cloudflare tunnel token**, and press **Save**. The **Cloudflare tunnel** card shows **Connected (4 connections)** within a few seconds. (You can also set `TUNNEL_TOKEN` in `.env`; a token saved on the admin page wins, and **Reset to .env** goes back.)
4. Back in Cloudflare, on the tunnel's **Public hostname** tab add a hostname:
   - Subdomain `payoff` (any name), domain: your domain, shown here as `example.com`
   - Service type **HTTP**, URL **`localhost:8080`** (the connector runs inside the app's container, so it is `localhost`, not a container name)
5. The site loads at `https://payoff.example.com`. Then protect it with a Cloudflare Access policy (next section).

Cloudflare creates the DNS record and the HTTPS certificate automatically. `TRUST_PROXY=true` (the default) makes the rate limits count each visitor separately, using the `CF-Connecting-IP` header.

**How it behaves.** A new, changed or cleared token takes effect at once: the connector is started, restarted (SIGTERM, then SIGKILL after 5 seconds) or stopped. If it exits on its own it is started again after 2 s, then 4 s, 8 s and so on up to 60 s; the waits start over after 5 minutes of healthy running. The card shows **Off**, **Starting**, **Connected (N connections)**, **Retrying** (with the last error, for example `Unauthorized: Invalid tunnel secret` for a wrong or revoked token) or **Unavailable** (the `cloudflared` program is missing from the image; rebuild with `docker compose up -d --build`). **Restart** forces a fresh start and **Show log** lists the last 100 lines from the connector with the token and anything that looks like a long secret hidden. The token reaches the connector only through its environment (never the command line), is never logged, and is never returned by any API (the admin page shows `set (••••last4)`). `/api/config` says nothing about the tunnel. The connector runs with a minimal environment, so the app's other secrets are not passed to it. Stopping the container stops the connector too.

**Already have a tunnel on this machine?** If cloudflared is already installed directly on the same computer (not in Docker), you can add the hostname to that tunnel instead. Point it at `http://localhost:8097` (the port Docker Compose publishes) and simply leave the token here empty. A separate tunnel per app is free and keeps things independent, which is why running one inside the app is the default.

### Who can get in (Cloudflare Access)

Put Access in front so only people you approve can use your AI and data allowance. It's free for up to 50 users.

1. **Zero Trust → Access → Applications → Add an application → Self-hosted.**
2. Application domain: `payoff.example.com` (leave the path empty so the whole site is covered).
3. Add a policy with action **Allow** and include rules such as **Emails** (list addresses) or **Emails ending in**. Visitors then sign in with a one-time code sent to their email, or with Google or GitHub if you add those under Settings → Authentication.
4. Session duration: something like 24 hours to a week keeps sign-ins rare.

The app is already set up for this:

- The install-to-home-screen manifest is requested with your sign-in cookie, so installing as an app still works.
- The offline cache never stores the Access login page.
- If a session expires while the app is open, the tutor and data screens say "Your sign-in has expired. Reload the page to sign in again" instead of failing silently.

With Access in front, leave `BASIC_AUTH_USER` and `BASIC_AUTH_PASS` empty; one sign-in is enough.

**Optional tidy-ups in Cloudflare:** keep Rocket Loader and other features that inject scripts turned off for this hostname. The app's security policy blocks injected scripts, so they would only produce console warnings.

---

## Turn on the AI tutor

The server forwards tutor questions to any **OpenAI-compatible** endpoint and always uses the model set in `.env`, whatever the browser asks for. Your key never reaches the browser.

### Local and free with Ollama (good fit for an 8 GB GPU such as an RTX 3060)

1. Install Ollama and pull a model:
   ```bash
   ollama pull llama3.1:8b        # or qwen2.5:7b, gemma2:9b
   ```
2. Let the container reach it. Set `OLLAMA_HOST=0.0.0.0` and restart Ollama.
   - **Windows:** System Properties → Environment Variables → new user variable, then quit and reopen Ollama from the tray.
   - **Linux (systemd):** `sudo systemctl edit ollama`, add `Environment="OLLAMA_HOST=0.0.0.0"`, then restart the service.
   - Keep port 11434 closed in your firewall to the outside world. Only the container needs it.
3. In `.env`:
   ```ini
   AI_BASE_URL=http://host.docker.internal:11434/v1
   AI_MODEL=llama3.1:8b
   ```

### Hosted providers

Set `AI_BASE_URL`, `AI_MODEL` and `AI_API_KEY`. For example, OpenAI uses `https://api.openai.com/v1`, OpenRouter `https://openrouter.ai/api/v1`, and Groq `https://api.groq.com/openai/v1`. These cost money per question, so keep the rate limits on.

---

## Turn on real market data

1. Get a free key at <https://www.alphavantage.co/support/#api-key> and set `AV_API_KEY`.
2. Optional: get a free FRED key at <https://fred.stlouisfed.org/docs/api/api_key.html> and set `FRED_API_KEY`. The risk-free rate then comes straight from the Federal Reserve (series DGS3MO) and doesn't use Alpha Vantage quota.

3. Optional, for the Signals tab: set `SEC_CONTACT_EMAIL` to your email. Insider trades then come straight from SEC EDGAR, free and without using Alpha Vantage quota, and include the Rule 10b5-1 "pre-planned sale" checkbox. The SEC asks automated tools to identify themselves this way; the address is sent only to sec.gov. Congressional trades still come from Alpha Vantage. The same setting also loads company financials for the stock check from SEC filings (see [Stock check data](#stock-check-data)).

The free Alpha Vantage tier allows about **25 requests a day**. The server protects that allowance:

- It only allows the calls the app uses: the Treasury yield, daily and weekly prices, insider transactions, congressional trades, news, and the company statements (`INCOME_STATEMENT`, `BALANCE_SHEET`, `CASH_FLOW`, `EARNINGS`; symbol only, kept 7 days, trimmed to the fields the app reads).
- Congressional data is trimmed to two years and the fields the app shows, which cuts a typical response from several hundred KB to a few KB.
- It caches results on disk and shares them between all visitors. Weekly history and rates are kept 12 hours, daily prices 6 hours.
- Concurrent requests for the same data are merged into one.
- It stops at `AV_DAILY_BUDGET` and shows visitors a clear message. Cached data keeps working.

---

## Settings

| Variable | Default | What it does |
|---|---|---|
| `AI_BASE_URL` | – | OpenAI-compatible base URL. The tutor is off when empty. |
| `AI_MODEL` | – | Model name, always enforced by the server. |
| `AI_API_KEY` | – | Bearer key for hosted providers. |
| `AI_MAX_TOKENS` | 700 | Cap on answer length. |
| `AI_TIMEOUT_MS` | 120000 | How long to wait for the model. |
| `AI_TOTAL_MS` | 95000 | Longest wait for one answer, backup model included. Keep under 100000 behind a Cloudflare tunnel. |
| `AI_FALLBACK_BASE_URL` / `AI_FALLBACK_MODEL` | – | Optional backup model. Used once if the main one times out, errors or returns 429/5xx; tried first for 5 minutes after repeated failures. |
| `AI_FALLBACK_API_KEY` | – | Bearer key for the backup endpoint, if it needs one. |
| `AI_VISION_MODEL` | – | Optional picture-capable model on the same server as `AI_BASE_URL`. Questions with an image use it (up to 6 MB); without it they are refused. |
| `AI_CONSENSUS` | 1 | 1 to 5. Above 1, text tutor questions go to the main model that many times at once and the most agreed-upon answer is returned (`X-AI-Consensus` header). Multiplies model load; off at 1. |
| `AV_API_KEY` | – | Alpha Vantage key. Real data is off when empty. |
| `AV_DAILY_BUDGET` | 25 | Maximum upstream Alpha Vantage calls per UTC day. |
| `AV_PER_MINUTE` | 5 | Alpha Vantage calls per minute; extra calls wait in a queue. |
| `AV_RESERVE` | 5 | Daily calls kept back from background requests (`X-Priority: background`). Things a visitor opens can use the whole budget. |
| (news) | – | `NEWS_SENTIMENT` is allowed through `/api/data` (inputs `tickers`, `time_from`, `time_to`, `limit`, `sort`; cached 24 h). If Alpha Vantage calls it premium, it is refused for 7 days without using budget and `/api/config` shows `data.news: false`. |
| `AV_RETRY_BASE_MS` | 15000 | First wait before retrying a per-minute Alpha Vantage limit (doubles, random, max 60 s; two retries). |
| `FRED_API_KEY` | – | Serves the 3-month Treasury rate from FRED. |
| `ALPACA_KEY_ID` / `ALPACA_SECRET_KEY` | – | Free Alpaca paper-trading API keys. Both turn on the [Breakout watch](#breakout-watch) scanner, `/api/scan`, `/api/breakout` and `/api/bars`. Sent only to Alpaca in request headers; never logged, cached or shown (the admin page shows the ID as `set (••••last4)` and the secret as `set (••••)`). |
| `ALPACA_DATA_URL` | https://data.alpaca.markets | Alpaca market data host (prices, most actives, movers). Change only for testing. |
| `ALPACA_TRADING_URL` | https://paper-api.alpaca.markets | Alpaca host for the asset list (company names, exchanges). Read only: the server never sends orders. |
| `ALPACA_PER_MINUTE` | 150 | Most Alpaca calls per minute (the free plan allows 200); extra calls wait in a queue. |
| `ALPACA_RETRY_BASE_MS` | 2000 | First wait before retrying an Alpaca 429 or 5xx (doubles, random, max 60 s; a `Retry-After` header wins). |
| `SCAN_MIN_PRICE` / `SCAN_MAX_PRICE` | 1 / 20 | What counts as a "small stock" for the scan: last price in dollars, both ends included. |
| `SCAN_TTL_MIN` | 30 | Minutes a finished scan is reused. |
| `SEC_CONTACT_EMAIL` | – | Turns on free insider data (Signals tab) and company financials (stock check) from SEC EDGAR. Sent only to sec.gov as required by the SEC. |
| `TRUST_PROXY` | true (in Compose) | Read the visitor IP from proxy headers. Only enable behind a tunnel or proxy. |
| `RATE_LIMIT_AI` | 30 | Tutor questions per visitor per window. |
| `RATE_LIMIT_DATA` | 60 | Data requests per visitor per window. Also the limit for `/api/scan`, `/api/breakout` and `/api/bars`, which are counted in their own bucket so they never use up the `/api/data` allowance. |
| `RATE_LIMIT_WINDOW_MS` | 600000 | Rate-limit window (10 min). |
| `BASIC_AUTH_USER` / `BASIC_AUTH_PASS` | – | Optional password for the whole site (`/healthz` stays open). Not needed with Cloudflare Access. |
| `ADMIN_TOKEN` | – | Turns on the [admin page](#admin-page) at `/admin` when set to 24 or more characters (use `openssl rand -hex 32`). Shorter or empty keeps it off and `/admin` returns 404. Never shown in full anywhere. |
| `TUNNEL_TOKEN` | – | Token for your Cloudflare Tunnel. The app starts `cloudflared` with it when set. Can also be saved on the admin page (**Publishing**), which wins over this value; never shown in full. |
| `CLOUDFLARED_BIN` | `/usr/local/bin/cloudflared` | Path of the `cloudflared` program. Change only for testing (the smoke test points it at a stub). Not passed on by Compose. |
| `SETTINGS_FILE` | `<parent of CACHE_DIR>/settings.json` | Where keys saved from the admin page are stored (`/data/settings.json` in Docker). |
| `PORT` | 8080 | Port inside the container. |
| `LISTEN_HOST` | 127.0.0.1 (the Docker image sets `*`) | Address the server listens on. `*` means every network interface. |

---

## Admin page

An optional status and maintenance page at `/admin`. It is **off by default**: with `ADMIN_TOKEN` unset or shorter than 24 characters, `/admin` and `/api/admin/*` return 404 and the startup log says how to enable it (and warns if the token is set but too short).

**Turn it on**

1. Make a random token of at least 24 characters.
   - macOS or Linux: `openssl rand -hex 32`
   - Windows PowerShell: `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') })`
2. Open `.env` in a text editor, put the value after `ADMIN_TOKEN=` and save.
3. Run `docker compose up -d`.

Open `https://payoff.example.com/admin` (or <http://localhost:8097/admin>) and paste the token. It is kept in that browser tab's `sessionStorage` only; **Sign out** or closing the tab forgets it.

**What it shows and does**

- Overview: version, uptime, memory, and which features are on.
- Market data: today's Alpha Vantage budget, reserve and reset time, paid-plan skips (with Reset), saved data by type (Clear one or all), and **Reset today's count** / **Mark as spent**. Resetting only changes this server's counter; Alpha Vantage's own daily limit still applies.
- Breakout watch (Alpaca): whether the keys are set, last successful call, last error (never a key), calls today, last scan time. Saved Alpaca prices and names appear under saved data as ALPACA_BARS and ALPACA_ASSETS.
- AI tutor: main and backup health, status, circuit breaker, **Test now** (sends one tiny question to the main model and then, once that has answered, to the backup, skipping consensus; one at a time so Ollama on a small GPU never has to load two models at once) and **Reset circuit**. If a model server answers HTTP 500 (Ollama does that when it runs out of graphics memory while loading), the test result and the status show a plain hint: try again, or use a smaller backup model.
- Cloudflare tunnel: state (Off, Starting, Connected with the number of connections, Retrying with the last error, Unavailable), automatic restart count, **Restart**, **Show log** (last 100 masked lines) and the setup steps. See [Publish at your own subdomain](#publish-at-your-own-subdomain-cloudflare-tunnel).
- Traffic: request counts per route since start, 5xx and rate-limited counts, **Reset rate limits** (also clears admin lockouts).
- Keys and settings: set API keys, the SEC contact email, the AI tutor and a few limits from the browser instead of editing `.env` (details below).
- Settings: a read-only table of what the server is using right now. Anything not editable above is changed in `.env`, then `docker compose up -d`. API keys, passwords and tokens appear only as `set (••••last4)` or `not set`.
- Recent log: the last 200 server log lines.

**Keys and settings (no `.env` editing)**

The card near the top lists, in five groups (Market data, Scanner, AI tutor, Limits, Publishing), `AV_API_KEY`, `SEC_CONTACT_EMAIL`, `FRED_API_KEY`, `ALPACA_KEY_ID`, `ALPACA_SECRET_KEY`, `SCAN_MIN_PRICE`, `SCAN_MAX_PRICE`, `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY`, `AI_FALLBACK_BASE_URL`, `AI_FALLBACK_MODEL`, `AI_FALLBACK_API_KEY`, `AI_VISION_MODEL`, `AI_CONSENSUS`, `AV_DAILY_BUDGET`, `AV_RESERVE` and `TUNNEL_TOKEN`. Each row shows where the current value comes from (**Saved in app**, **From .env**, **Built-in default** or **Not set**), a masked value, and an input. **Save** (one per group) sends only the fields you changed; **Reset to .env** removes the saved value; **Clear** turns a key off even if `.env` has one. Secret fields are write-only: after saving you see only `set (••••last4)` (the Alpaca secret shows no characters). **Test keys** (Scanner) calls Alpaca's `/v2/account` and shows the account status. Alpha Vantage cannot be tested for free (every call spends one of the day's calls), so **Check Alpha Vantage key** only reports whether a key is set; it is verified on first use.

- **Precedence:** a value saved in the app beats `.env`, which beats the built-in default. A saved blank means "off, even if `.env` has a value".
- **Where it is stored:** `settings.json` next to the cache folder, i.e. `/data/settings.json` in Docker (the `payoff-data` volume, so it survives rebuilds and `docker compose down`; `docker compose down -v` deletes it). Without Docker, override the path with `SETTINGS_FILE` (Compose does not pass it on). Written atomically (temp file, then rename) with mode `0600`, never inside the cache folder, so **Clear saved data** cannot touch it. Keys are stored in plain text, readable only by the app user; they are never sent to visitors' browsers, logged or returned in full.
- **Applies at once, no restart:** the market data, SEC, Alpaca scanner, AI tutor (main, backup, picture model, ask-several-times), limit and Cloudflare tunnel token settings, and `/api/config`. Saving, changing or clearing the tunnel token starts, restarts or stops the connector right away. Changing an AI setting resets the tutor's health record and circuit breaker; changing the Alpaca keys drops the finished scan, the loaded asset list and the last Alpaca error; changing the scanner price range drops the finished scan. Saved market data on disk is never cleared by a save.
- **Needs `.env` and a restart:** everything else: `ADMIN_TOKEN`, `BASIC_AUTH_*`, `TRUST_PROXY`, `PORT`, `CACHE_DIR`, rate limits and the test URL overrides.
- **API:** `GET /api/admin/settings` returns `[{key, label, group, secret, value, source, editable, note, ...}]` (plus read-only rows with `editable: false`). `PUT /api/admin/settings` with `{"values": {"KEY": "text"}, "reset": ["KEY"]}` validates everything first and applies all or nothing: `200 {ok, applied, settings}`, or `400 {error: {message, fields: {KEY: "friendly message"}}}` with nothing changed. Rules: trimmed, no control characters, keys use `[A-Za-z0-9_\-.:]`, emails and `http(s)` URLs are checked, `AV_DAILY_BUDGET` 1 to 1000, `AV_RESERVE` 0 up to the budget, `AI_CONSENSUS` 1 to 5, scan prices 0.01 to 10000 with min below max, `TUNNEL_TOKEN` 80 to 600 characters of `[A-Za-z0-9+/=_-]` (otherwise: "Paste the token from Cloudflare: the long text after --token in the install command."). `POST /api/admin/test/alpaca` and `POST /api/admin/test/av` run the checks above. `GET /api/admin/status` has a `tunnel` object `{state, connections, startedAt, restarts, lastError, binary, version, pid}` (`state` is `off`, `starting`, `connected`, `retrying` or `unavailable`; `binary` is `ok` or `missing`; `version` is read once from `cloudflared --version`). `POST /api/admin/tunnel/restart` restarts the connector (409 when no token is set) and `GET /api/admin/tunnel/log` returns `{lines: [{t, msg}]}` with the last 100 masked lines. Changes are logged by name only: `admin: settings changed KEY1,KEY2 from <ip>`.

**Security**

- Every `/api/admin/*` call needs `Authorization: Bearer <token>`. The token is compared on SHA-256 digests with `crypto.timingSafeEqual`. It is never accepted in a query string or cookie, and never logged.
- 5 wrong tokens from one IP in 15 minutes lock that IP out (HTTP 429, `Retry-After`). While locked out even the right token is refused. Wait it out, or use **Reset rate limits** from another network or restart the container. Behind the tunnel keep `TRUST_PROXY=true` so lockouts are per visitor, not for everyone.
- Changes are POST (or PUT for settings) only, need `Content-Type: application/json`, and are refused (403) if an `Origin` header does not match the host. Admin responses are `Cache-Control: no-store`, and the service worker never caches `/admin` or `/api/admin/*`.
- Every change is logged as `admin: <action> from <ip>`.
- If `BASIC_AUTH_*` is set it still protects `/admin` and everything else. The one exception is admin API calls that carry a Bearer token: a browser cannot send Basic credentials and a Bearer header together, so those are checked by the token and its lockout instead.

**Recommended: a stricter Cloudflare Access policy.** In Zero Trust add a **separate** self-hosted application for the same hostname with paths `/admin*` and `/api/admin*` (two path entries), allowing only your own email. Access then asks you to sign in before the token prompt is even reachable, and the main app's broader policy is unaffected. Keep the token anyway: it protects the page if the policy is ever misconfigured.

---

## Security

- With Docker Compose the app's port is published on `127.0.0.1` only. Without Docker the server listens on `127.0.0.1` only unless you set `LISTEN_HOST`.
- The admin page is off until you set `ADMIN_TOKEN` to 24 or more characters.
- The container runs as a non-root user on a read-only filesystem, with all Linux capabilities dropped, `no-new-privileges`, and limits of 384 MB memory and 200 processes.
- Content-Security-Policy: the page can talk only to its own server; Google Fonts is the only outside host.
- API keys set on the server are not sent to the browser and are not written to the log. Keys saved from the admin page are stored **unencrypted** in `settings.json` in the data volume, with file mode `0600`. Anyone who controls the computer or the volume can read them.
- The data proxy allows only the listed data requests and validates tickers and inputs. Alpaca keys are sent only to the configured Alpaca hosts, redirects are not followed, and no order is ever sent.
- The tutor proxy enforces the model, the answer length and a message cap.
- Progress, journal and settings for learners stay in each visitor's browser (localStorage). The server stores only the shared market-data cache, the admin-saved settings and its recent log.

## Permissions and what is written

- No administrator rights are needed beyond what Docker itself needs.
- The server writes only inside its data volume (`/data`), or `./data` without Docker: cached market data and `settings.json`.
- Outbound connections, each only when set up: Alpha Vantage, FRED, SEC EDGAR, Alpaca, your AI server, Cloudflare. The visitor's browser loads fonts from Google Fonts.

## Known limitations

- There are no user accounts. Anyone who can open the app shares your data allowance and your AI model. Put Cloudflare Access or `BASIC_AUTH_*` in front before exposing it.
- The app does not check the `Origin` header on data and tutor requests, so another web page open in your browser could send requests that use up your allowance. It cannot read the answers.
- With `TRUST_PROXY=true` the visitor address is taken from request headers. Turn it off if clients can reach the port without a tunnel or proxy.
- The simulator uses a made-up market and simplified option pricing. It does not model fills, commissions, taxes, early assignment or liquidity the way a broker does.
- Free data plans are small (about 25 Alpha Vantage requests a day), and Alpaca's free volume figures cover one exchange.
- AI answers can be wrong. The app's rules ask the model not to give advice, but a model can ignore them.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `docker compose` says it cannot connect to the Docker daemon | Start Docker Desktop and wait until it is running. |
| Port 8097 is already in use | Change the left-hand number in `ports:` in `docker-compose.yml`, for example `127.0.0.1:8098:8080`. |
| `/admin` shows Not found | `ADMIN_TOKEN` is empty or shorter than 24 characters. The startup log says which. Run `docker compose up -d` after changing it. |
| The tutor cannot reach Ollama | Check `AI_BASE_URL`, set `OLLAMA_HOST=0.0.0.0` for Ollama, and restart Ollama. |
| Daily market data limit reached | Saved data still works; the counter resets at midnight UTC. |
| Tunnel card shows Unauthorized | Copy the token again from Cloudflare and save it. |
| The page looks old after an update | Reload twice; the offline cache updates on the second load. |

---

## Without Docker

You need Node.js 22.9 or newer. There are no packages to install.

1. Copy the settings file: `copy .env.example .env` (Windows) or `cp .env.example .env`.
2. In `.env`, change `AI_BASE_URL` to `http://localhost:11434/v1` if you use Ollama on this computer, or clear it.
3. Run `npm run dev`. It builds the app and starts it with `.env`.
4. Open <http://localhost:8080>. Press Ctrl+C in the terminal to stop.

## Project layout

```
src/app.html          the app (identical to the claude.ai artifact version)
scripts/build.mjs     wraps it into public/index.html and copies static files
static/               PWA manifest, icons, offline service worker, admin.html (the admin page)
server/server.mjs     static files + /api/config, /api/data, /api/fundamentals, /api/scan, /api/breakout, /api/bars, /api/ai, /healthz, /admin + /api/admin/*
server/fundamentals.mjs  SEC filings -> slim annual/quarterly fundamentals (pure functions, unit-tested)
server/breakout.mjs   Breakout watch signal core (identical text to the copy embedded in src/app.html; unit-tested against the shared source)
server/settings.mjs   admin-editable settings: allow-list, validation, masking, settings.json store (pure, unit-tested)
server/tunnel.mjs     Cloudflare Tunnel supervisor: runs cloudflared, state, backoff, masked log (unit-tested against a stub)
server/alpaca.mjs     Alpaca parsers, small-stock filter, scan rows and sorting (pure functions, unit-tested)
test/                 mock upstreams + smoke test + run-tests.sh (runs everything) + unit tests (unit-fundamentals.mjs, unit-alpaca.mjs, unit-settings.mjs, unit-tunnel.mjs) + fake-cloudflared.mjs (stub of the cloudflared program)
```

The app detects where it is running. Inside claude.ai it uses the viewer's Claude and Alpha Vantage connector. Anywhere else it uses this server's `/api` routes.

## Tests

The tests need a POSIX shell (Linux, macOS or Git Bash), `curl` and Node. No real keys or network services are used. From the project folder:

```bash
sh test/run-tests.sh
```

The script builds the app, starts the mock services and a test server, runs `test/smoke.sh`, and stops what it started. It uses ports 8090 to 8100 and 9101 to 9105, so those must be free.

The mocks also fake `NEWS_SENTIMENT` (`tickers=NEWSOK` returns a feed, `NEWSPAID` returns the premium-endpoint note) and answer
tutor questions containing `CONSENSUS` with three rotating canned replies. The main server runs without `AI_CONSENSUS`; the consensus checks at the end of `smoke.sh` start their own short-lived
server on port 8091 (`CONSENSUS_PORT` to change it) with `AI_CONSENSUS=3` and a temporary cache, then stop it. The admin checks likewise start two short-lived servers (ports 8092 and 8093, `ADMIN_OFF_PORT` / `ADMIN_LOCK_PORT`) to test the "off" case, lockout and Basic auth. A further short-lived server (port 8094, `FUND_PORT`) runs with `SEC_CONTACT_EMAIL` and `SEC_BASE_URL` / `SEC_DATA_URL` pointing at the fake SEC on :9103 to test `/api/fundamentals` (fake company `FUNDCO`: two fiscal years, 10-K annual facts and year-to-date 10-Q cash flow) and the Alpha Vantage statement tools. The main server runs without SEC, which covers the `sec_off` (501) answer and `fundamentals: "av"` in `/api/config`. The sequential **Test now** and Ollama-500 hint checks start another short-lived server (port 8100, `AIHINT_PORT`) with both models on the fake AI (:9102; a model name containing `slow` answers after 400 ms, one containing `500` answers HTTP 500, and `GET :9102/stats` reports how many calls ran at once). The Cloudflare tunnel checks start one more (port 8099, `TUNNEL_PORT`) with `CLOUDFLARED_BIN=test/fake-cloudflared.mjs`, a stub that never touches the network: its behaviour follows the first word of the secret inside the (base64 JSON) token, `good` connects 4 times, `bad` prints `Unauthorized: Invalid tunnel secret` and exits, and so on (see the comment at the top of the file). They cover no token (off), refused input, a good token connecting live, a changed token replacing the process, a wrong token retrying with the error, Restart, reset (off, process gone), `.env` versus saved precedence, persistence across a restart, a clean stop on SIGTERM, and that the token appears in no status, log, settings or `/api/config` output. `smoke.sh` also runs `node test/unit-tunnel.mjs` (state machine, backoff, masking, restart on change, stop on clear) and `node test/unit-fundamentals.mjs` (duration, fiscal-year grouping, YTD differencing, Q4 derivation). `smoke.sh` also runs `node test/unit-alpaca.mjs` (Alpaca parsers, the small-stock filter, scan rows and ordering, and a byte-for-byte comparison of `server/breakout.mjs` with the shared signal core; set `BREAKOUT_CORE` to that source file's path, the check is skipped when the file is missing).

The fake Alpaca (:9105) answers both the data and the trading host and rejects wrong keys with 403. It serves the fake stock `BRKO` (about $5.80, a volume surge to a new 52-week high after a quiet stretch, so the scan shows it as hot), two quiet stocks (`CALM`, `DRIFT`), a stock with only 60 days of history (`FRESH`) and several that the scan must leave out: `BIGC` (over $20), `CHEAP` (under $1), `OTCX` (OTC), `BRKOW` (a warrant), `ETFX` (an ETF fund), `PRICEY` (a $33 gainer) and `GHOST` (no asset record). Bars come 500 per page with `next_page_token`, `RETRYAL` answers 429 once, and `GET :9105/hits` counts calls so the smoke test can prove caching. The main server has the mock keys, which covers `/api/config` with `alpaca: true`. Three more short-lived servers cover no keys (port 8095, `ALPACA_OFF_PORT`: `alpaca_off` 501), three simultaneous first scans sharing one upstream run (8096, `ALPACA_PORT`) and wrong keys (8097, `ALPACA_BAD_PORT`: 502, with the error on the admin status and no secret in it). Nothing extra to start by hand. `smoke.sh` also runs `node test/unit-settings.mjs` and, when `ADMIN_TOKEN` is set, a "Keys and settings" section on one more short-lived server (port 8098, `SETTINGS_PORT`) that starts with no keys and a temporary data folder: invalid input is refused with nothing saved, saving the mock Alpaca keys switches the scanner on without a restart, secrets never appear in responses or the log, `settings.json` is mode 600 and survives a restart, reset goes back to `.env` or unset, and **Test keys** runs against the mock `GET /v2/account`.

If you test the Docker image instead, pass the token with `docker run -e ADMIN_TOKEN="$ADMIN_TOKEN" ...` (Compose passes it from `.env`). To test the tunnel in an image without pulling cloudflared, build a small image that holds the stub as `/usr/local/bin/cloudflared` and pass it as `--build-arg CF_IMAGE=<that image>` (and `--build-arg NODE_IMAGE=...` for the base if needed).

## Breakout watch

A scanner for **small stocks that show early signs of a big move**, built on free [Alpaca](https://alpaca.markets) market data. It is education and research, not advice: it shows what is happening now plus how that same pattern played out for the same stock in the past, and never claims a probability for the future.

**Turn it on.** Create a free Alpaca account, open **Paper Trading → API Keys**, and put the key ID and secret in `.env` as `ALPACA_KEY_ID` and `ALPACA_SECRET_KEY`, then `docker compose up -d`. The keys only read prices. They stay on the server (request headers to Alpaca only), are never logged or returned, and appear masked on the admin page. Without them the three endpoints answer `501 {"error":"alpaca_off","note":"Add your free Alpaca paper-trading API keys (ALPACA_KEY_ID, ALPACA_SECRET_KEY) to turn on the Breakout watch scanner."}`.

**The four signs** (computed on daily prices by the shared core in `server/breakout.mjs`): a volume surge against the stock's own 50-day average, price swings that were unusually narrow and then break above the 20-day high, a close at or near the 52-week high, and a strong 5-day run-up (10% or more). The score is how many are on (0 to 4); 3 or more is *hot*, 2 is *warm*. Each stock also gets a **track record**: on its own past (up to two years), how often days with the same number of signs were followed by a 20% or bigger jump within 20 trading days, next to the rate for any random day. Few cases means the record is marked "too few cases to trust".

**Which stocks.** The candidates are today's 100 most active stocks by volume plus today's top 50 gainers (Alpaca screener), kept only when all of this holds:

- last price from `SCAN_MIN_PRICE` to `SCAN_MAX_PRICE` dollars (default $1 to $20, both ends included; gainers use their live price, others their last close);
- listed on NYSE, NASDAQ, AMEX, ARCA or BATS (no OTC; symbols missing from Alpaca's asset list are left out because the listing cannot be confirmed);
- the company name does not contain one of the words Warrant, Unit, Right, Preferred, ETF, Fund or Trust (case-insensitive, whole words, plural forms count).

The same text is returned in every scan response as `filter`.

**Volume caveat.** The free plan only has the IEX exchange feed, so volume is a small slice of total market volume. The scan uses it only against the stock's own average, which is why `feedNote` travels with every answer.

**Endpoints** (all GET, same-origin, limited per visitor by `RATE_LIMIT_DATA` in a separate bucket from `/api/data`):

- `/api/scan` returns `{ asOf, source: "alpaca", feedNote, filter, universe: { mostActive, gainers, afterFilter }, items: [...] }`. Each item is `{ sym, name, exchange, price, chg, heat, score, signs: [{ id, label, on, detail }], record: { need, n, hits, rate, baseRate, baseN, baseHits, medEnd, worstLow, lastDates, enoughSignals, from, to }, recordText }` where `chg` is today's change as a fraction (for example `0.0642` means +6.42%) and `recordText` is one plain sentence. Items are sorted by score, then by their own record's hit rate (no record last), then by today's change; by default only score 2 or more, at most 25. `?all=1` returns every candidate that has enough history, with no score cut-off and no cap. The response header `X-Cache` says `miss`, `hit`, `shared` (joined a scan already running) or `stale` (Alpaca failed and the last good scan is served, with `"stale": true`).
- `/api/breakout?symbol=XYZ` returns the full signal result for one stock (`period`, `horizon`, `enough`, `bars`, `asOf`, `price`, `chg` as a fraction, `signs`, `score`, `heat`, `record`; or `enough: false` with a `note` when the history is too short), plus `sym`, `name` (when known) and `recordText`. `404 not_found` when Alpaca has no prices for the ticker.
- `/api/bars?symbol=XYZ&tf=1Day` returns `{ sym, tf, source, feedNote, rows: [{ t, o, h, l, c, v }] }`, split-adjusted daily rows (up to about two years) for the app's charts. Only `1Day` exists; other values give 400. `404 not_found` when there are no prices.
- `/api/config` gains `alpaca: true|false` and, when on, `scan: { maxPrice, minPrice }`.

**Caching and limits.**

- Daily rows are saved per symbol per UTC day (slim `t,o,h,l,c,v` only, shown as **ALPACA_BARS** on the admin page), so a scan, a chart and a single-stock check of the same ticker share one download. Up to 50 symbols go in one request, with `next_page_token` followed until the data ends. An empty answer is saved too, so unknown tickers are not asked again the same day.
- The asset list (names and exchanges) is kept as a small symbol map for 24 hours (**ALPACA_ASSETS**).
- A finished scan is reused for `SCAN_TTL_MIN` minutes (in memory; clearing ALPACA_BARS on the admin page also drops it). Requests that arrive while a scan is running share it.
- Calls to Alpaca are paced to `ALPACA_PER_MINUTE` (default 150, under the free plan's 200). A 429 is retried up to four times, waiting `Retry-After` if Alpaca sends it, otherwise a growing random delay; network errors and 5xx get two retries.
- The admin page shows whether Alpaca is configured, the last successful call, the last error (never containing a key), calls today and when the last scan ran.

## Stock check data

The stock check needs a company's annual and quarterly financials. The server provides them in one slim shape (about 8 KB per company) from two sources:

- **SEC filings (free, preferred).** With `SEC_CONTACT_EMAIL` set, `GET /api/fundamentals?symbol=XYZ` looks the ticker up in the SEC's ticker list, reads the company's filing index and its XBRL company facts, and returns up to 6 fiscal years and 8 quarters: revenue, net income, operating income, operating cash flow, capital spending, interest expense, diluted EPS, assets, current assets and liabilities, cash, debt, equity and shares, plus company name, industry, fiscal year end and a link to the latest 10-K. Missing numbers are `null`, never 0. Quarterly cash-flow numbers are rebuilt from the year-to-date figures in 10-Qs, and the fiscal Q4 is the 10-K year minus the three quarters. It uses no Alpha Vantage quota, calls the SEC at most 5 times a second, and keeps only the slim result for 7 days (shown as **SEC_FUNDAMENTALS** on the admin page; the large downloads are never stored). Answers: `404 not_found` for tickers without SEC filings (funds, many non-US companies), `502` if the SEC cannot be reached, `501 sec_off` when `SEC_CONTACT_EMAIL` is not set.
- **Alpha Vantage (fallback).** Without `SEC_CONTACT_EMAIL`, the app asks `/api/data` for `INCOME_STATEMENT`, `BALANCE_SHEET`, `CASH_FLOW` and `EARNINGS` (4 calls per company, then cached 7 days) and builds the same shape in the browser.

`/api/config` reports which source applies as `fundamentals`: `"sec"`, `"av"` (only Alpha Vantage is on) or `null`.

## Credits and data

- Lesson sources are listed inside each lesson. They include Investor.gov / SEC, FINRA, the OCC's *Characteristics and Risks of Standardized Options*, Cboe, SIPC and the Montréal Exchange options guide.
- Market data: [Alpha Vantage](https://www.alphavantage.co); Breakout watch prices and screeners: [Alpaca](https://alpaca.markets) (free plan, IEX feed). Interest rates: [FRED, Federal Reserve Bank of St. Louis](https://fred.stlouisfed.org).
- Fonts: Bricolage Grotesque and IBM Plex (SIL Open Font License), via Google Fonts.
- Charts: [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) v5.2.1 (Apache License 2.0), bundled in `static/` with its license. The small TradingView logo on charts is the library's attribution.
- Interface patterns (ticker tape, quote cards, watchlist table with sparklines, volatility gauge) were inspired by the product pages of [Massive](https://massive.com), the market data company formerly known as Polygon.io. No Massive code or assets are used.

## License

MIT. See [LICENSE](LICENSE). Bundled third-party code and lesson source licences are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
