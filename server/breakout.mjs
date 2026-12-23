/* Breakout watch: shared signal core (browser and server).
   Plain functions, no dependencies. bars: [{t:'YYYY-MM-DD', o, h, l, c, v}] oldest → newest.
   Four signs that often show up before big moves, plus each stock's own measured track record:
   how often the same signs were followed by a +20% move soon after, compared with any random day.
   It never claims a probability for the future. */
const BO_PARAMS = {
  day: { volAvg: 50, volMod: 2, volStrong: 3, bbLen: 20, sqLook: 120, sqRecent: 10, sqPct: 0.2, highLen: 252, nearHigh: 0.02, momLen: 5, momPct: 0.10, fwd: 20, hitPct: 0.20, minBars: 140, unit: 'day', horizon: 'a month (20 trading days)' },
  week: { volAvg: 10, volMod: 1.8, volStrong: 2.5, bbLen: 10, sqLook: 52, sqRecent: 3, sqPct: 0.2, highLen: 52, nearHigh: 0.02, momLen: 4, momPct: 0.20, fwd: 4, hitPct: 0.20, minBars: 63, unit: 'week', horizon: 'a month (4 weeks)' },
};
function boMean(a, i0, i1) { let s = 0, n = 0; for (let i = Math.max(0, i0); i <= i1; i++) { s += a[i]; n++; } return n ? s / n : NaN; }
function boStd(a, i0, i1) { const m = boMean(a, i0, i1); let s = 0, n = 0; for (let i = Math.max(0, i0); i <= i1; i++) { s += (a[i] - m) ** 2; n++; } return n > 1 ? Math.sqrt(s / (n - 1)) : NaN; }
function boMax(a, i0, i1) { let m = -Infinity; for (let i = Math.max(0, i0); i <= i1; i++) if (a[i] > m) m = a[i]; return m; }
function boMin(a, i0, i1) { let m = Infinity; for (let i = Math.max(0, i0); i <= i1; i++) if (a[i] < m) m = a[i]; return m; }
function boMedian(xs) { const v = xs.slice().sort((a, b) => a - b), n = v.length; return n ? (n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2) : null; }
// Signs at bar i (uses only bars up to i). Returns null when there isn't enough history before i.
function boSignsAt(B, P, i, bw) {
  if (i < Math.max(P.volAvg, P.bbLen + P.sqLook, P.momLen) ) return null;
  const c = B.c, v = B.v, out = [];
  const avgV = boMean(v, i - P.volAvg, i - 1), vr = avgV > 0 ? v[i] / avgV : 0;
  out.push({ id: 'volume', on: vr >= P.volMod, strong: vr >= P.volStrong, value: vr,
    label: 'Volume surge', detail: `${vr.toFixed(1)}× its usual ${P.unit === 'day' ? 'daily' : 'weekly'} volume (sign: ${P.volMod}× or more)` });
  // squeeze: the price range (Bollinger band width) was unusually narrow recently, and now the price breaks out above it
  const look = bw.slice(i - P.sqLook, i).filter(x => isFinite(x)).sort((a, b) => a - b), thr = look.length ? look[Math.floor(look.length * P.sqPct)] : Infinity;
  const recentMin = boMin(bw, i - P.sqRecent, i - 1), brk = c[i] > boMax(B.h, i - P.bbLen, i - 1);
  out.push({ id: 'squeeze', on: recentMin <= thr && brk, value: brk ? 1 : 0,
    label: 'Quiet, then breakout', detail: recentMin <= thr ? (brk ? `Price swings were unusually narrow, and the price just closed above its ${P.bbLen}-${P.unit} high` : `Price swings are unusually narrow, but no breakout above the ${P.bbLen}-${P.unit} high yet`) : 'Price swings have not been unusually narrow' });
  const hiN = Math.min(P.highLen, i), hi = boMax(B.h, i - hiN, i - 1), nh = c[i] >= hi * (1 - P.nearHigh);
  out.push({ id: 'high', on: nh, value: hi > 0 ? c[i] / hi - 1 : 0,
    label: hiN >= P.highLen ? 'At a 52-week high' : `At a ${hiN}-${P.unit} high`, detail: `Close ${c[i] >= hi ? 'above' : `${((1 - c[i] / hi) * 100).toFixed(1)}% below`} the highest price of the previous ${hiN} ${P.unit}s` });
  const mom = c[i] / c[i - P.momLen] - 1;
  out.push({ id: 'momentum', on: mom >= P.momPct, value: mom,
    label: 'Strong run-up', detail: `${mom >= 0 ? '+' : ''}${(mom * 100).toFixed(1)}% over ${P.momLen} ${P.unit}s (sign: +${Math.round(P.momPct * 100)}% or more)` });
  return out;
}
function boHeat(score) { return score >= 3 ? 'hot' : score === 2 ? 'warm' : 'cold'; }
function breakoutSignals(rows, period) {
  const P = BO_PARAMS[period === 'week' ? 'week' : 'day'];
  const bars = (rows || []).filter(r => r && isFinite(r.c) && r.c > 0 && isFinite(r.h) && isFinite(r.l)).map(r => ({ t: r.t, o: +r.o || +r.c, h: +r.h, l: +r.l, c: +r.c, v: +r.v || 0 }));
  const n = bars.length;
  const base = { period: P.unit, horizon: P.horizon, hitPct: P.hitPct, enough: false, bars: n };
  if (n < P.minBars) return Object.assign(base, { note: `Needs at least ${P.minBars} ${P.unit}s of prices; only ${n} available.` });
  const B = { c: bars.map(b => b.c), h: bars.map(b => b.h), l: bars.map(b => b.l), v: bars.map(b => b.v) };
  const bw = B.c.map((_, i) => { if (i < P.bbLen - 1) return NaN; const m = boMean(B.c, i - P.bbLen + 1, i), s = boStd(B.c, i - P.bbLen + 1, i); return m > 0 ? 4 * s / m : NaN; });
  const last = n - 1, signs = boSignsAt(B, P, last, bw);
  if (!signs) return Object.assign(base, { note: 'Not enough history for every sign.' });
  const score = signs.filter(s => s.on).length, heat = boHeat(score), need = Math.min(3, Math.max(2, score)); // track record of days with this many signs or more (2 or 3)
  // Track record on this stock's own past: signal days (same heat or hotter, at least "warm"), one per window so they don't overlap.
  const fwdUp = i => boMax(B.h, i + 1, i + P.fwd) / B.c[i] - 1, fwdEnd = i => B.c[i + P.fwd] / B.c[i] - 1, fwdLow = i => boMin(B.l, i + 1, i + P.fwd) / B.c[i] - 1;
  let n0 = 0, hits0 = 0, nS = 0, hitsS = 0, nextFree = 0; const ends = [], lows = [], dates = [];
  for (let i = 0; i + P.fwd <= last; i++) {
    const s = boSignsAt(B, P, i, bw); if (!s) continue;
    n0++; if (fwdUp(i) >= P.hitPct) hits0++;
    if (i < nextFree) continue;
    if (s.filter(x => x.on).length >= need) { nS++; const up = fwdUp(i); if (up >= P.hitPct) hitsS++; ends.push(fwdEnd(i)); lows.push(fwdLow(i)); dates.push(bars[i].t); nextFree = i + P.fwd; }
  }
  const record = { need, n: nS, hits: hitsS, rate: nS ? hitsS / nS : null, baseN: n0, baseHits: hits0, baseRate: n0 ? hits0 / n0 : null,
    medEnd: boMedian(ends), worstLow: lows.length ? Math.min(...lows) : null, lastDates: dates.slice(-5), enoughSignals: nS >= 5,
    from: bars[0].t, to: bars[last].t };
  return Object.assign(base, { enough: true, asOf: bars[last].t, price: B.c[last], chg: n > 1 ? B.c[last] / B.c[last - 1] - 1 : 0, signs, score, heat, record });
}
// One plain-English sentence for the track record.
function boRecordText(r) {
  const R = r && r.record; if (!R) return '';
  const pct = x => Math.round(x * 100) + '%', what = `jumped ${Math.round(r.hitPct * 100)}% or more within ${r.horizon}`, when = `${R.need} or more of these signs lined up`;
  if (!R.n) return `In this stock's own history (${R.from} to ${R.to}), ${when} on no ${r.period}s, so there is no track record to judge. On a random ${r.period}, it ${what} ${pct(R.baseRate || 0)} of the time.`;
  return `In this stock's own history, ${when} ${R.n} time${R.n === 1 ? '' : 's'}; ${R.hits} of those ${what} (${pct(R.rate)}). On a random ${r.period} it did that ${pct(R.baseRate || 0)} of the time.${R.enoughSignals ? '' : ' That is too few cases to trust.'}`;
}
export { breakoutSignals, boRecordText, BO_PARAMS };
