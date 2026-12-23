// Pure helpers for the Alpaca market data client and the "Breakout watch" scanner (no network, no disk), so
// test/unit-alpaca.mjs can exercise them directly. server.mjs does the requests, pacing and caching.
//   normBars(list)                 -> slim daily rows [{t:'YYYY-MM-DD', o, h, l, c, v}] oldest first
//   parseMostActives / parseMovers / parseAssets  -> tolerant parsers (field names vary slightly, missing fields are skipped)
//   candidateReason(...)           -> why a stock is left out of the scan ('' = keep)
//   buildItem(...) / sortItems(...) -> one scan row from daily bars, and the scan ordering
import { breakoutSignals, boRecordText } from './breakout.mjs';

export const SCAN_EXCHANGES = ['NYSE', 'NASDAQ', 'AMEX', 'ARCA', 'BATS'];
// Whole-word, case-insensitive: "Acme Warrants", "Foo Acquisition Units", "Bar Preferred", "Baz Growth ETF", "Qux Trust" are all left out.
export const EXCLUDED_NAME = /\b(warrants?|units?|rights?|preferred|etf|fund|trust)\b/i;
export const FEED_NOTE = 'Volume is from the IEX exchange only (free plan); it is a slice of total volume, used here only relative to its own average.';
export const SYMBOL_RE = /^[A-Z0-9.\-]{1,10}$/;

const fin = v => { const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v); return Number.isFinite(n) ? n : null; };
const first = (o, ...keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return undefined; };
const cleanSym = s => { const v = String(s == null ? '' : s).trim().toUpperCase(); return SYMBOL_RE.test(v) ? v : ''; };
const round = (v, d) => { const k = 10 ** d; return Math.round(v * k) / k; };

// Alpaca bar -> slim row. Keeps only valid bars (positive close, finite high and low), sorted by date, one per date.
export function normBars(list) {
  const byDay = new Map();
  for (const b of Array.isArray(list) ? list : []) {
    if (!b) continue;
    const t = String(first(b, 't', 'timestamp', 'Timestamp') || '').slice(0, 10);
    const c = fin(first(b, 'c', 'close', 'ClosePrice')), h = fin(first(b, 'h', 'high', 'HighPrice')), l = fin(first(b, 'l', 'low', 'LowPrice'));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || c == null || c <= 0 || h == null || l == null) continue;
    const o = fin(first(b, 'o', 'open', 'OpenPrice')), v = fin(first(b, 'v', 'volume', 'Volume'));
    byDay.set(t, { t, o: o == null || o <= 0 ? c : o, h, l, c, v: v == null || v < 0 ? 0 : v });
  }
  return [...byDay.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}
// One page of GET /v2/stocks/bars -> { bars: { SYM: [raw bars] }, next: token | '' }. A missing or odd "bars" object gives an empty page.
export function parseBarsPage(j) {
  const out = {};
  const src = j && typeof j === 'object' && j.bars && typeof j.bars === 'object' && !Array.isArray(j.bars) ? j.bars : {};
  for (const k of Object.keys(src)) { const s = cleanSym(k); if (s && Array.isArray(src[k])) out[s] = src[k]; }
  const next = j && typeof j.next_page_token === 'string' ? j.next_page_token : '';
  return { bars: out, next };
}
export function parseMostActives(j) {
  const list = j && Array.isArray(j.most_actives) ? j.most_actives : [];
  const seen = new Set(), out = [];
  for (const r of list) {
    const sym = cleanSym(first(r, 'symbol', 'S', 'ticker')); if (!sym || seen.has(sym)) continue;
    seen.add(sym); out.push({ sym, volume: fin(first(r, 'volume', 'v')), trades: fin(first(r, 'trade_count', 'trades')) });
  }
  return out;
}
export function parseMovers(j) {
  const one = list => {
    const seen = new Set(), out = [];
    for (const r of Array.isArray(list) ? list : []) {
      const sym = cleanSym(first(r, 'symbol', 'S', 'ticker')); if (!sym || seen.has(sym)) continue;
      seen.add(sym);
      out.push({ sym, pct: fin(first(r, 'percent_change', 'percentChange')), change: fin(r && r.change), price: fin(first(r, 'price', 'p')) });
    }
    return out;
  };
  return { gainers: one(j && j.gainers), losers: one(j && j.losers) };
}
// GET /v2/assets -> { SYM: { name, exchange } } for assets that can be traded (tradable missing counts as tradable).
export function parseAssets(arr) {
  const map = {};
  for (const a of Array.isArray(arr) ? arr : []) {
    const sym = cleanSym(a && a.symbol); if (!sym) continue;
    if (a.tradable === false || (a.status && String(a.status).toLowerCase() !== 'active')) continue;
    map[sym] = { name: String(a.name == null ? '' : a.name).slice(0, 120), exchange: String(a.exchange == null ? '' : a.exchange).toUpperCase().slice(0, 12) };
  }
  return map;
}

// Reason a symbol is left out of the scan, or '' to keep it. `price` may be null when unknown yet (then only the listing and name rules apply).
export function candidateReason(asset, price, minPrice, maxPrice) {
  if (!asset) return 'unknown';
  if (!SCAN_EXCHANGES.includes(String(asset.exchange || '').toUpperCase())) return 'exchange';
  if (EXCLUDED_NAME.test(asset.name || '')) return 'name';
  if (price != null && (!(price >= minPrice) || !(price <= maxPrice))) return 'price';
  return '';
}
export const filterText = (minPrice, maxPrice) =>
  `Small stocks only: last price from $${minPrice} to $${maxPrice}; listed on NYSE, NASDAQ, AMEX, ARCA or BATS (no OTC); names containing Warrant, Unit, Right, Preferred, ETF, Fund or Trust are left out. ` +
  'Candidates are today\'s most active stocks by volume plus today\'s top gainers.';

// One scan row from daily rows. Returns null when there is too little price history for every sign.
// mover = the stock's entry in the gainers list when it has one (gives the live price and percent change).
export function buildItem(sym, asset, rows, mover) {
  const r = breakoutSignals(rows, 'day');
  if (!r.enough) return null;
  const price = mover && mover.price != null && mover.price > 0 ? mover.price : r.price;
  const chgPct = mover && mover.pct != null ? mover.pct : r.chg * 100;
  return {
    sym, name: (asset && asset.name) || '', exchange: (asset && asset.exchange) || '',
    price: round(price, 4), chg: round(chgPct / 100, 4), heat: r.heat, score: r.score, // chg is a fraction (0.064 = +6.4%), same as /api/breakout
    signs: r.signs.map(s => ({ id: s.id, label: s.label, on: !!s.on, detail: s.detail })),
    record: r.record, recordText: boRecordText(r),
  };
}
// Highest score first, then the better own track record (no record last), then the bigger move today.
export function sortItems(items) {
  const rate = x => (x.record && x.record.rate != null ? x.record.rate : -1);
  return items.slice().sort((a, b) => b.score - a.score || rate(b) - rate(a) || b.chg - a.chg || (a.sym < b.sym ? -1 : 1));
}
