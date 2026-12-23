// Payoff Lab server: serves the app and stands in for the Claude viewer features when self-hosted.
//   /api/config                 -> which optional features are switched on
//   /api/data                   -> Alpha Vantage proxy (allow-listed tools, shared disk cache, daily budget); FRED for the Treasury rate
//                                  when a key is set; SEC EDGAR for insider trades (Form 4) when SEC_CONTACT_EMAIL is set
//   /api/fundamentals?symbol=X  -> company financials (annual + quarterly) from SEC filings, free (needs SEC_CONTACT_EMAIL)
//   /api/scan                   -> "Breakout watch": small stocks showing early signs of a big move, from free Alpaca data (needs ALPACA_KEY_ID + ALPACA_SECRET_KEY)
//   /api/breakout?symbol=X      -> the same signs and track record for one stock;  /api/bars?symbol=X -> its daily prices (Alpaca)
//   /api/ai/chat/completions    -> OpenAI-compatible proxy for the AI tutor (Ollama, LM Studio, OpenAI, ...)
//   /healthz                    -> container health check
//   cloudflared                 -> optional Cloudflare Tunnel run by this server as a child process (server/tunnel.mjs); the token is saved from the admin page or comes from TUNNEL_TOKEN
//   /admin, /api/admin/*        -> optional administrator page (on only when ADMIN_TOKEN is set, 24+ characters); its "Keys and settings"
//                                  card saves keys and limits to settings.json, which beat .env and apply without a restart
// No third-party dependencies: Node 22 built-ins only.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import util from 'node:util';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildFund, parseSubmissions } from './fundamentals.mjs';
import { breakoutSignals, boRecordText } from './breakout.mjs';
import { mask as maskValue, settingsList, READONLY, planChange, loadSettings, saveSettings } from './settings.mjs';
import { createTunnel } from './tunnel.mjs';
import { normBars, parseBarsPage, parseMostActives, parseMovers, parseAssets, candidateReason, filterText, buildItem, sortItems, FEED_NOTE } from './alpaca.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
// Settings saved from the admin page (settings.json) beat the environment (.env). Everything that can be changed live is read
// through env()/num()/num0() and CONF, and applySettings() rebuilds CONF and the feature flags, so no restart is needed.
const envHelpers = ovr => {
  const env = (k, d = '') => { const v = ((Object.hasOwn(ovr, k) ? ovr[k] : process.env[k]) ?? '').toString().trim(); return v === '' ? d : v; }; // empty counts as unset
  const num = (k, d) => { const v = Number(env(k, '')); return Number.isFinite(v) && v > 0 ? v : d; };
  const num0 = (k, d) => { const t = env(k, ''); const v = Number(t); return t !== '' && Number.isFinite(v) && v >= 0 ? v : d; };   // zero allowed; unset gives the default (Number('') would be 0)
  return { env, num, num0 };
};
const rawEnv = k => (process.env[k] ?? '').toString().trim();
const SETTINGS_FILE = rawEnv('SETTINGS_FILE') || path.join(path.dirname(rawEnv('CACHE_DIR') || path.join(ROOT, 'data', 'cache')), 'settings.json');   // next to the cache folder, inside the same /data volume
const loaded = loadSettings(SETTINGS_FILE);
let overrides = loaded.values;   // saved in the app: { KEY: 'text' }
let H = envHelpers(overrides);
const env = (k, d) => H.env(k, d), num = (k, d) => H.num(k, d), num0 = (k, d) => H.num0(k, d);

function buildConf({ env, num, num0 }) {
  const C = {
    port: num('PORT', 8080),
    version: env('APP_VERSION', '1.0.0'),
    avKey: env('AV_API_KEY'),
    avBase: env('AV_BASE_URL', 'https://www.alphavantage.co/query'),
    avBudget: num('AV_DAILY_BUDGET', 25),
    avReserve: num0('AV_RESERVE', 5),            // last N daily calls kept for things the visitor opens themselves
    avRetryBase: num('AV_RETRY_BASE_MS', 15000), // backoff base for per-minute limit notes (cap 60 s)
    fredKey: env('FRED_API_KEY'),
    fredBase: env('FRED_BASE_URL', 'https://api.stlouisfed.org/fred/series/observations'),
    secContact: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env('SEC_CONTACT_EMAIL')) ? env('SEC_CONTACT_EMAIL') : '',
    secBase: env('SEC_BASE_URL', 'https://www.sec.gov').replace(/\/+$/, ''),
    secDataBase: env('SEC_DATA_URL', 'https://data.sec.gov').replace(/\/+$/, ''),
    alpacaId: env('ALPACA_KEY_ID'),              // Alpaca keys: sent only to Alpaca in request headers, never logged or returned
    alpacaSecret: env('ALPACA_SECRET_KEY'),
    alpacaData: env('ALPACA_DATA_URL', 'https://data.alpaca.markets').replace(/\/+$/, ''),
    alpacaTrading: env('ALPACA_TRADING_URL', 'https://paper-api.alpaca.markets').replace(/\/+$/, ''),
    alpacaPerMinute: num('ALPACA_PER_MINUTE', 150),       // the free plan allows 200
    alpacaRetryBase: num('ALPACA_RETRY_BASE_MS', 2000),   // backoff base for 429 and 5xx (cap 60 s)
    scanMin: num('SCAN_MIN_PRICE', 1),
    scanMax: num('SCAN_MAX_PRICE', 20),
    scanTtlMin: num('SCAN_TTL_MIN', 30),
    aiBase: env('AI_BASE_URL').replace(/\/+$/, ''),
    aiModel: env('AI_MODEL'),
    aiKey: env('AI_API_KEY'),
    aiMaxTokens: num('AI_MAX_TOKENS', 700),
    aiTimeoutMs: num('AI_TIMEOUT_MS', 120000),
    aiTotalMs: num('AI_TOTAL_MS', 95000),
    aiFallbackBase: env('AI_FALLBACK_BASE_URL').replace(/\/+$/, ''),
    aiFallbackModel: env('AI_FALLBACK_MODEL'),
    aiFallbackKey: env('AI_FALLBACK_API_KEY'),
    aiVisionModel: env('AI_VISION_MODEL'),
    aiConsensus: (() => { const n = Number(env('AI_CONSENSUS', '1')); return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 1; })(),   // 1 = off
    cacheDir: env('CACHE_DIR', path.join(ROOT, 'data', 'cache')),
    trustProxy: /^(1|true|yes)$/i.test(env('TRUST_PROXY', 'false')),
    rlAi: num('RATE_LIMIT_AI', 30),        // requests per window per visitor
    rlData: num('RATE_LIMIT_DATA', 60),
    rlWindowMs: num('RATE_LIMIT_WINDOW_MS', 10 * 60 * 1000),
    authUser: env('BASIC_AUTH_USER'),
    authPass: env('BASIC_AUTH_PASS'),
    adminToken: env('ADMIN_TOKEN'),   // 24+ characters turns the admin page on; never logged or returned
  };
  if (C.scanMax < C.scanMin) { C.scanMin = 1; C.scanMax = 20; }   // nonsense range: back to the defaults
  return C;
}
const buildFeatures = C => ({ data: !!C.avKey, sec: !!C.secContact, ai: !!(C.aiBase && C.aiModel), alpaca: !!(C.alpacaId && C.alpacaSecret) });
// CONF, features and hasFallback are live bindings: applySettings() replaces them and every reader sees the new values at once.
let CONF = buildConf(H);
let features = buildFeatures(CONF);
let hasFallback = features.ai && !!(CONF.aiFallbackBase && CONF.aiFallbackModel);

const STARTED = Date.now();
const logRing = [];   // last 200 log lines, for the admin page
const log = (...a) => {
  const t = new Date().toISOString();
  console.log(t, ...a);
  logRing.push({ t, msg: util.format(...a).slice(0, 500) });
  if (logRing.length > 200) logRing.shift();
};
// Cloudflare Tunnel supervisor. Effective token: saved in the app > TUNNEL_TOKEN in .env > none. Never passed on the command line or logged.
const tunnel = createTunnel({ bin: rawEnv('CLOUDFLARED_BIN') || '/usr/local/bin/cloudflared', getToken: () => env('TUNNEL_TOKEN'), log });
process.on('exit', () => tunnel.killNow());   // never leave cloudflared running if this process disappears

/* ---------------- security headers ---------------- */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');
function baseHeaders(extra = {}) {
  return {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extra,
  };
}
function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, baseHeaders({ 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...extra }));
  res.end(buf);
}
const jsonErr = (res, status, message) => send(res, status, { error: { message } });

/* ---------------- visitor identity + rate limits ---------------- */
function clientIp(req) {
  if (CONF.trustProxy) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}
const buckets = new Map();
function limited(kind, ip, max) {
  const key = kind + '|' + ip, now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.reset) { b = { n: 0, reset: now + CONF.rlWindowMs }; buckets.set(key, b); }
  b.n++;
  return b.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60000).unref();

/* ---------------- optional basic auth (handy behind a public tunnel) ---------------- */
function authorized(req) {
  if (!CONF.authUser || !CONF.authPass) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString().split(':');
  const p = rest.join(':');
  const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  return eq(u, CONF.authUser) && eq(p, CONF.authPass);
}

/* ---------------- body reading ---------------- */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  const t = await readBody(req, limit);
  try { return JSON.parse(t || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(timer); }
}

