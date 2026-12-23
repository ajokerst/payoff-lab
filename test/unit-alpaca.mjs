// Unit tests for server/alpaca.mjs (pure helpers) and server/breakout.mjs (shared signal core). Run: node test/unit-alpaca.mjs
// The browser app embeds the same signal core text as server/breakout.mjs, so the two must stay identical. The first check compares
// breakout.mjs with the shared source byte for byte (everything except the final export line). Point BREAKOUT_CORE at that source file
// if it lives somewhere else; the check is reported as skipped when the file is not there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { breakoutSignals, boRecordText, BO_PARAMS } from '../server/breakout.mjs';
import { normBars, parseBarsPage, parseMostActives, parseMovers, parseAssets, candidateReason, filterText, buildItem, sortItems, EXCLUDED_NAME, SCAN_EXCHANGES } from '../server/alpaca.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE = process.env.BREAKOUT_CORE || '';
const EXPORT_LINE = 'export { breakoutSignals, boRecordText, BO_PARAMS };\n';
let n = 0, skipped = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL unit:', name, '->', e.message); process.exitCode = 1; } };

const mine = fs.readFileSync(path.join(HERE, '../server/breakout.mjs'), 'utf8');
t('breakout.mjs ends with the export line, once', () => { assert.ok(mine.endsWith(EXPORT_LINE)); assert.equal(mine.split('export {').length, 2); });
if (fs.existsSync(CORE)) t('breakout.mjs equals the shared core byte for byte (except the export line)', () => {
  const core = fs.readFileSync(CORE, 'utf8');
  assert.equal(mine.slice(0, mine.length - EXPORT_LINE.length), core.endsWith('\n') ? core : core + '\n');
});
else { skipped++; console.log('skipped: shared core file not found at', CORE); }

// ---- parsers ----
t('normBars: dates, order, duplicates, junk', () => {
  const rows = normBars([
    { t: '2026-01-03T05:00:00Z', o: 2, h: 3, l: 1, c: 2.5, v: 100 }, { t: '2026-01-02T05:00:00Z', o: 1, h: 2, l: 1, c: 1.5, v: 50 },
    { t: '2026-01-02T05:00:00Z', o: 1, h: 2, l: 1, c: 1.6, v: 60 },              // same day again: the later entry wins
    { t: 'nope', c: 1, h: 1, l: 1 }, { t: '2026-01-04T05:00:00Z', c: 0, h: 1, l: 1 }, { t: '2026-01-05T05:00:00Z', c: 4, h: 5 }, null, 7,
    { t: '2026-01-06T05:00:00Z', c: '3', h: '3.5', l: '2.5' },                    // strings are fine; open and volume missing
  ]);
  assert.deepEqual(rows, [{ t: '2026-01-02', o: 1, h: 2, l: 1, c: 1.6, v: 60 }, { t: '2026-01-03', o: 2, h: 3, l: 1, c: 2.5, v: 100 }, { t: '2026-01-06', o: 3, h: 3.5, l: 2.5, c: 3, v: 0 }]);
  assert.deepEqual(normBars(null), []); assert.deepEqual(normBars({}), []);
});
t('normBars: slim rows only', () => { assert.deepEqual(Object.keys(normBars([{ t: '2026-01-02T05:00:00Z', o: 1, h: 2, l: 1, c: 1.5, v: 5, n: 9, vw: 1.4 }])[0]), ['t', 'o', 'h', 'l', 'c', 'v']); });
t('parseBarsPage', () => {
  const p = parseBarsPage({ bars: { abc: [{ t: 'x' }], 'BAD SYM': [{}], XYZ: 'no' }, next_page_token: 'tok' });
  assert.deepEqual(Object.keys(p.bars), ['ABC']); assert.equal(p.next, 'tok');
  assert.deepEqual(parseBarsPage({ bars: null, next_page_token: null }), { bars: {}, next: '' }); assert.deepEqual(parseBarsPage(null), { bars: {}, next: '' });
});
t('parseMostActives: tolerant', () => {
  const a = parseMostActives({ most_actives: [{ symbol: 'aa', volume: 5, trade_count: 3 }, { S: 'BB', volume: '7' }, { symbol: 'AA' }, { symbol: 'bad sym' }, {}, null] });
  assert.deepEqual(a, [{ sym: 'AA', volume: 5, trades: 3 }, { sym: 'BB', volume: 7, trades: null }]);
  assert.deepEqual(parseMostActives({}), []); assert.deepEqual(parseMostActives(null), []);
});
t('parseMovers: tolerant', () => {
  const m = parseMovers({ gainers: [{ symbol: 'AA', percent_change: 12.5, change: 1, price: 9 }, { symbol: 'BB', price: '' }, { symbol: 'AA' }], losers: [{ symbol: 'CC', percent_change: -4 }] });
  assert.deepEqual(m.gainers, [{ sym: 'AA', pct: 12.5, change: 1, price: 9 }, { sym: 'BB', pct: null, change: null, price: null }]);
  assert.deepEqual(m.losers, [{ sym: 'CC', pct: -4, change: null, price: null }]); assert.deepEqual(parseMovers(null), { gainers: [], losers: [] });
});
t('parseAssets: keeps tradable, uppercases exchange', () => {
  const a = parseAssets([{ symbol: 'AA', name: 'A Corp', exchange: 'nasdaq', tradable: true }, { symbol: 'BB', name: 'B', exchange: 'NYSE', tradable: false }, { symbol: 'CC', exchange: 'OTC' }, { symbol: 'DD', name: 'D', exchange: 'NYSE', status: 'inactive' }, { name: 'no symbol' }]);
  assert.deepEqual(a, { AA: { name: 'A Corp', exchange: 'NASDAQ' }, CC: { name: '', exchange: 'OTC' } }); assert.deepEqual(parseAssets(null), {});
});

