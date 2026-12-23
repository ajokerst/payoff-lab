// Builds the slim "FUND" object (annual + quarterly company fundamentals) from SEC EDGAR data.
// Pure functions only (no network, no disk), so test/unit-fundamentals.mjs can exercise them directly.
//   buildFund(companyfacts.facts, { fyEnd })  -> { annual: [PERIOD...], quarterly: [PERIOD...] }
//   parseSubmissions(submissionsJson, cik)    -> { name, industry, fyEnd, tenK }
// Flow items (revenue, income, cash flow, EPS) cover the period's duration; stock items (balance sheet, shares) are at period end.
// 10-Q cash-flow numbers are year-to-date, so quarters are rebuilt by differencing; the fiscal Q4 is the 10-K year minus Q1..Q3.

const DAY = 864e5;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const dayNum = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY;
export const daysBetween = (a, b) => Math.round(dayNum(b) - dayNum(a));
export const addDays = (s, n) => new Date((dayNum(s) + n) * DAY).toISOString().slice(0, 10);
// Calendar days from a fact's start to its end (a 3-month quarter is about 90, a year about 365). null for instant facts.
export const durationDays = f => (f && ISO.test(f.start || '') && ISO.test(f.end || '') ? daysBetween(f.start, f.end) : null);
// Length of a duration in whole months when it is a recognisable reporting span (3, 6, 9 or 12), else 0.
export function spanMonths(days) {
  if (!Number.isFinite(days)) return 0;
  if (days >= 80 && days <= 100) return 3;
  if (days >= 165 && days <= 200) return 6;
  if (days >= 255 && days <= 290) return 9;
  if (days >= 350 && days <= 380) return 12;
  return 0;
}
const has = v => v != null && Number.isFinite(v);

// Which fiscal year (identified by its year-end date) a period ending on `end` belongs to: the first year-end on or after
// `end` (20 days of slack for 52/53-week calendars). Year-ends come from real 10-K period ends plus, when the fiscal year-end
// month and day are known, synthetic ones for neighbouring years (covers the year still in progress). Real ones win when within 25 days.
export function fiscalYearEndFor(end, annualEnds, fyEnd) {
  const cands = new Set(annualEnds || []);
  if (/^\d\d-\d\d$/.test(fyEnd || '')) { const y = +end.slice(0, 4); for (let k = y - 1; k <= y + 1; k++) cands.add(`${k}-${fyEnd}`); }
  const lim = dayNum(end) - 20;
  let best = null;
  for (const c of [...cands].sort()) if (dayNum(c) >= lim) { best = c; break; }
  if (!best) return null;
  let snap = null;
  for (const a of annualEnds || []) { const d = Math.abs(daysBetween(a, best)); if (d <= 25 && (!snap || d < snap.d)) snap = { a, d }; }
  return snap ? snap.a : best;
}
// Quarter slot 1..4 of a period end inside its fiscal year (4 = the year-end itself), or null if it does not line up.
export function slotFor(end, fiscalEnd) {
  if (!fiscalEnd) return null;
  return { 9: 1, 6: 2, 3: 3, 0: 4 }[Math.round(daysBetween(end, fiscalEnd) / 30.44)] || null;
}
// Three-month values for the four quarters of one fiscal year.
//   direct[k] = value reported for quarter k alone; ytd[k] = value for the first k quarters together (k = 1..3); fy = whole year.
//   Quarter k = direct, else ytd[k] - ytd[k-1] (YTD differencing), and Q4 = direct, else fy - (Q1+Q2+Q3). Missing pieces stay out.
export function deriveQuarters({ direct = {}, ytd = {}, fy = null }) {
  const q = {};
  for (let k = 1; k <= 3; k++) {
    if (has(direct[k])) { q[k] = direct[k]; continue; }
    if (!has(ytd[k])) continue;
    if (k === 1) { q[1] = ytd[1]; continue; }
    const prev = has(ytd[k - 1]) ? ytd[k - 1] : [...Array(k - 1).keys()].every(i => has(q[i + 1])) ? [...Array(k - 1).keys()].reduce((s, i) => s + q[i + 1], 0) : null;
    if (prev != null) q[k] = ytd[k] - prev;
  }
  if (has(direct[4])) q[4] = direct[4];
  else if (has(fy)) {
    if (has(q[1]) && has(q[2]) && has(q[3])) q[4] = fy - (q[1] + q[2] + q[3]);
    else if (has(ytd[3])) q[4] = fy - ytd[3];
  }
  return q;
}