/* ---------------- market data proxy ---------------- */
// Only the calls the app makes are allowed, with validated parameters. Results are cached on disk and shared by
// every visitor, so the free Alpha Vantage allowance (about 25 requests a day) goes a long way.
const SYMBOL = /^[A-Z0-9.\-]{1,10}$/;
const TOOLS = {
  TREASURY_YIELD: {
    ttl: 12 * 3600e3,
    params: i => {
      const maturity = ['3month', '2year', '5year', '7year', '10year', '30year'].includes(i.maturity) ? i.maturity : '3month';
      const interval = ['daily', 'weekly', 'monthly'].includes(i.interval) ? i.interval : 'daily';
      return { function: 'TREASURY_YIELD', maturity, interval, datatype: 'json' };
    },
  },
  TIME_SERIES_DAILY: {
    ttl: 6 * 3600e3,
    params: i => ({ function: 'TIME_SERIES_DAILY', symbol: sym(i.symbol), outputsize: 'compact', datatype: 'json' }),
  },
  TIME_SERIES_WEEKLY: {
    ttl: 12 * 3600e3,
    params: i => ({ function: 'TIME_SERIES_WEEKLY', symbol: sym(i.symbol), datatype: 'csv' }),
  },
  // Signals tab. from_date is rounded to the first of its month so visitors on different days share one cached copy.
  INSIDER_TRANSACTIONS: {
    ttl: 12 * 3600e3,
    params: i => ({ function: 'INSIDER_TRANSACTIONS', symbol: sym(i.symbol), from_date: fromDate(i.from_date) }),
  },
  CONGRESS_TRADES: {
    ttl: 12 * 3600e3,
    params: i => ({ function: 'CONGRESS_TRADES', symbol: sym(i.symbol) }),
    transform: slimCongress,
  },
  // Company statements for the stock check (symbol only; return_full_data is never sent). Slimmed to the fields the app reads.
  INCOME_STATEMENT: { ttl: 7 * 864e5, params: i => ({ function: 'INCOME_STATEMENT', symbol: sym(i.symbol) }), transform: slimStatements(['fiscalDateEnding', 'reportedCurrency', 'totalRevenue', 'netIncome', 'operatingIncome', 'interestExpense']) },
  BALANCE_SHEET: { ttl: 7 * 864e5, params: i => ({ function: 'BALANCE_SHEET', symbol: sym(i.symbol) }), transform: slimStatements(['fiscalDateEnding', 'reportedCurrency', 'totalAssets', 'totalCurrentAssets', 'totalCurrentLiabilities', 'cashAndShortTermInvestments', 'cashAndCashEquivalentsAtCarryingValue', 'shortLongTermDebtTotal', 'shortTermDebt', 'longTermDebt', 'totalShareholderEquity', 'commonStockSharesOutstanding']) },
  CASH_FLOW: { ttl: 7 * 864e5, params: i => ({ function: 'CASH_FLOW', symbol: sym(i.symbol) }), transform: slimStatements(['fiscalDateEnding', 'reportedCurrency', 'operatingCashflow', 'capitalExpenditures']) },
  EARNINGS: { ttl: 7 * 864e5, params: i => ({ function: 'EARNINGS', symbol: sym(i.symbol) }), transform: slimEarnings },
  // News & sentiment for one ticker (premium on some Alpha Vantage plans). Inputs are normalised so equal requests share one cache entry.
  NEWS_SENTIMENT: {
    ttl: 24 * 3600e3,
    params: newsParams,
  },
};
// Statement payloads carry dozens of fields per period; keep the few the app uses and at most 8 years / 12 quarters.
function slimStatements(keep) {
  return text => {
    let j; try { j = JSON.parse(text); } catch { return text; }
    if (!j || !Array.isArray(j.annualReports) && !Array.isArray(j.quarterlyReports)) return text;
    const pick = r => { const o = {}; keep.forEach(k => { if (r && r[k] != null) o[k] = r[k]; }); return o; };
    return JSON.stringify({ symbol: j.symbol, annualReports: (j.annualReports || []).slice(0, 8).map(pick), quarterlyReports: (j.quarterlyReports || []).slice(0, 12).map(pick) });
  };
}
function slimEarnings(text) {
  let j; try { j = JSON.parse(text); } catch { return text; }
  if (!j || !Array.isArray(j.annualEarnings) && !Array.isArray(j.quarterlyEarnings)) return text;
  const pick = keep => r => { const o = {}; keep.forEach(k => { if (r && r[k] != null) o[k] = r[k]; }); return o; };
  return JSON.stringify({ symbol: j.symbol, annualEarnings: (j.annualEarnings || []).slice(0, 8).map(pick(['fiscalDateEnding', 'reportedEPS'])),
    quarterlyEarnings: (j.quarterlyEarnings || []).slice(0, 12).map(pick(['fiscalDateEnding', 'reportedDate', 'reportedEPS', 'estimatedEPS', 'surprise', 'surprisePercentage'])) });
}
const NEWS_TIME = /^\d{4}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3])[0-5]\d$/;
const bad = m => Object.assign(new Error(m), { status: 400 });
function newsParams(i) {
  i = i && typeof i === 'object' ? i : {};
  const p = { function: 'NEWS_SENTIMENT', tickers: sym(i.tickers) };
  for (const k of ['time_from', 'time_to']) {
    if (i[k] == null || i[k] === '') continue;
    const v = String(i[k]).trim().toUpperCase();
    if (!NEWS_TIME.test(v)) throw bad(`Invalid ${k}; use YYYYMMDDTHHMM.`);
    p[k] = v;
  }
  if (p.time_from && p.time_to && p.time_from > p.time_to) throw bad('time_from must not be after time_to.');
  let limit = 50;
  if (i.limit != null && i.limit !== '') {
    if (!/^\d{1,2}$/.test(String(i.limit)) || (limit = Number(i.limit)) < 1 || limit > 50) throw bad('Invalid limit; use a whole number from 1 to 50.');
  }
  p.limit = String(limit);
  const sort = String(i.sort == null || i.sort === '' ? 'LATEST' : i.sort).trim().toUpperCase();
  if (!['LATEST', 'RELEVANCE', 'EARLIEST'].includes(sort)) throw bad('Invalid sort; use LATEST, RELEVANCE or EARLIEST.');
  p.sort = sort;
  return p;   // return_full_data is never sent
}
function fromDate(d) {
  const min = new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10), def = new Date(Date.now() - 730 * 864e5).toISOString().slice(0, 10);
  const v = /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : def;
  return (v < min ? min : v).slice(0, 8) + '01';
}
// A single stock's congressional history can be several hundred KB, mostly OCR bookkeeping. Keep two years of the fields the app uses.
function slimCongress(text) {
  let j; try { j = JSON.parse(text); } catch { return text; }
  if (!j || !Array.isArray(j.trades)) return text;
  const cut = new Date(Date.now() - 730 * 864e5).toISOString().slice(0, 10);
  const keep = ['chamber', 'politician', 'politician_canonical', 'bioguide_id', 'party', 'state', 'transaction_type', 'transaction_date', 'notification_date', 'filed_date', 'amount_min', 'amount_max', 'owner_code', 'asset_name', 'asset_type_code'];
  const trades = j.trades.filter(t => String(t.transaction_date || '') >= cut).slice(0, 300).map(t => {
    const o = {}; keep.forEach(k => { if (t[k] != null) o[k] = t[k]; });
    if ((t.extraction_flags || []).includes('type_box_partial_transaction')) o.extraction_flags = ['type_box_partial_transaction'];
    return o;
  });
  return JSON.stringify({ symbol: j.symbol, trades, trades_total_count: j.trades_total_count, trades_truncated: j.trades_truncated });
}