// ---- the small-stock filter ----
const A = (name, exchange = 'NASDAQ') => ({ name, exchange });
t('exchange rule', () => {
  for (const x of SCAN_EXCHANGES) assert.equal(candidateReason(A('Acme Inc', x), 5, 1, 20), '');
  assert.equal(candidateReason(A('Acme Inc', 'OTC'), 5, 1, 20), 'exchange'); assert.equal(candidateReason(A('Acme Inc', ''), 5, 1, 20), 'exchange');
  assert.equal(candidateReason(null, 5, 1, 20), 'unknown'); assert.equal(candidateReason(A('Acme Inc', 'nyse'), 5, 1, 20), '');
});
t('name rule: whole words, any case', () => {
  for (const nm of ['Acme Warrant', 'Acme WARRANTS', 'Acme Acquisition Units', 'Acme Rights', 'Acme Right', 'Acme Preferred Stock', 'Acme ETF', 'Acme Income Fund', 'Acme Realty Trust', 'acme etf']) assert.equal(candidateReason(A(nm), 5, 1, 20), 'name', nm);
  for (const nm of ['Acme Trusted Systems', 'Brightness Inc', 'Unitedhealth Group', 'Fundamental Labs', 'Etfa Corp']) assert.equal(candidateReason(A(nm), 5, 1, 20), '', nm);   // only whole words count
  assert.ok(EXCLUDED_NAME.test('Foo Fund') && !EXCLUDED_NAME.test('Foods'));
});
t('price rule: inclusive bounds, unknown price passes the early check', () => {
  assert.equal(candidateReason(A('Acme'), 1, 1, 20), ''); assert.equal(candidateReason(A('Acme'), 20, 1, 20), '');
  assert.equal(candidateReason(A('Acme'), 0.99, 1, 20), 'price'); assert.equal(candidateReason(A('Acme'), 20.01, 1, 20), 'price');
  assert.equal(candidateReason(A('Acme'), null, 1, 20), ''); assert.equal(candidateReason(A('Acme'), NaN, 1, 20), 'price');
});
t('filterText mentions the range and the rules', () => { const f = filterText(2, 15); assert.match(f, /\$2 to \$15/); assert.match(f, /OTC/); assert.match(f, /Warrant, Unit, Right, Preferred, ETF, Fund or Trust/); });