// ---- fact plumbing ----
const entries = (facts, ns, tag, unit) => {
  const u = facts && facts[ns] && facts[ns][tag] && facts[ns][tag].units && facts[ns][tag].units[unit];
  return Array.isArray(u) ? u.filter(f => f && Number.isFinite(f.val) && ISO.test(f.end || '') && (!f.start || ISO.test(f.start))) : [];
};
// One fact per key, the most recently filed (restatements replace earlier numbers).
function latestBy(list, keyFn) {
  const m = new Map();
  for (const f of list) { const k = keyFn(f), o = m.get(k); if (!o || String(f.filed || '') >= String(o.filed || '')) m.set(k, f); }
  return [...m.values()];
}
const isAnnualFact = f => /^10-K/.test(f.form || '') && spanMonths(durationDays(f)) === 12;

const FLOW = {
  rev: { tags: ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueNet'] },
  ni: { tags: ['NetIncomeLoss', 'ProfitLoss'] },
  opInc: { tags: ['OperatingIncomeLoss'] },
  ocf: { tags: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'] },
  capex: { tags: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'], abs: true },
  intExp: { tags: ['InterestExpense', 'InterestExpenseNonoperating', 'InterestExpenseDebt'], abs: true },
  eps: { tags: ['EarningsPerShareDiluted', 'EarningsPerShareBasic'], unit: 'USD/shares', round: 4 },
};
const STOCK = {
  assets: ['Assets'],
  curAssets: ['AssetsCurrent'],
  curLiab: ['LiabilitiesCurrent'],
  equity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
};
const CASH_TAGS = ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'];
const CASH_EXTRA = ['ShortTermInvestments', 'MarketableSecuritiesCurrent'];

// Annual values by period end, and quarterly values by fiscal-year slot, for the entries of ONE tag.
function flowSeries(list, ctx) {
  const annual = new Map(), slots = new Map();
  for (const f of latestBy(list.filter(isAnnualFact), f => f.end)) annual.set(f.end, f.val);
  const groups = new Map();   // fiscal year-end -> { direct, ytd, ends }
  const facts = latestBy(list.filter(f => f.start && /^10-/.test(f.form || '') && spanMonths(durationDays(f)) > 0 && spanMonths(durationDays(f)) < 12), f => f.start + '|' + f.end);
  for (const f of facts) {
    const m = spanMonths(durationDays(f)), F = fiscalYearEndFor(f.end, ctx.annualEnds, ctx.fyEnd), k = slotFor(f.end, F);
    if (!k) continue;
    const g = groups.get(F) || { direct: {}, ytd: {}, ends: {} };
    groups.set(F, g);
    if (m === 3) { g.direct[k] = f.val; g.ends[k] = f.end; }
    else if (m === 3 * k) { g.ytd[k] = f.val; if (!g.ends[k]) g.ends[k] = f.end; }
  }
  for (const [F, g] of groups) {
    const q = deriveQuarters({ direct: g.direct, ytd: g.ytd, fy: annual.get(F) ?? null });
    for (let k = 1; k <= 4; k++) if (has(q[k])) slots.set(F + '|' + k, { end: k === 4 ? F : g.ends[k], val: q[k] });
  }
  // A year that has a 10-K number but no 10-Q facts at all still gets its Q4 only if the three quarters exist, so nothing to add here.
  return { annual, slots };
}
const near = (map, end, tol = 4) => {
  if (map.has(end)) return map.get(end);
  let best = null;
  for (const [e, v] of map) { const d = Math.abs(daysBetween(e, end)); if (d <= tol && (!best || d < best.d)) best = { d, v }; }
  return best ? best.v : null;
};

export function buildFund(facts, opts = {}) {
  facts = facts || {};
  const raw = {}, annualEnds = new Set();
  for (const [item, def] of Object.entries(FLOW)) {
    raw[item] = def.tags.map(t => entries(facts, 'us-gaap', t, def.unit || 'USD').map(f => (def.abs ? { ...f, val: Math.abs(f.val) } : f)));
    for (const list of raw[item]) for (const f of list) if (isAnnualFact(f)) annualEnds.add(f.end);
  }
  const ends = [...annualEnds].sort();
  const fyEnd = /^\d\d-\d\d$/.test(opts.fyEnd || '') ? opts.fyEnd : ends.length ? ends[ends.length - 1].slice(5) : '';
  const ctx = { annualEnds: ends, fyEnd };

  // Per item: merge tags period by period, so a company that switched tags (say Revenues to RevenueFromContract...) still has a full history.
  const series = {};
  for (const item of Object.keys(FLOW)) {
    const merged = { annual: new Map(), slots: new Map() }, rnd = FLOW[item].round ? v => Math.round(v * 10 ** FLOW[item].round) / 10 ** FLOW[item].round : v => v;
    for (const list of raw[item]) {
      const s = flowSeries(list, ctx);
      for (const [e, v] of s.annual) if (!merged.annual.has(e)) merged.annual.set(e, rnd(v));
      for (const [k, o] of s.slots) if (!merged.slots.has(k)) merged.slots.set(k, { end: o.end, val: rnd(o.val) });
    }
    series[item] = merged;
  }

  // Stock items
  const cache = {};
  const imap = (ns, tag, unit = 'USD') => cache[ns + tag + unit] || (cache[ns + tag + unit] = new Map(latestBy(entries(facts, ns, tag, unit).filter(f => !f.start), f => f.end).map(f => [f.end, f.val])));
  const firstAt = (tags, P) => { for (const t of tags) { const v = near(imap('us-gaap', t), P); if (v != null) return v; } return null; };
  const cashAt = P => { const b = firstAt(CASH_TAGS, P); return b == null ? null : b + (firstAt(CASH_EXTRA, P) ?? 0); };
  const debtAt = P => {
    const g = t => near(imap('us-gaap', t), P), nc = g('LongTermDebtNoncurrent'), cu = g('LongTermDebtCurrent');
    const parts = [];
    if (nc != null || cu != null) parts.push((nc ?? 0) + (cu ?? 0)); else { const lt = g('LongTermDebt'); if (lt != null) parts.push(lt); }
    for (const t of ['ShortTermBorrowings', 'CommercialPaper']) { const v = g(t); if (v != null) parts.push(v); }
    return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
  };
  const dei = latestBy(entries(facts, 'dei', 'EntityCommonStockSharesOutstanding', 'shares').filter(f => !f.start), f => f.end).sort((a, b) => (a.end < b.end ? -1 : 1));
  const wavg = latestBy(entries(facts, 'us-gaap', 'WeightedAverageNumberOfDilutedSharesOutstanding', 'shares').filter(f => f.start), f => f.start + '|' + f.end);
  const sharesAt = (P, span) => {
    const c = dei.find(f => { const d = daysBetween(P, f.end); return d >= -3 && d <= 100; });   // cover-page count closest after period end
    if (c) return c.val;
    const g = near(imap('us-gaap', 'CommonStockSharesOutstanding', 'shares'), P);
    if (g != null) return g;
    const w = wavg.filter(f => spanMonths(durationDays(f)) === span && Math.abs(daysBetween(f.end, P)) <= 4).sort((a, b) => (a.filed < b.filed ? 1 : -1))[0];
    return w ? w.val : null;
  };
  const stock = (P, span) => ({
    assets: firstAt(STOCK.assets, P), curAssets: firstAt(STOCK.curAssets, P), curLiab: firstAt(STOCK.curLiab, P),
    cash: cashAt(P), debt: debtAt(P), equity: firstAt(STOCK.equity, P), shares: sharesAt(P, span),
  });
  const order = p => ({ end: p.end, rev: p.rev, ni: p.ni, opInc: p.opInc, ocf: p.ocf, capex: p.capex, intExp: p.intExp, eps: p.eps,
    assets: p.assets, curAssets: p.curAssets, curLiab: p.curLiab, cash: p.cash, debt: p.debt, equity: p.equity, shares: p.shares });

  const annualSet = new Set();
  for (const item of Object.keys(FLOW)) for (const e of series[item].annual.keys()) annualSet.add(e);
  const annual = [...annualSet].sort().reverse().slice(0, 6).map(end => {
    const p = { end };
    for (const item of Object.keys(FLOW)) p[item] = series[item].annual.get(end) ?? null;
    return order({ ...p, ...stock(end, 12) });
  });

  const slotEnds = new Map();   // slot key -> period end
  for (const item of Object.keys(FLOW)) for (const [k, o] of series[item].slots) if (!slotEnds.has(k)) slotEnds.set(k, o.end);
  const quarterly = [...slotEnds].sort((a, b) => (a[1] < b[1] ? 1 : -1)).slice(0, 8).map(([k, end]) => {
    const p = { end };
    for (const item of Object.keys(FLOW)) p[item] = series[item].slots.has(k) ? series[item].slots.get(k).val : null;
    return order({ ...p, ...stock(end, 3) });
  });
  return { fyEnd, annual, quarterly };
}

// Company name, industry, fiscal year end ("MM-DD") and the latest 10-K (filing date + document URL) from a submissions JSON.
export function parseSubmissions(sub, cik) {
  sub = sub || {};
  const rc = (sub.filings && sub.filings.recent) || {}, fye = String(sub.fiscalYearEnd || '');
  let tenK = null;
  const forms = rc.form || [];
  for (let i = 0; i < forms.length; i++) {
    if (forms[i] !== '10-K') continue;
    const acc = String(rc.accessionNumber[i] || ''), doc = String(rc.primaryDocument[i] || ''), date = String(rc.filingDate[i] || '');
    if (!/^[\d-]+$/.test(acc) || !/^[\w.\-]+$/.test(doc) || !ISO.test(date)) continue;
    tenK = { date, url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${acc.replace(/-/g, '')}/${doc}` };
    break;
  }
  return { name: String(sub.name || ''), industry: String(sub.sicDescription || ''), fyEnd: /^\d{4}$/.test(fye) ? fye.slice(0, 2) + '-' + fye.slice(2) : '', tenK };
}
