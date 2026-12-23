// Unit tests for the pure helpers in server/fundamentals.mjs. Run: node test/unit-fundamentals.mjs
import assert from 'node:assert/strict';
import { daysBetween, durationDays, spanMonths, addDays, fiscalYearEndFor, slotFor, deriveQuarters, buildFund, parseSubmissions } from '../server/fundamentals.mjs';

let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL unit:', name, '->', e.message); process.exitCode = 1; } };

t('daysBetween', () => { assert.equal(daysBetween('2025-01-01', '2025-03-31'), 89); assert.equal(daysBetween('2024-01-01', '2024-12-31'), 365); assert.equal(daysBetween('2025-03-31', '2025-01-01'), -89); });
t('addDays across month and leap day', () => { assert.equal(addDays('2024-02-28', 2), '2024-03-01'); assert.equal(addDays('2025-01-01', -1), '2024-12-31'); });
t('durationDays', () => { assert.equal(durationDays({ start: '2025-04-01', end: '2025-06-30' }), 90); assert.equal(durationDays({ end: '2025-06-30' }), null); });
t('spanMonths windows', () => {
  assert.equal(spanMonths(79), 0); assert.equal(spanMonths(80), 3); assert.equal(spanMonths(100), 3); assert.equal(spanMonths(101), 0);
  assert.equal(spanMonths(181), 6); assert.equal(spanMonths(272), 9); assert.equal(spanMonths(364), 12); assert.equal(spanMonths(371), 12); assert.equal(spanMonths(null), 0);
});
t('fiscalYearEndFor: calendar year', () => {
  const ae = ['2024-12-31', '2025-12-31'];
  assert.equal(fiscalYearEndFor('2025-03-31', ae, '12-31'), '2025-12-31');
  assert.equal(fiscalYearEndFor('2024-12-31', ae, '12-31'), '2024-12-31');
  assert.equal(fiscalYearEndFor('2026-03-31', ae, '12-31'), '2026-12-31');   // year in progress: synthetic year end
});
t('fiscalYearEndFor: odd year end and 52/53-week drift', () => {
  const ae = ['2024-09-28', '2025-09-27'];
  assert.equal(fiscalYearEndFor('2025-06-28', ae, '09-30'), '2025-09-27');
  assert.equal(fiscalYearEndFor('2024-12-28', ae, '09-30'), '2025-09-27');
  assert.equal(fiscalYearEndFor('2024-09-28', ae, '09-30'), '2024-09-28');
  assert.equal(fiscalYearEndFor('2025-01-03', ['2024-12-28'], '12-31'), '2024-12-28');   // Q4 ending a few days after the nominal year end
});
t('fiscalYearEndFor: no hints', () => { assert.equal(fiscalYearEndFor('2025-03-31', [], ''), null); assert.equal(fiscalYearEndFor('2025-03-31', ['2025-12-31'], ''), '2025-12-31'); });
t('slotFor', () => {
  assert.equal(slotFor('2025-03-31', '2025-12-31'), 1); assert.equal(slotFor('2025-06-30', '2025-12-31'), 2);
  assert.equal(slotFor('2025-09-30', '2025-12-31'), 3); assert.equal(slotFor('2025-12-31', '2025-12-31'), 4);
  assert.equal(slotFor('2025-12-28', '2025-12-27'), 4); assert.equal(slotFor('2024-12-31', '2025-12-31'), null); assert.equal(slotFor('2025-03-31', null), null);
  assert.equal(slotFor('2025-06-28', '2025-09-27'), 3);
});
t('deriveQuarters: YTD differencing and Q4 = FY - Q1..Q3', () => {
  assert.deepEqual(deriveQuarters({ ytd: { 1: 30, 2: 70, 3: 120 }, fy: 180 }), { 1: 30, 2: 40, 3: 50, 4: 60 });
});
t('deriveQuarters: direct quarters', () => { assert.deepEqual(deriveQuarters({ direct: { 1: 120, 2: 130, 3: 140 }, fy: 540 }), { 1: 120, 2: 130, 3: 140, 4: 150 }); });
t('deriveQuarters: direct Q4 wins over derivation', () => { assert.equal(deriveQuarters({ direct: { 1: 1, 2: 1, 3: 1, 4: 9 }, fy: 100 })[4], 9); });
t('deriveQuarters: mixed direct and YTD', () => { assert.deepEqual(deriveQuarters({ direct: { 1: 30, 2: 40 }, ytd: { 3: 120 }, fy: 180 }), { 1: 30, 2: 40, 3: 50, 4: 60 }); });
t('deriveQuarters: missing pieces stay missing', () => {
  assert.deepEqual(deriveQuarters({ direct: { 1: 10, 3: 12 }, fy: 46 }), { 1: 10, 3: 12 });          // no Q2 -> no Q4 either
  assert.deepEqual(deriveQuarters({ ytd: { 2: 70 }, fy: 180 }), {});                                  // 6-month YTD without Q1 cannot be split
  assert.deepEqual(deriveQuarters({ ytd: { 3: 120 }, fy: 180 }), { 4: 60 });                          // 9-month YTD alone still gives Q4
  assert.deepEqual(deriveQuarters({ direct: { 1: 5 } }), { 1: 5 });
});
t('deriveQuarters: zero is a real value', () => { assert.deepEqual(deriveQuarters({ direct: { 1: 0, 2: 0, 3: 0 }, fy: 0 }), { 1: 0, 2: 0, 3: 0, 4: 0 }); });
t('parseSubmissions', () => {
  const r = parseSubmissions({ name: 'X Corp', sicDescription: 'Retail', fiscalYearEnd: '0630', filings: { recent: { form: ['8-K', '10-K', '10-K'], accessionNumber: ['0000000001-26-000001', '0000000001-26-000002', '0000000001-25-000002'], filingDate: ['2026-09-01', '2026-08-15', '2025-08-14'], primaryDocument: ['a.htm', 'x-20260630.htm', 'x-20250630.htm'] } } }, 1234);
  assert.deepEqual(r, { name: 'X Corp', industry: 'Retail', fyEnd: '06-30', tenK: { date: '2026-08-15', url: 'https://www.sec.gov/Archives/edgar/data/1234/000000000126000002/x-20260630.htm' } });
  assert.equal(parseSubmissions({}, 1).tenK, null);
  assert.equal(parseSubmissions({ fiscalYearEnd: 'abc' }, 1).fyEnd, '');
});