// ---- scan rows ----
// A quiet year, then a quiet stretch, then a run-up on a volume surge to a new high.
function series(kind) {
  const rows = []; let d = Date.UTC(2025, 0, 1);
  for (let i = 0; i < 300; i++) {
    let c = 5 * (1 + 0.04 * Math.sin(i / 7)), v = 100000;
    if (kind === 'breakout' && i >= 200) c = 5 * (1 + 0.001 * (i % 3));
    if (kind === 'breakout' && i >= 295) { c = 5 * [1.03, 1.06, 1.09, 1.12, 1.16][i - 295]; v = i === 299 ? 700000 : 140000; }
    rows.push({ t: new Date(d).toISOString().slice(0, 10), o: c, h: c * 1.003, l: c * 0.997, c, v }); d += 864e5;
  }
  return rows;
}
t('breakoutSignals: the breakout series is hot', () => {
  const r = breakoutSignals(series('breakout'), 'day');
  assert.equal(r.enough, true); assert.equal(r.heat, 'hot'); assert.ok(r.score >= 3);
  assert.deepEqual(r.signs.map(s => s.id), ['volume', 'squeeze', 'high', 'momentum']);
  assert.ok(boRecordText(r).startsWith("In this stock's own history"));
});
t('breakoutSignals: too little history', () => { const r = breakoutSignals(series('breakout').slice(0, 60), 'day'); assert.equal(r.enough, false); assert.ok(r.note.includes(`at least ${BO_PARAMS.day.minBars} days`)); assert.equal(boRecordText(r), ''); });
t('BO_PARAMS day (the scan needs more than 60 bars, and the mock history is longer than minBars)', () => { assert.ok(BO_PARAMS.day.minBars > 60 && BO_PARAMS.day.minBars < 300); assert.equal(BO_PARAMS.day.fwd, 20); });
t('buildItem: shape, percent change, mover price wins', () => {
  const rows = series('breakout'), it = buildItem('BRKO', { name: 'Breakout Robotics', exchange: 'NASDAQ' }, rows, { sym: 'BRKO', pct: 6.4, price: 5.81 });
  assert.deepEqual(Object.keys(it), ['sym', 'name', 'exchange', 'price', 'chg', 'heat', 'score', 'signs', 'record', 'recordText']);
  assert.equal(it.price, 5.81); assert.equal(it.chg, 0.064); assert.equal(it.heat, 'hot'); assert.equal(it.signs.length, 4);
  assert.deepEqual(Object.keys(it.signs[0]), ['id', 'label', 'on', 'detail']); assert.ok(typeof it.recordText === 'string' && it.recordText.length > 20);
  for (const k of ['need', 'n', 'hits', 'rate', 'baseRate']) assert.ok(k in it.record, k);
  const plain = buildItem('BRKO', null, rows, null); assert.equal(plain.price, 5.8); assert.equal(plain.name, ''); assert.ok(Math.abs(plain.chg - (5.8 / 5.6 - 1)) < 0.0001);
  assert.equal(buildItem('X', null, rows.slice(0, 50), null), null);
});
t('sortItems: score, then record rate, then change; no record last', () => {
  const mk = (sym, score, rate, chg) => ({ sym, score, chg, record: { rate } });
  const s = sortItems([mk('A', 2, 0.5, 9), mk('B', 3, null, 1), mk('C', 3, 0.2, 1), mk('D', 3, 0.2, 5), mk('E', 2, 0.9, 0)]);
  assert.deepEqual(s.map(x => x.sym), ['D', 'C', 'B', 'E', 'A']);
});

console.log(process.exitCode ? 'unit tests FAILED' : `unit ok: ${n} checks passed` + (skipped ? ` (${skipped} skipped)` : ''));