/* ---------------- SEC EDGAR insider filings (free, no key; SEC asks for a contact email in the User-Agent) ---------------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
let secNext = 0;
// gap = minimum spacing between SEC calls in ms (125 keeps insider lookups at 8 a second at most; fundamentals use 200 = 5 a second)
async function secGet(url, as = 'json', { gap = 125, ms = 20000 } = {}) {
  const now = Date.now(), at = Math.max(now, secNext); secNext = at + gap;   // stay well under SEC's 10 requests per second
  if (at > now) await sleep(at - now);
  const r = await fetchWithTimeout(url, { headers: { 'User-Agent': `PayoffLab/${CONF.version} ${CONF.secContact}`, Accept: as === 'json' ? 'application/json' : 'application/xml,text/xml,*/*' } }, ms);
  if (!r.ok) throw Object.assign(new Error('SEC HTTP ' + r.status), { status: r.status });
  return as === 'json' ? r.json() : r.text();
}
const xmlDecode = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&(apos|#39);/g, "'").replace(/&amp;/g, '&');
const xInner = (x, t) => { const m = x.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)</${t}>`)); return m ? m[1] : ''; };
const xVal = (x, t) => { const b = xInner(x, t), v = b.match(/<value>([\s\S]*?)<\/value>/); return xmlDecode((v ? v[1] : b.replace(/<[^>]+>/g, '')).trim()); };
const xAll = (x, t) => x.match(new RegExp(`<${t}\\b[^>]*>[\\s\\S]*?</${t}>`, 'g')) || [];
const truthy = v => v === '1' || /^true$/i.test(v);
function parseForm4(xml, filed) {
  const owner = xAll(xml, 'reportingOwner')[0] || '', rel = xInner(owner, 'reportingOwnerRelationship');
  // EDGAR lists people as "LAST FIRST MIDDLE"; add the comma so the app can show "First Middle Last". Companies and funds stay as they are.
  let raw = xVal(owner, 'rptOwnerName');
  if (!raw.includes(',') && !/\b(INC|LLC|L\.?P|LTD|TRUST|FUND|CORP|CO|GROUP|CAPITAL|PARTNERS|HOLDINGS|MANAGEMENT|ADVISORS|FOUNDATION|BANK)\b\.?/i.test(raw)) raw = raw.replace(/^(\S+)\s+(.+)$/, '$1, $2');
  const name = raw + (xAll(xml, 'reportingOwner').length > 1 ? ' and others' : '');
  const title = xVal(rel, 'officerTitle') || (truthy(xVal(rel, 'isDirector')) ? 'Director' : truthy(xVal(rel, 'isTenPercentOwner')) ? '10% owner' : truthy(xVal(rel, 'isOfficer')) ? 'Officer' : 'Insider');
  const box = xVal(xml, 'aff10b5One'), notes = xInner(xml, 'footnotes');
  const plan = truthy(box) || /10b5-1/i.test(notes) ? true : filed >= '2023-04-01' ? false : null;   // checkbox exists on filings from April 2023
  return xAll(xml, 'nonDerivativeTransaction').map(t => ({
    transaction_date: xVal(t, 'transactionDate').slice(0, 10), filed_date: filed, executive: name, executive_title: title,
    acquisition_or_disposal: xVal(xInner(t, 'transactionCoding'), 'transactionCode'), shares: xVal(t, 'transactionShares'), share_price: xVal(t, 'transactionPricePerShare') || '0',
    owned_after: xVal(t, 'sharesOwnedFollowingTransaction') || null, plan_10b5_1: plan, security_type: xVal(t, 'securityTitle'),
  })).filter(r => r.transaction_date && r.acquisition_or_disposal);
}
async function secCik(symbol) {
  let map = await cacheRead('sec-tickers', 7 * 864e5);
  if (!map) { const j = await secGet(`${CONF.secBase}/files/company_tickers.json`); map = {}; for (const k in j) map[String(j[k].ticker).toUpperCase()] = j[k].cik_str; await cacheWrite('sec-tickers', map); }
  return map[symbol] || map[symbol.replace(/\./g, '-')] || null;
}
async function edgarInsiders(symbol, from) {
  const cik = await secCik(symbol);
  if (!cik) return { data: [], source: 'SEC EDGAR', note: `No SEC filer found for ${symbol}.` };
  const sub = await secGet(`${CONF.secDataBase}/submissions/CIK${String(cik).padStart(10, '0')}.json`), rc = (sub.filings && sub.filings.recent) || {};
  const picks = [];
  (rc.form || []).forEach((f, i) => { if ((f === '4' || f === '4/A') && rc.filingDate[i] >= from) picks.push({ acc: rc.accessionNumber[i], filed: rc.filingDate[i], doc: String(rc.primaryDocument[i] || '').split('/').pop() }); });
  const rows = [];
  for (const f of picks.slice(0, 80)) {
    if (!/^[\d-]+$/.test(f.acc) || !/^[\w.\-]+\.xml$/i.test(f.doc)) continue;
    const ck = 'f4-' + f.acc; let parsed = await cacheRead(ck, 3650 * 864e5);   // filings never change
    if (!parsed) {
      try { parsed = parseForm4(await secGet(`${CONF.secBase}/Archives/edgar/data/${cik}/${f.acc.replace(/-/g, '')}/${f.doc}`, 'text'), f.filed); await cacheWrite(ck, parsed); }
      catch (e) { log('Form 4 fetch failed', f.acc, e.message); continue; }
    }
    rows.push(...parsed);
  }
  rows.sort((a, b) => b.transaction_date.localeCompare(a.transaction_date));
  return { data: rows, source: 'SEC EDGAR' };
}
/* ---------------- company fundamentals from SEC filings (free; never touches the Alpha Vantage budget) ---------------- */
const FUND_TTL = 7 * 864e5, fundInflight = new Map();
const fundNotFound = { error: 'not_found', note: 'No SEC filings found for that ticker (funds and non-US companies often have none).' };
// Only the slim result is cached (a few KB per company); the multi-MB companyfacts download is parsed and dropped.
async function loadFundamentals(symbol) {
  const cik = await secCik(symbol);
  if (!cik) return { notFound: true };
  const id = String(cik).padStart(10, '0'), ck = 'fund-' + id;
  const cached = await cacheRead(ck, FUND_TTL);
  if (cached) return { fund: cached, hit: true };
  let sub, facts;
  try {
    sub = await secGet(`${CONF.secDataBase}/submissions/CIK${id}.json`, 'json', { gap: 200 });
    facts = await secGet(`${CONF.secDataBase}/api/xbrl/companyfacts/CIK${id}.json`, 'json', { gap: 200, ms: 60000 });
  } catch (e) { if (e.status === 404) return { notFound: true }; throw e; }
  const meta = parseSubmissions(sub, cik), built = buildFund(facts && facts.facts, { fyEnd: meta.fyEnd });
  if (!built.annual.length && !built.quarterly.length) return { notFound: true };
  const fund = { v: 1, sym: symbol, name: meta.name || String(facts && facts.entityName || ''), industry: meta.industry, source: 'sec', asOf: new Date().toISOString(),
    fyEnd: meta.fyEnd || built.fyEnd || '', tenK: meta.tenK, annual: built.annual, quarterly: built.quarterly };
  await cacheWrite(ck, fund);
  return { fund };
}
async function handleFundamentals(req, res, ip, url) {
  if (limited('data', ip, CONF.rlData)) return jsonErr(res, 429, 'Too many data requests. Try again in a few minutes.');
  const symbol = sym(url.searchParams.get('symbol'));
  if (!features.sec) return send(res, 501, { error: 'sec_off', note: 'Set SEC_CONTACT_EMAIL to load company financials from SEC filings for free.' });
  try {
    let job = fundInflight.get(symbol);
    if (!job) { job = loadFundamentals(symbol); fundInflight.set(symbol, job); job.then(() => fundInflight.delete(symbol), () => fundInflight.delete(symbol)); }
    const out = await job;
    if (out.notFound) return send(res, 404, fundNotFound);
    return send(res, 200, { ...out.fund, sym: symbol }, undefined, { 'X-Cache': out.hit ? 'hit' : 'miss' });
  } catch (err) {
    log('SEC fundamentals failed for', symbol + ':', err.message);
    return send(res, 502, { error: 'upstream', note: 'SEC filings could not be loaded right now. Try again in a minute.' });
  }
}
function sym(s) {
  const v = String(s || '').trim().toUpperCase();
  if (!SYMBOL.test(v)) throw Object.assign(new Error('Invalid ticker symbol.'), { status: 400 });
  return v;
}
const budget = { day: '', used: 0 };
// Once Alpha Vantage says NEWS_SENTIMENT is premium, stop asking for 7 days (flag kept in the cache dir so a restart remembers).
const NEWS_PAID_MS = 7 * 864e5, NEWS_FLAG = 'news-paid';
const PAID_MSG = 'That data needs a paid Alpha Vantage plan, so it is not available on this server.';
let newsPaidAt = 0;
try { const t = JSON.parse(fs.readFileSync(path.join(CONF.cacheDir, NEWS_FLAG + '.json'), 'utf8')).at; if (Number.isFinite(t)) newsPaidAt = t; } catch {}
const newsPaid = () => newsPaidAt > 0 && Date.now() - newsPaidAt < NEWS_PAID_MS;
// The free Alpha Vantage key also allows only about 5 calls a minute; queue calls instead of letting them fail.
const avTimes = [];
let avWaiting = 0;   // calls currently queued for the per-minute allowance (shown on the admin page)
async function avPace() {
  avWaiting++;
  try {
    for (;;) { const now = Date.now(); while (avTimes.length && now - avTimes[0] > 61000) avTimes.shift();
      if (avTimes.length < num('AV_PER_MINUTE', 5)) { avTimes.push(now); return; } await sleep(Math.min(5000, 61500 - (now - avTimes[0]))); }
  } finally { avWaiting--; }
}
function avDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (budget.day !== today) { budget.day = today; budget.used = 0; }
}
const avRemaining = () => { avDay(); return Math.max(0, CONF.avBudget - budget.used); };
// Background requests (X-Priority: background) may not use the last AV_RESERVE calls of the day.
function spend(background) {
  avDay();
  const left = CONF.avBudget - budget.used;
  if (left <= 0) return 'limit';
  if (background && left <= CONF.avReserve) return 'reserved';
  budget.used++; return 'ok';
}
// Sort an Alpha Vantage reply: ok | paid | minute | daily | other (other = e.g. "Invalid API call", passed through untouched)
function classifyAv(text) {
  if (!looksLikeError(text)) return 'ok';
  const t = text.toLowerCase();
  if (/premium endpoint|paid endpoint|requires? (a )?(paid|premium)/.test(t)) return 'paid';
  if (/per minute|per second|frequency/.test(t)) return 'minute';
  if (/per day|daily|25 requests/.test(t)) return 'daily';
  if (/rate limit|thank you for using alpha vantage/.test(t)) return 'minute';
  return 'other';
}
const jitter = (base, n) => Math.random() * Math.min(60000, base * 2 ** n);   // exponential backoff, full jitter, capped at 60 s
// Some Alpha Vantage notices quote the caller's API key back. Remove it before the text can be cached or sent to a browser.
const scrubKey = t => (CONF.avKey.length >= 6 ? t.split(CONF.avKey).join('[api key]') : t);
const inflight = new Map();
async function cacheRead(key, ttl) {
  try {
    const f = path.join(CONF.cacheDir, key + '.json');
    const st = await fsp.stat(f);
    if (Date.now() - st.mtimeMs > ttl) return null;
    return JSON.parse(await fsp.readFile(f, 'utf8'));
  } catch { return null; }
}
async function cacheWrite(key, entry) {
  try {
    await fsp.mkdir(CONF.cacheDir, { recursive: true });
    const f = path.join(CONF.cacheDir, key + '.json'), tmp = f + '.' + process.pid + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(entry)); await fsp.rename(tmp, f);
  } catch (e) { log('cache write failed:', e.message); }
}
const looksLikeError = body => /"(Note|Information|Error Message|error)"\s*:/.test(body.slice(0, 600));

async function fredRate() {
  const u = new URL(CONF.fredBase);
  Object.entries({ series_id: 'DGS3MO', api_key: CONF.fredKey, file_type: 'json', sort_order: 'desc', limit: '10' }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetchWithTimeout(u, { headers: { Accept: 'application/json' } }, 20000);
  if (!r.ok) throw new Error('FRED HTTP ' + r.status);
  const j = await r.json();
  const data = (j.observations || []).filter(o => o.value && o.value !== '.').map(o => ({ date: o.date, value: o.value }));
  if (!data.length) throw new Error('FRED returned no observations');
  return { name: '3-Month Treasury Constant Maturity Rate (FRED DGS3MO)', interval: 'daily', unit: 'percent', data };
}

async function handleData(req, res, ip) {
  if (!features.data && !features.sec) return jsonErr(res, 404, 'Real market data is not set up on this server.');
  if (limited('data', ip, CONF.rlData)) return jsonErr(res, 429, 'Too many data requests. Try again in a few minutes.');
  const body = await readJson(req, 4096);
  const tool = TOOLS[body.tool];
  if (!tool) return jsonErr(res, 400, 'That data request is not allowed.');
  if (!features.data && body.tool !== 'INSIDER_TRANSACTIONS') return jsonErr(res, 404, 'This server only has SEC insider data set up.');
  const background = String(req.headers['x-priority'] || '').toLowerCase() === 'background';
  const params = tool.params(body.input || {});
  const key = crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 32);
  if (params.function === 'NEWS_SENTIMENT' && newsPaid()) return jsonErr(res, 403, PAID_MSG);   // refused without spending budget

  const cached = await cacheRead(key, tool.ttl);
  if (cached) return send(res, 200, cached.body, cached.type, { 'X-Cache': 'hit' });

  if (inflight.has(key)) { const e = await inflight.get(key); return e ? send(res, 200, e.body, e.type, { 'X-Cache': 'shared' }) : jsonErr(res, 502, 'Market data request failed.'); }
  const job = (async () => {
    // Treasury rate from FRED when a key is configured (official Federal Reserve data, no Alpha Vantage quota used)
    if (params.function === 'TREASURY_YIELD' && params.maturity === '3month' && CONF.fredKey) {
      try { const j = await fredRate(); const e = { type: 'application/json; charset=utf-8', body: JSON.stringify(j) }; await cacheWrite(key, { tool: body.tool, ...e }); return e; }
      catch (e) { log('FRED failed, falling back to Alpha Vantage:', e.message); }
    }
    // Insider trades straight from the SEC when a contact email is configured: free, includes the 10b5-1 plan checkbox
    if (params.function === 'INSIDER_TRANSACTIONS' && CONF.secContact) {
      try { const j = await edgarInsiders(params.symbol, params.from_date); const e = { type: 'application/json; charset=utf-8', body: JSON.stringify(j) }; await cacheWrite(key, { tool: body.tool, ...e }); return e; }
      catch (e) { log('SEC EDGAR failed:', e.message); if (!features.data) return { fail: 'SEC EDGAR could not be reached. Try again later.' }; }
    }
    const spent = spend(background);
    if (spent !== 'ok') return spent === 'reserved' ? { reserved: true } : { limit: true };
    const u = new URL(CONF.avBase);
    Object.entries({ ...params, apikey: CONF.avKey }).forEach(([k, v]) => u.searchParams.set(k, v));
    let minuteRetries = 0, netRetries = 0;
    for (;;) {
      await avPace();
      let r, text;
      try { r = await fetchWithTimeout(u, {}, 25000); text = scrubKey(await r.text()); }
      catch (err) {
        if (netRetries++ >= 1) throw err;
        log('Alpha Vantage network error, retrying once:', err.message);
        await sleep(jitter(CONF.avRetryBase, 0)); const c = await cacheRead(key, tool.ttl); if (c) return c; continue;
      }
      if (r.status >= 500) {
        if (netRetries++ >= 1) return { fail: 'Alpha Vantage HTTP ' + r.status };
        await sleep(jitter(CONF.avRetryBase, 0)); const c = await cacheRead(key, tool.ttl); if (c) return c; continue;
      }
      if (!r.ok) return { fail: 'Alpha Vantage HTTP ' + r.status };
      const kind = classifyAv(text);
      if (kind === 'paid') {
        if (params.function === 'NEWS_SENTIMENT') { newsPaidAt = Date.now(); await cacheWrite(NEWS_FLAG, { at: newsPaidAt }); log('NEWS_SENTIMENT is a premium endpoint; refusing it for 7 days'); }
        return { paid: true };
      }
      if (kind === 'daily') { avDay(); budget.used = CONF.avBudget; log('Alpha Vantage daily limit reached; refusing new calls until midnight UTC'); return { limit: true }; }
      if (kind === 'minute') {
        if (minuteRetries >= 2) return { busy: true };
        const wait = jitter(CONF.avRetryBase, minuteRetries++);
        log(`Alpha Vantage per-minute limit, retry ${minuteRetries}/2 in ${Math.round(wait)} ms`);
        await sleep(wait); const c = await cacheRead(key, tool.ttl); if (c) return c; continue;
      }
      const type = params.datatype === 'csv' && !text.trimStart().startsWith('{') ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8';
      const e = { type, body: tool.transform && kind === 'ok' ? tool.transform(text) : text };
      if (kind === 'ok') await cacheWrite(key, { tool: body.tool, ...e });
      return e;
    }
  })();
  inflight.set(key, job.then(e => (e && e.body ? e : null)).catch(() => null));
  try {
    const e = await job;
    if (e.limit) return jsonErr(res, 429, `This server reached its daily market data limit (${CONF.avBudget} requests). Saved data still works; new data resets at midnight UTC.`);
    if (e.reserved) return send(res, 429, { error: 'reserved', note: 'Saving the last free requests for things you open yourself.' });
    if (e.paid) return jsonErr(res, 403, PAID_MSG);
    if (e.busy) return jsonErr(res, 429, 'Alpha Vantage is busy right now. Try again in a minute.');
    if (e.fail) return jsonErr(res, 502, e.fail);
    return send(res, 200, e.body, e.type, { 'X-Cache': 'miss' });
  } catch (err) {
    log('data error:', err.message);
    return jsonErr(res, 502, err.name === 'AbortError' ? 'Alpha Vantage timed out.' : 'Market data request failed.');
  } finally { inflight.delete(key); }
}

/* ---------------- Alpaca market data (free plan, IEX feed) and the Breakout watch scanner ---------------- */
// Daily prices, most-active stocks, top gainers and the asset list come from Alpaca's free plan. The keys travel only in
// request headers to ALPACA_DATA_URL / ALPACA_TRADING_URL; they are never logged, cached or returned. Daily bars are cached per
// symbol per UTC day; the scan result is cached for SCAN_TTL_MIN minutes and concurrent requests share one scan.
const ALP = { day: '', requests: 0, lastOk: null, lastError: null, scanAsOf: null };
const alpTimes = [];
function alpDay() { const d = new Date().toISOString().slice(0, 10); if (ALP.day !== d) { ALP.day = d; ALP.requests = 0; } }
async function alpPace() {   // stay under ALPACA_PER_MINUTE requests in any rolling minute
  for (;;) {
    const now = Date.now(); while (alpTimes.length && now - alpTimes[0] > 60500) alpTimes.shift();
    if (alpTimes.length < CONF.alpacaPerMinute) { alpTimes.push(now); return; }
    await sleep(Math.min(5000, 60600 - (now - alpTimes[0])));
  }
}
const alpFail = (message, status) => { ALP.lastError = { at: new Date().toISOString(), message }; return Object.assign(new Error(message), { status }); };
async function alpacaGet(base, pathname, params = {}) {
  const u = new URL(base + pathname);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  let limitRetries = 0, otherRetries = 0;
  for (;;) {
    await alpPace(); alpDay(); ALP.requests++;
    let r;
    try {
      r = await fetchWithTimeout(u, { redirect: 'error', headers: { 'APCA-API-KEY-ID': CONF.alpacaId, 'APCA-API-SECRET-KEY': CONF.alpacaSecret, Accept: 'application/json' } }, 45000);
    } catch (err) {
      if (otherRetries++ >= 2) throw alpFail(err.name === 'AbortError' ? 'Alpaca timed out' : 'Alpaca could not be reached');
      await sleep(jitter(CONF.alpacaRetryBase, otherRetries)); continue;
    }
    if (r.status === 429) {
      await r.arrayBuffer().catch(() => {});
      if (limitRetries >= 4) throw alpFail('Alpaca rate limit (HTTP 429)', 429);
      const ra = Number(r.headers.get('retry-after')), wait = Number.isFinite(ra) && ra > 0 ? Math.min(60000, ra * 1000) : jitter(CONF.alpacaRetryBase, limitRetries);
      log(`Alpaca rate limit, retry ${limitRetries + 1}/4 in ${Math.round(wait)} ms`); limitRetries++;
      await sleep(wait); continue;
    }
    if (r.status >= 500) {
      await r.arrayBuffer().catch(() => {});
      if (otherRetries++ >= 2) throw alpFail('Alpaca HTTP ' + r.status, r.status);
      await sleep(jitter(CONF.alpacaRetryBase, otherRetries)); continue;
    }
    if (r.status === 401 || r.status === 403) { await r.arrayBuffer().catch(() => {}); throw alpFail(`Alpaca rejected the API keys (HTTP ${r.status})`, r.status); }
    if (!r.ok) { await r.arrayBuffer().catch(() => {}); throw alpFail('Alpaca HTTP ' + r.status, r.status); }
    let j; try { j = await r.json(); } catch { throw alpFail('Alpaca sent an unreadable answer'); }
    ALP.lastOk = new Date().toISOString();
    return j;
  }
}
const utcDay = () => new Date().toISOString().slice(0, 10);
// Daily rows for up to 50 symbols per request (~2 years + 30 days back), following next_page_token. Writes each symbol's slim rows to the cache.
async function fetchBars(chunk) {
  const start = new Date(Date.now() - (730 + 30) * 864e5).toISOString().slice(0, 10), raw = {};
  let token = '', pages = 0;
  do {
    const pg = parseBarsPage(await alpacaGet(CONF.alpacaData, '/v2/stocks/bars', { symbols: chunk.join(','), timeframe: '1Day', start, adjustment: 'split', feed: 'iex', limit: '10000', page_token: token }));
    for (const s of Object.keys(pg.bars)) (raw[s] || (raw[s] = [])).push(...pg.bars[s]);
    token = pg.next;
  } while (token && ++pages < 60);
  const out = new Map(), day = utcDay();
  for (const s of chunk) { const rows = normBars(raw[s]).slice(-520); out.set(s, rows); await cacheWrite('alp-bars-' + s, { tool: 'ALPACA_BARS', day, rows }); }
  return out;
}
const barJobs = new Map();   // symbol -> promise of rows, so concurrent requests for one symbol share a download
async function loadBars(symbols) {
  const out = new Map(), waits = [], fresh = [], day = utcDay();
  for (const s of new Set(symbols)) {
    const c = await cacheRead('alp-bars-' + s, 36 * 3600e3);
    if (c && c.day === day && Array.isArray(c.rows)) { out.set(s, c.rows); continue; }
    const job = barJobs.get(s);
    if (job) waits.push(job.then(rows => out.set(s, rows))); else fresh.push(s);
  }
  for (let i = 0; i < fresh.length; i += 50) {
    const chunk = fresh.slice(i, i + 50), p = fetchBars(chunk);
    for (const s of chunk) {
      const j = p.then(m => m.get(s) || []); barJobs.set(s, j);
      j.then(() => barJobs.delete(s), () => barJobs.delete(s));
      waits.push(j.then(rows => out.set(s, rows)));
    }
  }
  await Promise.all(waits);
  return out;
}
// Symbol -> { name, exchange } for active US stocks; refreshed every 24 hours (slim map on disk, the full list is dropped).
const ASSETS_TTL = 24 * 3600e3;
let assetsMem = null, assetsJob = null;
let alpacaGen = 0;   // bumped when the Alpaca keys change: work started with the old keys must not fill the caches afterwards
async function loadAssets() {
  if (assetsMem && Date.now() - assetsMem.at < ASSETS_TTL) return assetsMem.map;
  const c = await cacheRead('alp-assets', ASSETS_TTL);
  if (c && c.map && typeof c.map === 'object') { assetsMem = { at: Number.isFinite(c.at) ? c.at : Date.now(), map: c.map }; return c.map; }
  if (!assetsJob) {
    const gen = alpacaGen;
    const job = assetsJob = (async () => {
      const map = parseAssets(await alpacaGet(CONF.alpacaTrading, '/v2/assets', { status: 'active', asset_class: 'us_equity' }));
      if (gen === alpacaGen) { assetsMem = { at: Date.now(), map }; await cacheWrite('alp-assets', { tool: 'ALPACA_ASSETS', at: assetsMem.at, map }); }
      return map;
    })();
    const done = () => { if (assetsJob === job) assetsJob = null; };
    job.then(done, done);
  }
  return assetsJob;
}
let scanCache = null, scanJob = null;   // scanCache = { at, data } with every candidate; the response applies ?all=1 and the cap
async function runScan() {
  const gen = alpacaGen;
  const [act, mov, assets] = await Promise.all([
    alpacaGet(CONF.alpacaData, '/v1beta1/screener/stocks/most-actives', { by: 'volume', top: '100' }),
    alpacaGet(CONF.alpacaData, '/v1beta1/screener/stocks/movers', { top: '50' }),
    loadAssets(),
  ]);
  const actives = parseMostActives(act), gainers = parseMovers(mov).gainers, mover = new Map(gainers.map(g => [g.sym, g]));
  const keep = [];
  for (const s of new Set([...actives.map(a => a.sym), ...gainers.map(g => g.sym)])) {
    const m = mover.get(s);   // gainers carry a live price, so expensive ones are dropped before any prices are downloaded
    if (!candidateReason(assets[s], m && m.price != null ? m.price : null, CONF.scanMin, CONF.scanMax)) keep.push(s);
  }
  const bars = await loadBars(keep), items = [];
  let afterFilter = 0;
  for (const s of keep) {
    const rows = bars.get(s) || [], m = mover.get(s), last = rows.length ? rows[rows.length - 1].c : null;
    if (candidateReason(assets[s], m && m.price != null ? m.price : last, CONF.scanMin, CONF.scanMax)) continue;
    afterFilter++;
    const item = buildItem(s, assets[s], rows, m);
    if (item) items.push(item);
  }
  const at = Date.now(), data = {
    asOf: new Date(at).toISOString(), source: 'alpaca', feedNote: FEED_NOTE, filter: filterText(CONF.scanMin, CONF.scanMax),
    universe: { mostActive: actives.length, gainers: gainers.length, afterFilter }, items: sortItems(items),
  };
  const result = { at, data };
  if (gen === alpacaGen) { scanCache = result; ALP.scanAsOf = data.asOf; }   // a scan begun before a key change is not kept
  return result;
}
const alpacaOff = res => send(res, 501, { error: 'alpaca_off', note: 'Add your free Alpaca paper-trading API keys (ALPACA_KEY_ID, ALPACA_SECRET_KEY) to turn on the Breakout watch scanner.' });
const alpacaDown = (res, err) => send(res, 502, { error: 'upstream', note: err && err.status && (err.status === 401 || err.status === 403) ? 'Alpaca rejected the API keys. Check ALPACA_KEY_ID and ALPACA_SECRET_KEY.' : 'Alpaca could not be reached right now. Try again in a minute.' });
async function handleScan(req, res, ip, url) {
  if (!features.alpaca) return alpacaOff(res);
  if (limited('scan', ip, CONF.rlData)) return jsonErr(res, 429, 'Too many data requests. Try again in a few minutes.');
  let hit = scanCache && Date.now() - scanCache.at < CONF.scanTtlMin * 60000 ? 'hit' : '', stale = false, cur = scanCache;
  try {
    if (!hit) {
      hit = scanJob ? 'shared' : 'miss';
      if (!scanJob) { const job = scanJob = runScan(), done = () => { if (scanJob === job) scanJob = null; }; job.then(done, done); }
      cur = await scanJob;
    }
  } catch (err) {
    log('Alpaca scan failed:', err.message);
    if (!scanCache) return alpacaDown(res, err);
    stale = true; hit = 'stale'; cur = scanCache;   // keep serving the last good scan, marked as old
  }
  const all = url.searchParams.get('all') === '1', data = cur.data;
  const items = all ? data.items : data.items.filter(x => x.score >= 2).slice(0, 25);
  return send(res, 200, { ...data, items, ...(stale ? { stale: true } : {}) }, undefined, { 'X-Cache': hit });
}
async function handleBreakout(req, res, ip, url) {
  if (!features.alpaca) return alpacaOff(res);
  if (limited('scan', ip, CONF.rlData)) return jsonErr(res, 429, 'Too many data requests. Try again in a few minutes.');
  const symbol = sym(url.searchParams.get('symbol'));
  try {
    const rows = (await loadBars([symbol])).get(symbol) || [];
    if (!rows.length) return send(res, 404, { error: 'not_found', note: 'Alpaca has no daily prices for that ticker.' });
    const r = breakoutSignals(rows, 'day'), assets = await loadAssets().catch(() => null), a = assets && assets[symbol];
    return send(res, 200, { ...r, sym: symbol, ...(a && a.name ? { name: a.name } : {}), recordText: boRecordText(r) });
  } catch (err) { log('Alpaca breakout failed for', symbol + ':', err.message); return alpacaDown(res, err); }
}
async function handleBars(req, res, ip, url) {
  if (!features.alpaca) return alpacaOff(res);
  if (limited('scan', ip, CONF.rlData)) return jsonErr(res, 429, 'Too many data requests. Try again in a few minutes.');
  const symbol = sym(url.searchParams.get('symbol')), tf = url.searchParams.get('tf') || '1Day';
  if (tf !== '1Day') throw bad('Only tf=1Day is available.');
  try {
    const rows = (await loadBars([symbol])).get(symbol) || [];
    if (!rows.length) return send(res, 404, { error: 'not_found', note: 'Alpaca has no daily prices for that ticker.' });
    return send(res, 200, { sym: symbol, tf, source: 'alpaca', feedNote: FEED_NOTE, rows });
  } catch (err) { log('Alpaca bars failed for', symbol + ':', err.message); return alpacaDown(res, err); }
}

/* ---------------- AI tutor proxy ---------------- */
// Health tracking per upstream: moving averages (alpha 0.3) of latency and failures. The timeout adapts to how fast the model
// has really been, and an optional fallback endpoint takes over when the primary fails or keeps failing (circuit breaker).
const EMA = 0.3, CIRCUIT_MS = 5 * 60e3;
const aiUp = { primary: { lat: null, fail: 0, n: 0, openUntil: 0, lastStatus: 0 }, fallback: { lat: null, fail: 0, n: 0, openUntil: 0, lastStatus: 0 } };
// An HTTP 500 from Ollama usually means the GPU ran out of memory while loading a model; say so in plain words.
const AI_HINT_500 = 'The model server returned an error. If you use Ollama on a small GPU, this often means it ran out of graphics memory while loading another model; try again, or use a smaller backup model.';
const aiRecent = []; let aiLast = 'primary', aiLastAt = 0;
function aiTarget(name) {
  return name === 'fallback' ? { base: CONF.aiFallbackBase, model: CONF.aiFallbackModel, key: CONF.aiFallbackKey } : { base: CONF.aiBase, model: CONF.aiModel, key: CONF.aiKey };
}
function aiNote(name, ok, ms) {
  const h = aiUp[name];
  h.n++; h.fail = EMA * (ok ? 0 : 1) + (1 - EMA) * h.fail;
  if (ok) h.lat = h.lat == null ? ms : EMA * ms + (1 - EMA) * h.lat;
  if (name === 'primary') h.openUntil = ok ? 0 : (hasFallback && h.fail > 0.6 && h.n >= 3 ? Date.now() + CIRCUIT_MS : h.openUntil);
  aiRecent.push(ok); if (aiRecent.length > 3) aiRecent.shift();
  aiLastAt = Date.now(); if (ok) aiLast = name;
}
// Floor of 60 s: a long answer (or a model swap on a small GPU) can take several times longer than a typical short reply.
const aiTimeout = name => { const l = aiUp[name].lat; return l == null ? CONF.aiTimeoutMs : Math.min(CONF.aiTimeoutMs, Math.max(60000, 3 * l)); };
function aiStatus() {
  if (aiRecent.length >= 3 && aiRecent.every(x => !x) && Date.now() - aiLastAt < CIRCUIT_MS) return 'down';
  if (hasFallback && (Date.now() < aiUp.primary.openUntil || aiLast === 'fallback')) return 'degraded';
  const l = aiUp[aiLast].lat ?? aiUp.primary.lat;
  return l != null && l > 15000 ? 'slow' : 'ok';
}
function aiConfig() {
  if (!features.ai) return null;
  const l = aiUp[aiLast].lat ?? aiUp.primary.lat;
  return { model: CONF.aiModel, fallback: hasFallback ? CONF.aiFallbackModel : null, status: aiStatus(), latencyMs: l == null ? null : Math.round(l), vision: !!CONF.aiVisionModel, consensus: CONF.aiConsensus };
}
async function aiCall(name, model, messages, capMs) {
  const t = aiTarget(name), t0 = Date.now();
  try {
    const r = await fetchWithTimeout(t.base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(t.key ? { Authorization: 'Bearer ' + t.key } : {}) },
      body: JSON.stringify({ model, messages, stream: false, temperature: 0.4, max_tokens: CONF.aiMaxTokens }),
    }, Math.min(aiTimeout(name), capMs || Infinity));
    if (!r.ok) {
      log('AI upstream HTTP', r.status, `(${name})`); aiNote(name, false); aiUp[name].lastStatus = r.status;
      return { why: 'The AI model returned an error (' + r.status + ').', ...(r.status === 500 ? { hint: AI_HINT_500 } : {}) };
    }
    const j = await r.json();
    const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!content) { aiNote(name, false); return { why: 'The AI model returned an empty answer.' }; }
    aiNote(name, true, Date.now() - t0); aiUp[name].lastStatus = 0;
    return { content: String(content) };
  } catch (err) {
    log('AI error:', `(${name})`, err.message); aiNote(name, false); aiUp[name].lastStatus = 0;
    return { why: err.name === 'AbortError' ? 'The AI model took too long to answer; it may be busy or still loading.' : 'The AI model could not be reached.' };
  }
}
const IMG_URL = /^(data:image\/|https:\/\/)/i;
function cleanContent(c) {
  if (typeof c === 'string') return c.slice(0, 60000);
  if (!Array.isArray(c)) return '';
  const parts = [];
  for (const p of c) {
    if (p && p.type === 'text' && typeof p.text === 'string') parts.push({ type: 'text', text: p.text.slice(0, 60000) });
    else if (p && p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string' && IMG_URL.test(p.image_url.url)) parts.push({ type: 'image_url', image_url: { url: p.image_url.url } });
  }
  return parts.length ? parts : '';
}
// Self-consistency: of several answers, keep the one most similar (average word-set Jaccard) to the others; ties go to the shortest.
const wordSet = t => new Set(t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let n = 0; for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}
function pickConsensus(answers) {
  if (answers.length < 2) return answers[0];
  const sets = answers.map(wordSet); let best = null;
  answers.forEach((a, i) => {
    let sum = 0; sets.forEach((x, j) => { if (i !== j) sum += jaccard(sets[i], x); });
    const avg = sum / (answers.length - 1);
    if (!best || avg > best.avg + 1e-9 || (Math.abs(avg - best.avg) <= 1e-9 && a.length < best.a.length)) best = { a, avg };
  });
  return best.a;
}
const hasImage = m => m && Array.isArray(m.content) && m.content.some(p => p && p.type === 'image_url');
async function handleAi(req, res, ip) {
  if (!features.ai) return jsonErr(res, 404, 'The AI tutor is not set up on this server.');
  if (limited('ai', ip, CONF.rlAi)) return jsonErr(res, 429, 'Too many tutor questions. Try again in a few minutes.');
  // Text requests stay under 300 KB; only requests that carry an image may be up to 6 MB.
  const raw = await readBody(req, 6 * 1024 * 1024);
  if (raw.length > 300 * 1024 && !raw.includes('image_url')) return jsonErr(res, 413, 'Request too large');
  let body; try { body = JSON.parse(raw || '{}'); } catch { return jsonErr(res, 400, 'Invalid JSON'); }
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const vision = msgs.some(hasImage);
  if (vision && !CONF.aiVisionModel) return send(res, 400, { error: 'vision_off' });
  const clean = msgs.slice(-24).filter(m => m && ['user', 'assistant', 'system'].includes(m.role))
    .map(m => ({ role: m.role, content: vision ? cleanContent(m.content) : (typeof m.content === 'string' ? m.content.slice(0, 60000) : '') })).filter(m => m.content.length);
  if (!clean.length || clean[clean.length - 1].role !== 'user') return jsonErr(res, 400, 'The conversation must end with a question.');
  // Order of attempts: primary first, unless its circuit is open (then the fallback first and the primary is the safety net).
  // After the circuit window ends the primary goes first again, which doubles as the probe. Image requests only go to the vision model.
  let order = ['primary'];
  if (!vision && hasFallback) order = Date.now() < aiUp.primary.openUntil ? ['fallback', 'primary'] : ['primary', 'fallback'];
  let why = 'The AI model could not be reached.';
  // Optional AI_CONSENSUS: ask the primary model N times at once (text only) and answer with the most agreed-upon reply.
  if (CONF.aiConsensus > 1 && !vision && order[0] === 'primary') {
    const outs = await Promise.all(Array.from({ length: CONF.aiConsensus }, () => aiCall('primary', aiTarget('primary').model, clean)));
    const ok = outs.filter(o => o.content).map(o => o.content);
    if (ok.length) return send(res, 200, { choices: [{ message: { role: 'assistant', content: pickConsensus(ok) } }] }, undefined, { 'X-AI-Upstream': 'primary', 'X-AI-Consensus': String(ok.length) });
    why = outs[0].why; order = order.slice(1);   // primary already tried; fall through to the fallback
  }
  // Whole request stays inside AI_TOTAL_MS (default 95 s), because Cloudflare tunnels cut a response off after 100 s.
  const t0 = Date.now();
  for (const name of order) {
    const left = CONF.aiTotalMs - (Date.now() - t0);
    if (left < 15000) { why = 'The AI model took too long to answer; it may be busy or still loading.'; break; }
    const out = await aiCall(name, vision ? CONF.aiVisionModel : aiTarget(name).model, clean, left);
    if (out.content) return send(res, 200, { choices: [{ message: { role: 'assistant', content: out.content } }] }, undefined, { 'X-AI-Upstream': name });
    why = out.why;
  }
  return jsonErr(res, 502, why);
}

/* ---------------- static files ---------------- */
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
const fileCache = new Map();
async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  let entry = fileCache.get(file);
  if (!entry) {
    try {
      const buf = await fsp.readFile(file), ext = path.extname(file).toLowerCase(), type = TYPES[ext] || 'application/octet-stream';
      const etag = '"' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '"';
      const gz = /^(text|application\/(json|manifest)|image\/svg)/.test(type) && buf.length > 1024 ? zlib.gzipSync(buf, { level: 9 }) : null;
      entry = { buf, gz, type, etag, ext };
      fileCache.set(file, entry);
    } catch {
      // single-page app: unknown paths without an extension fall back to the app
      if (!path.extname(rel)) return serveStatic(req, res, '/index.html');
      return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    }
  }
  const cache = entry.ext === '.html' || rel === '/sw.js' ? 'no-cache' : 'public, max-age=86400';
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, baseHeaders({ ETag: entry.etag, 'Cache-Control': cache })); return res.end(); }
  const useGz = entry.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = useGz ? entry.gz : entry.buf;
  res.writeHead(200, baseHeaders({ 'Content-Type': entry.type, 'Content-Length': body.length, ETag: entry.etag, 'Cache-Control': cache, Vary: 'Accept-Encoding', ...(useGz ? { 'Content-Encoding': 'gzip' } : {}) }));
  res.end(req.method === 'HEAD' ? undefined : body);
}

/* ---------------- administrator page (off unless ADMIN_TOKEN is 24+ characters) ---------------- */
const adminOn = CONF.adminToken.length >= 24;
const sha256 = v => crypto.createHash('sha256').update(v).digest();
const adminDigest = adminOn ? sha256(CONF.adminToken) : null;
const ADMIN_MAX_FAILS = 5, ADMIN_LOCK_MS = 15 * 60e3;
const adminFails = new Map();   // ip -> { n, first }
setInterval(() => { const now = Date.now(); for (const [k, f] of adminFails) if (now > f.first + ADMIN_LOCK_MS) adminFails.delete(k); }, 60000).unref();
const reqStats = { total: 0, byRoute: Object.create(null), errors5xx: 0, rateLimited: 0 };
function routeLabel(p) {
  if (p === '/healthz' || p === '/admin' || p === '/admin/' || p === '/admin.html' || p.startsWith('/api/admin')) return null;   // polling and admin calls would drown the counts
  if (p === '/api/config' || p === '/api/data' || p === '/api/fundamentals' || p === '/api/scan' || p === '/api/breakout' || p === '/api/bars') return p;
  if (p === '/api/ai/chat/completions') return '/api/ai';
  return p.startsWith('/api/') ? '/api/other' : 'static';
}
const isAdminPath = p => p === '/admin' || p === '/admin/' || p === '/admin.html';
const mask = v => maskValue(v);
const safeUrl = u => { if (!u) return 'not set'; try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, ''); } catch { return 'invalid URL'; } };   // no user:password, no query
const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };

function adminSettings() {
  const on = (v, d = 'not set') => (v === '' || v == null ? d : String(v));
  return [
    { name: 'AV_API_KEY', value: mask(CONF.avKey), note: 'Alpha Vantage key. Real market data is off without it.' },
    { name: 'AV_BASE_URL', value: safeUrl(CONF.avBase), note: 'Where Alpha Vantage calls go. Change only for testing.' },
    { name: 'AV_DAILY_BUDGET', value: String(CONF.avBudget), note: 'Most Alpha Vantage calls this server makes per UTC day.' },
    { name: 'AV_RESERVE', value: String(CONF.avReserve), note: 'Last calls of the day kept for things a visitor opens on purpose.' },
    { name: 'AV_PER_MINUTE', value: String(num('AV_PER_MINUTE', 5)), note: 'Alpha Vantage calls per minute. Extra calls wait in a queue.' },
    { name: 'AV_RETRY_BASE_MS', value: String(CONF.avRetryBase), note: 'First wait before retrying a per-minute limit (milliseconds).' },
    { name: 'ALPACA_KEY_ID', value: mask(CONF.alpacaId), note: 'Free Alpaca paper-trading key ID. Turns on the Breakout watch scanner and Alpaca daily prices.' },
    { name: 'ALPACA_SECRET_KEY', value: CONF.alpacaSecret ? 'set (••••)' : 'not set', note: 'Alpaca secret. Never shown, not even the last characters.' },
    { name: 'ALPACA_DATA_URL', value: safeUrl(CONF.alpacaData), note: 'Where Alpaca price calls go. Change only for testing.' },
    { name: 'ALPACA_TRADING_URL', value: safeUrl(CONF.alpacaTrading), note: 'Where the Alpaca asset list (names, exchanges) is read. Paper trading host; no orders are ever sent.' },
    { name: 'ALPACA_PER_MINUTE', value: String(CONF.alpacaPerMinute), note: 'Alpaca calls per minute at most (the free plan allows 200).' },
    { name: 'ALPACA_RETRY_BASE_MS', value: String(CONF.alpacaRetryBase), note: 'First wait before retrying an Alpaca 429 or 5xx (milliseconds, doubles with randomness, max 60 s).' },
    { name: 'SCAN_MIN_PRICE', value: String(CONF.scanMin), note: 'Breakout watch: lowest last price included (dollars).' },
    { name: 'SCAN_MAX_PRICE', value: String(CONF.scanMax), note: 'Breakout watch: highest last price included (dollars).' },
    { name: 'SCAN_TTL_MIN', value: String(CONF.scanTtlMin), note: 'Breakout watch: minutes a finished scan is reused.' },
    { name: 'FRED_API_KEY', value: mask(CONF.fredKey), note: 'Optional. Serves the 3-month Treasury rate from the Federal Reserve.' },
    { name: 'SEC_CONTACT_EMAIL', value: on(CONF.secContact), note: 'Optional. Turns on insider trades and company financials from SEC EDGAR. Sent only to sec.gov.' },
    { name: 'AI_BASE_URL', value: safeUrl(CONF.aiBase), note: 'Main AI model server. The tutor is off when empty.' },
    { name: 'AI_MODEL', value: on(CONF.aiModel), note: 'Main model name. The server always uses this one.' },
    { name: 'AI_API_KEY', value: mask(CONF.aiKey), note: 'Key for hosted AI providers. Not needed for Ollama.' },
    { name: 'AI_MAX_TOKENS', value: String(CONF.aiMaxTokens), note: 'Cap on tutor answer length.' },
    { name: 'AI_TIMEOUT_MS', value: String(CONF.aiTimeoutMs), note: 'Longest wait for the model (milliseconds).' },
    { name: 'AI_TOTAL_MS', value: String(CONF.aiTotalMs), note: 'Longest wait for one tutor answer, backup model included (milliseconds). Keep under 100000 behind a Cloudflare tunnel.' },
    { name: 'AI_FALLBACK_BASE_URL', value: safeUrl(CONF.aiFallbackBase), note: 'Optional backup model server.' },
    { name: 'AI_FALLBACK_MODEL', value: on(CONF.aiFallbackModel), note: 'Backup model name.' },
    { name: 'AI_FALLBACK_API_KEY', value: mask(CONF.aiFallbackKey), note: 'Key for the backup endpoint, if it needs one.' },
    { name: 'AI_VISION_MODEL', value: on(CONF.aiVisionModel), note: 'Optional model that can read pictures. Without it, image questions are refused.' },
    { name: 'AI_CONSENSUS', value: String(CONF.aiConsensus), note: '1 = off. Higher asks the main model that many times and keeps the most agreed answer.' },
    { name: 'TRUST_PROXY', value: String(CONF.trustProxy), note: 'True behind the tunnel so each visitor is counted by their real IP.' },
    { name: 'RATE_LIMIT_AI', value: String(CONF.rlAi), note: 'Tutor questions per visitor per window.' },
    { name: 'RATE_LIMIT_DATA', value: String(CONF.rlData), note: 'Data requests per visitor per window.' },
    { name: 'RATE_LIMIT_WINDOW_MS', value: String(CONF.rlWindowMs), note: 'Length of the rate-limit window (milliseconds).' },
    { name: 'BASIC_AUTH_USER', value: on(CONF.authUser), note: 'Optional site-wide username.' },
    { name: 'BASIC_AUTH_PASS', value: mask(CONF.authPass), note: 'Optional site-wide password.' },
    { name: 'ADMIN_TOKEN', value: mask(CONF.adminToken), note: 'Unlocks this page. Never shown in full.' },
    { name: 'TUNNEL_TOKEN', value: mask(env('TUNNEL_TOKEN')), note: 'Cloudflare tunnel token: saved on this page or set in .env. Never shown in full.' },
    { name: 'CACHE_DIR', value: CONF.cacheDir, note: 'Where saved market data lives (a Docker volume).' },
    { name: 'PORT', value: String(CONF.port), note: 'Port the app listens on inside the container.' },
    { name: 'APP_VERSION', value: CONF.version, note: 'Version label.' },
  ];
}

// Cache files are named by hash, so each entry stores its tool as the first key. SEC filing files are recognised by name.
const CACHE_GROUPS = new Set([...Object.keys(TOOLS), 'SEC_EDGAR', 'SEC_FUNDAMENTALS', 'ALPACA_BARS', 'ALPACA_ASSETS', 'UNKNOWN']);
async function cacheTool(dir, name) {
  if (name.startsWith('fund-')) return 'SEC_FUNDAMENTALS';
  if (name.startsWith('alp-bars-')) return 'ALPACA_BARS';
  if (name === 'alp-assets.json') return 'ALPACA_ASSETS';
  if (name === 'sec-tickers.json' || name.startsWith('f4-')) return 'SEC_EDGAR';
  let fh;
  try {
    fh = await fsp.open(path.join(dir, name), 'r');
    const b = Buffer.alloc(80), { bytesRead } = await fh.read(b, 0, 80, 0);
    const m = /^\{"tool":"([A-Z_]+)"/.exec(b.toString('utf8', 0, bytesRead));
    return m && TOOLS[m[1]] ? m[1] : 'UNKNOWN';
  } catch { return 'UNKNOWN'; } finally { if (fh) await fh.close().catch(() => {}); }
}
// Regular .json files only (the news-paid flag is not data). Names come from readdir, never from the request.
async function cacheFiles() {
  let ents; try { ents = await fsp.readdir(CONF.cacheDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const d of ents) {
    if (!d.isFile() || !/^[\w.\-]+\.json$/.test(d.name) || d.name === NEWS_FLAG + '.json') continue;
    try { const st = await fsp.stat(path.join(CONF.cacheDir, d.name)); out.push({ name: d.name, bytes: st.size }); } catch {}
  }
  return out;
}
async function cacheSummary() {
  const files = await cacheFiles(), byTool = {}; let bytes = 0;
  for (const f of files) {
    const t = await cacheTool(CONF.cacheDir, f.name), g = byTool[t] || (byTool[t] = { files: 0, bytes: 0 });
    g.files++; g.bytes += f.bytes; bytes += f.bytes;
  }
  return { dir: CONF.cacheDir, files: files.length, bytes, byTool };
}
async function adminCacheClear(tool) {
  let deleted = 0, bytes = 0;
  for (const f of await cacheFiles()) {
    if (tool && await cacheTool(CONF.cacheDir, f.name) !== tool) continue;
    try { await fsp.unlink(path.join(CONF.cacheDir, f.name)); deleted++; bytes += f.bytes; } catch {}
  }
  return { deleted, bytes };
}
const alpacaToday = () => { alpDay(); return ALP.requests; };
function nextUtcMidnight() { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString(); }
function aiUpstream(name) {
  const h = aiUp[name], t = aiTarget(name);
  return { base: hostOf(t.base), model: t.model, latencyMs: h.lat == null ? null : Math.round(h.lat), failRate: Math.round(h.fail * 1000) / 1000, samples: h.n, hint: h.lastStatus === 500 ? AI_HINT_500 : null };
}
async function adminStatus() {
  avDay();
  const mem = process.memoryUsage(), remaining = avRemaining();
  return {
    version: CONF.version, startedAt: new Date(STARTED).toISOString(), uptimeSec: Math.round((Date.now() - STARTED) / 1000), node: process.version,
    memory: { rss: mem.rss, heapUsed: mem.heapUsed },
    features: { data: features.data, sec: features.sec, ai: features.ai, news: features.data && !newsPaid(), alpaca: features.alpaca },
    av: {
      budget: CONF.avBudget, used: budget.used, remaining, reserve: CONF.avReserve, perMinute: num('AV_PER_MINUTE', 5), queueLength: avWaiting,
      daySpent: remaining === 0, resetsAt: nextUtcMidnight(),
      paidSkips: newsPaid() ? [{ tool: 'NEWS_SENTIMENT', until: new Date(newsPaidAt + NEWS_PAID_MS).toISOString() }] : [],
    },
    alpaca: { configured: features.alpaca, lastOk: ALP.lastOk, lastError: ALP.lastError, requestsToday: alpacaToday(), perMinute: CONF.alpacaPerMinute, scanAsOf: ALP.scanAsOf, scanTtlMin: CONF.scanTtlMin },
    cache: await cacheSummary(),
    ai: features.ai ? {
      primary: aiUpstream('primary'), fallback: hasFallback ? aiUpstream('fallback') : null,
      circuit: { open: Date.now() < aiUp.primary.openUntil, until: Date.now() < aiUp.primary.openUntil ? new Date(aiUp.primary.openUntil).toISOString() : null },
      status: aiStatus(), consensus: CONF.aiConsensus, vision: !!CONF.aiVisionModel,
    } : null,
    tunnel: tunnel.status(),
    requests: { total: reqStats.total, byRoute: { ...reqStats.byRoute }, errors5xx: reqStats.errors5xx, rateLimited: reqStats.rateLimited },
    settings: adminSettings(),
    recentLog: logRing.slice(),
  };
}
async function adminAiTest() {
  const msgs = [{ role: 'user', content: 'Reply with the single word: ok' }];
  const one = async name => {
    const t0 = Date.now(), out = await aiCall(name, aiTarget(name).model, msgs), ms = Date.now() - t0;
    return out.content ? { ok: true, ms, sample: out.content.slice(0, 80) } : { ok: false, ms, error: out.why, ...(out.hint ? { hint: out.hint } : {}) };
  };
  // One after the other, main first: on a small GPU Ollama would otherwise load both models at once and the main one fails with HTTP 500.
  const primary = await one('primary');
  const fallback = hasFallback ? await one('fallback') : null;
  return { primary, fallback };
}

/* ---------------- keys and settings saved from the admin page ---------------- */
// Saved values live in settings.json (SETTINGS_FILE, inside the data volume next to the cache folder, mode 0600) and beat .env.
// Saving validates everything first, writes the file atomically, then applies the new values at once; nothing needs a restart.
const AI_KEYS = new Set(['AI_BASE_URL', 'AI_MODEL', 'AI_API_KEY', 'AI_FALLBACK_BASE_URL', 'AI_FALLBACK_MODEL', 'AI_FALLBACK_API_KEY', 'AI_VISION_MODEL', 'AI_CONSENSUS']);
const ALPACA_KEYS = new Set(['ALPACA_KEY_ID', 'ALPACA_SECRET_KEY']);
const SCAN_KEYS = new Set(['SCAN_MIN_PRICE', 'SCAN_MAX_PRICE']);
function applySettings(next, applied) {
  overrides = next; H = envHelpers(overrides);
  CONF = buildConf(H); features = buildFeatures(CONF);
  hasFallback = features.ai && !!(CONF.aiFallbackBase && CONF.aiFallbackModel);
  if (applied.includes('TUNNEL_TOKEN')) tunnel.apply().catch(() => {});   // a new, changed or cleared token starts, restarts or stops the tunnel now
  if (applied.some(k => AI_KEYS.has(k))) {   // a new model or key starts with a clean health record and a closed circuit
    for (const h of Object.values(aiUp)) { h.lat = null; h.fail = 0; h.n = 0; h.openUntil = 0; h.lastStatus = 0; }
    aiRecent.length = 0; aiLast = 'primary'; aiLastAt = 0;
  }
  const keys = applied.some(k => ALPACA_KEYS.has(k));
  if (keys || applied.some(k => SCAN_KEYS.has(k))) {   // drop the finished scan and any scan still running; saved prices on disk stay
    alpacaGen++; scanCache = null; scanJob = null; ALP.scanAsOf = null;
  }
  if (keys) { assetsMem = null; assetsJob = null; ALP.lastOk = null; ALP.lastError = null; }   // old keys: forget the asset list loaded with them and their last result
}
function adminSettingsRows() {
  const live = { AV_DAILY_BUDGET: CONF.avBudget, AV_RESERVE: CONF.avReserve, AI_CONSENSUS: CONF.aiConsensus, SCAN_MIN_PRICE: CONF.scanMin, SCAN_MAX_PRICE: CONF.scanMax };
  const rows = settingsList({ overrides, rawEnv, shown: k => live[k] });
  const fixed = { ADMIN_TOKEN: CONF.adminToken, BASIC_AUTH_USER: CONF.authUser, BASIC_AUTH_PASS: CONF.authPass, TRUST_PROXY: String(CONF.trustProxy), PORT: String(CONF.port),
    CACHE_DIR: CONF.cacheDir, SETTINGS_FILE, RATE_LIMIT_AI: String(CONF.rlAi), RATE_LIMIT_DATA: String(CONF.rlData), RATE_LIMIT_WINDOW_MS: String(CONF.rlWindowMs) };
  for (const r of READONLY) {
    const v = fixed[r.key] || '';
    rows.push({ key: r.key, label: r.label, group: 'Fixed in .env', secret: !!r.secret, value: r.secret ? mask(v) : v || 'not set', source: rawEnv(r.key) !== '' ? 'env' : v !== '' ? 'default' : 'unset', editable: false,
      note: 'Set in .env.' });
  }
  return rows;
}
async function adminAlpacaTest() {
  if (!features.alpaca) return { ok: false, error: 'Save both the Alpaca key ID and the secret key first.' };
  const paper = /paper/i.test(hostOf(CONF.alpacaTrading));
  let r;
  try { r = await fetchWithTimeout(CONF.alpacaTrading + '/v2/account', { redirect: 'error', headers: { 'APCA-API-KEY-ID': CONF.alpacaId, 'APCA-API-SECRET-KEY': CONF.alpacaSecret, Accept: 'application/json' } }, 15000); }
  catch (e) { return { ok: false, paper, error: e.name === 'AbortError' ? 'Alpaca took too long to answer.' : 'Alpaca could not be reached.' }; }
  if (r.status === 401 || r.status === 403) { await r.arrayBuffer().catch(() => {}); return { ok: false, paper, error: 'Alpaca rejected these keys. Check the key ID and secret, and that they come from a paper-trading account.' }; }
  if (r.status === 429) { await r.arrayBuffer().catch(() => {}); return { ok: false, paper, error: 'Alpaca is limiting requests right now. Try again in a minute.' }; }
  if (!r.ok) { await r.arrayBuffer().catch(() => {}); return { ok: false, paper, error: `Alpaca answered with an error (HTTP ${r.status}). Try again in a minute.` }; }
  let j = null; try { j = await r.json(); } catch {}
  return { ok: true, status: j && typeof j.status === 'string' && /^[A-Za-z_]{1,40}$/.test(j.status) ? j.status.toUpperCase() : 'UNKNOWN', paper };   // never the account number or the keys
}

const ADMIN_POST = {
  '/cache/clear': async b => {
    if (b.tool != null && (typeof b.tool !== 'string' || !CACHE_GROUPS.has(b.tool))) throw bad('Unknown tool. Allowed: ' + [...CACHE_GROUPS].join(', '));
    const out = await adminCacheClear(b.tool);
    if (!b.tool || b.tool === 'ALPACA_BARS') scanCache = null;     // the scan is built from the saved prices
    if (!b.tool || b.tool === 'ALPACA_ASSETS') assetsMem = null;
    return { tool: b.tool || 'all', ...out };
  },
  '/av/paid/reset': async b => {
    if (b.tool != null && b.tool !== 'NEWS_SENTIMENT') throw bad('Only NEWS_SENTIMENT can be marked paid. Allowed: NEWS_SENTIMENT');
    const had = newsPaid(); newsPaidAt = 0;
    try { await fsp.unlink(path.join(CONF.cacheDir, NEWS_FLAG + '.json')); } catch {}
    return { cleared: had ? ['NEWS_SENTIMENT'] : [] };
  },
  '/av/budget': async b => {
    if (b.action !== 'reset' && b.action !== 'spend') throw bad("action must be 'reset' or 'spend'.");
    avDay();
    if (b.action === 'reset') { budget.used = 0; return { used: 0, remaining: avRemaining(), note: "Only this server's counter was reset. Alpha Vantage's own daily limit still applies." }; }
    budget.used = CONF.avBudget; return { used: budget.used, remaining: 0, note: 'Marked as spent until midnight UTC. Saved data still works.' };
  },
  '/test/alpaca': async () => adminAlpacaTest(),
  // Every Alpha Vantage call spends one of the day's calls, so there is no free way to check a key: report only whether one is set.
  '/test/av': async () => features.data
    ? { ok: true, checked: false, message: 'A key is saved. It will be checked the first time market data is used; a test would spend one of the day\'s calls, so none is made.' }
    : { ok: false, checked: false, message: 'No Alpha Vantage key is set yet.' },
  '/ai/test': async () => { if (!features.ai) throw Object.assign(new Error('The AI tutor is not set up on this server.'), { status: 409 }); return adminAiTest(); },
  '/ai/circuit/reset': async () => {
    for (const h of Object.values(aiUp)) { h.fail = 0; h.n = 0; h.openUntil = 0; h.lastStatus = 0; }
    aiRecent.length = 0; return { circuit: { open: false, until: null } };
  },
  '/tunnel/restart': async () => {
    if (!env('TUNNEL_TOKEN')) throw Object.assign(new Error('There is no tunnel token yet. Paste one under Publishing and Save.'), { status: 409 });
    tunnel.restart().catch(() => {}); return { tunnel: tunnel.status() };
  },
  '/ratelimit/reset': async () => { const n = buckets.size, m = adminFails.size; buckets.clear(); adminFails.clear(); return { cleared: { visitors: n, adminLockouts: m } }; },
};
const matchOrigin = req => {
  const o = req.headers.origin; if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
};
// Caller has already checked adminOn. Bearer token only: never a query string or cookie.
async function handleAdminApi(req, res, ip, p) {
  const now = Date.now();
  let f = adminFails.get(ip);
  if (f && now > f.first + ADMIN_LOCK_MS) { adminFails.delete(ip); f = null; }
  const locked = () => send(res, 429, { error: { message: 'Too many wrong tokens. Locked out for a while.' } }, undefined, { 'Retry-After': String(Math.max(1, Math.ceil((f.first + ADMIN_LOCK_MS - Date.now()) / 1000))) });
  if (f && f.n >= ADMIN_MAX_FAILS) return locked();
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.authorization || '');
  if (!(m && crypto.timingSafeEqual(sha256(m[1]), adminDigest))) {
    if (!f) { f = { n: 0, first: now }; adminFails.set(ip, f); }
    f.n++;
    log(`admin: failed sign-in from ${ip} (${f.n}/${ADMIN_MAX_FAILS})`);   // never the token itself
    return f.n >= ADMIN_MAX_FAILS ? locked() : jsonErr(res, 401, 'Wrong or missing admin token.');
  }
  adminFails.delete(ip);
  const route = p.slice('/api/admin'.length);
  if (route === '/status') {
    if (req.method !== 'GET') return send(res, 405, { error: { message: 'Method not allowed' } }, undefined, { Allow: 'GET' });
    return send(res, 200, await adminStatus());
  }
  if (route === '/settings') {
    if (req.method === 'GET') return send(res, 200, adminSettingsRows());
    if (req.method !== 'PUT') return send(res, 405, { error: { message: 'Method not allowed' } }, undefined, { Allow: 'GET, PUT' });
    if (!matchOrigin(req)) return jsonErr(res, 403, 'Cross-site request refused.');
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return jsonErr(res, 415, 'Content-Type must be application/json.');
    const plan = planChange(await readJson(req, 32768), overrides, rawEnv);   // validates everything before anything is applied
    if (plan.errors) { const { _: general, ...fields } = plan.errors; return send(res, 400, { error: { message: general || 'Some settings need fixing. Nothing was saved.', fields } }); }
    if (plan.applied.length) {
      try { saveSettings(SETTINGS_FILE, plan.next); }
      catch (e) { log('admin: could not write the settings file:', e.code || 'error'); return jsonErr(res, 500, 'Could not save: the data folder is not writable. Nothing was changed.'); }
      applySettings(plan.next, plan.applied);
      log(`admin: settings changed ${plan.applied.join(',')} from ${ip}`);   // names only, never values
    }
    return send(res, 200, { ok: true, applied: plan.applied, settings: adminSettingsRows() });
  }
  if (route === '/tunnel/log') {
    if (req.method !== 'GET') return send(res, 405, { error: { message: 'Method not allowed' } }, undefined, { Allow: 'GET' });
    return send(res, 200, { lines: tunnel.lines() });   // already masked: the token and anything that looks like a long secret are hidden
  }
  const handler = ADMIN_POST[route];
  if (!handler) return jsonErr(res, 404, 'Not found');
  if (req.method !== 'POST') return send(res, 405, { error: { message: 'Method not allowed' } }, undefined, { Allow: 'POST' });
  if (!matchOrigin(req)) return jsonErr(res, 403, 'Cross-site request refused.');
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return jsonErr(res, 415, 'Content-Type must be application/json.');
  const body = await readJson(req, 4096);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Body must be a JSON object.');
  log(`admin: ${route.slice(1)} from ${ip}`);
  return send(res, 200, { ok: true, ...await handler(body) });
}

/* ---------------- router ---------------- */
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }   // "//" and similar are not valid: answer 400, never let it crash the server
  catch { return send(res, 400, 'Bad request', 'text/plain; charset=utf-8'); }
  const p = url.pathname, ip = clientIp(req);
  try {
    if (p === '/healthz') return send(res, 200, { ok: true, version: CONF.version });
    const label = routeLabel(p);
    if (label) res.on('finish', () => {
      reqStats.total++; reqStats.byRoute[label] = (reqStats.byRoute[label] || 0) + 1;
      if (res.statusCode >= 500) reqStats.errors5xx++; else if (res.statusCode === 429) reqStats.rateLimited++;
    });
    // Admin API calls carry the admin token in Authorization: Bearer, which a browser cannot send together with Basic
    // credentials, so a Bearer admin call skips the Basic check (the token and its lockout guard it). Everything else, including /admin, still needs Basic.
    const adminCall = adminOn && p.startsWith('/api/admin') && /^Bearer\s/i.test(req.headers.authorization || '');
    if (!adminCall && !authorized(req)) {
      res.writeHead(401, baseHeaders({ 'WWW-Authenticate': 'Basic realm="Payoff Lab", charset="UTF-8"', 'Content-Type': 'text/plain' }));
      return res.end('Sign in required');
    }
    if (p === '/api/admin' || p.startsWith('/api/admin/')) return adminOn ? await handleAdminApi(req, res, ip, p) : jsonErr(res, 404, 'Not found');
    if (isAdminPath(p)) {
      if (!adminOn) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD' });
      return await serveStatic(req, res, '/admin.html');
    }
    if (p === '/api/config' && req.method === 'GET') return send(res, 200, { version: CONF.version, data: features.data ? { enabled: true, budget: CONF.avBudget, remaining: avRemaining(), reserve: CONF.avReserve, news: !newsPaid() } : false, sec: features.sec, fundamentals: features.sec ? 'sec' : features.data ? 'av' : null, ai: aiConfig(), alpaca: features.alpaca, scan: features.alpaca ? { maxPrice: CONF.scanMax, minPrice: CONF.scanMin } : undefined });
    if (p === '/api/fundamentals' && req.method === 'GET') return await handleFundamentals(req, res, ip, url);
    if (p === '/api/scan' && req.method === 'GET') return await handleScan(req, res, ip, url);
    if (p === '/api/breakout' && req.method === 'GET') return await handleBreakout(req, res, ip, url);
    if (p === '/api/bars' && req.method === 'GET') return await handleBars(req, res, ip, url);
    if (p === '/api/data' && req.method === 'POST') return await handleData(req, res, ip);
    if (p === '/api/ai/chat/completions' && req.method === 'POST') return await handleAi(req, res, ip);
    if (p.startsWith('/api/')) return jsonErr(res, 404, 'Not found');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD' });
    return await serveStatic(req, res, p);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) log('error', req.method, p, err.message);
    if (!res.headersSent) jsonErr(res, status, status >= 500 ? 'Server error.' : err.message);
    else res.destroy();
  }
});
server.headersTimeout = 30000;
server.requestTimeout = CONF.aiTimeoutMs + 10000;
server.keepAliveTimeout = 5000;

// Only this computer can connect unless LISTEN_HOST says otherwise. '*' means every interface (the Docker image uses it,
// where the published port in docker-compose.yml is what limits access).
const LISTEN_HOST = rawEnv('LISTEN_HOST') || '127.0.0.1';
server.listen(CONF.port, LISTEN_HOST === '*' ? undefined : LISTEN_HOST, () => {
  log(`Payoff Lab ${CONF.version} listening on ${LISTEN_HOST}:${CONF.port}`);
  log(`market data: ${features.data ? 'on (Alpha Vantage' + (CONF.fredKey ? ' + FRED rate' : '') + `, budget ${CONF.avBudget}/day)` : 'off (set AV_API_KEY)'}`);
  log(`company fundamentals: ${features.sec ? 'SEC filings' : features.data ? 'Alpha Vantage (fallback)' : 'off'}`);
  log(`SEC insider data: ${features.sec ? 'on (EDGAR)' : 'off (set SEC_CONTACT_EMAIL)'}`);
  log(`Breakout watch (Alpaca free data): ${features.alpaca ? `on (scan $${CONF.scanMin}-$${CONF.scanMax}, cached ${CONF.scanTtlMin} min)` : 'off (set ALPACA_KEY_ID and ALPACA_SECRET_KEY)'}`);
  log(`AI tutor: ${features.ai ? 'on (' + CONF.aiModel + ' at ' + CONF.aiBase + (hasFallback ? ', fallback ' + CONF.aiFallbackModel : '') + (CONF.aiVisionModel ? ', vision ' + CONF.aiVisionModel : '') + (CONF.aiConsensus > 1 ? ', consensus x' + CONF.aiConsensus : '') + ')' : 'off (set AI_BASE_URL and AI_MODEL)'}`);
  if (CONF.authUser) log('basic auth: on');
  if (loaded.error) log('settings file ' + loaded.error + '; using .env only');
  if (loaded.dropped.length) log('settings file: ignored invalid entries: ' + loaded.dropped.join(','));
  if (Object.keys(overrides).length) log('settings saved in the app (override .env): ' + Object.keys(overrides).join(','));
  if (env('TUNNEL_TOKEN')) log('Cloudflare tunnel: token found, starting cloudflared');
  else log('Cloudflare tunnel: off (add a token on the admin page, or TUNNEL_TOKEN in .env)');
  tunnel.start();
  if (adminOn) log('admin page: on at /admin (token sign-in; consider a Cloudflare Access policy on /admin* and /api/admin*)');
  else if (CONF.adminToken) log(`admin page: OFF. ADMIN_TOKEN is set but only ${CONF.adminToken.length} characters; use at least 24 (openssl rand -hex 32)`);
  else log('admin page: off (set ADMIN_TOKEN to 24+ characters to enable, e.g. openssl rand -hex 32)');
});
const stop = sig => {   // stop the tunnel child cleanly (SIGTERM, then SIGKILL after 5 s) while the web server finishes its requests
  log(sig, 'received, shutting down');
  Promise.all([new Promise(r => server.close(r)), tunnel.shutdown()]).then(() => process.exit(0), () => process.exit(0));
  setTimeout(() => { tunnel.killNow(); process.exit(0); }, 8000).unref();
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