// A small company: Jun fiscal year end, revenue as 3-month facts, cash flow as YTD, one restated number, capex as a negative number.
const f = (start, end, val, form, filed) => ({ start, end, val, form, filed });
const facts = { 'us-gaap': {
  Revenues: { units: { USD: [f('2024-07-01', '2024-09-30', 10, '10-Q', '2024-11-01'), f('2024-10-01', '2024-12-31', 20, '10-Q', '2025-02-01'), f('2025-01-01', '2025-03-31', 30, '10-Q', '2025-05-01'), f('2024-07-01', '2025-06-30', 100, '10-K', '2025-08-15'),
    f('2024-10-01', '2024-12-31', 22, '10-Q', '2025-02-20')] } },   // later filing restates Q2
  NetCashProvidedByUsedInOperatingActivities: { units: { USD: [f('2024-07-01', '2024-09-30', 5, '10-Q', '2024-11-01'), f('2024-07-01', '2024-12-31', 12, '10-Q', '2025-02-01'), f('2024-07-01', '2025-03-31', 21, '10-Q', '2025-05-01'), f('2024-07-01', '2025-06-30', 40, '10-K', '2025-08-15')] } },
  PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: [f('2024-07-01', '2025-06-30', -8, '10-K', '2025-08-15')] } },
} };
const b = buildFund(facts, { fyEnd: '06-30' });
t('buildFund annual', () => { assert.equal(b.annual.length, 1); assert.equal(b.annual[0].end, '2025-06-30'); assert.equal(b.annual[0].rev, 100); assert.equal(b.annual[0].ocf, 40); assert.equal(b.annual[0].capex, 8); assert.equal(b.annual[0].ni, null); });
t('buildFund quarters: YTD diff, restatement, derived Q4', () => {
  const byEnd = Object.fromEntries(b.quarterly.map(q => [q.end, q]));
  assert.deepEqual(b.quarterly.map(q => q.end), ['2025-06-30', '2025-03-31', '2024-12-31', '2024-09-30']);
  assert.equal(byEnd['2024-12-31'].rev, 22); assert.equal(byEnd['2025-06-30'].rev, 100 - (10 + 22 + 30));
  assert.deepEqual([5, 7, 9, 19].map((v, i) => v === [byEnd['2024-09-30'], byEnd['2024-12-31'], byEnd['2025-03-31'], byEnd['2025-06-30']][i].ocf), [true, true, true, true]);
  assert.equal(byEnd['2025-06-30'].capex, null); assert.equal(byEnd['2024-09-30'].assets, null);
});
t('buildFund on nothing', () => { const e = buildFund({}, {}); assert.deepEqual([e.annual.length, e.quarterly.length], [0, 0]); assert.equal(buildFund(null).annual.length, 0); });

console.log(process.exitCode ? 'unit tests FAILED' : `unit ok: ${n} checks passed`);
