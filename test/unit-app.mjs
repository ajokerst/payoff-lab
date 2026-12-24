// Unit tests for the simulator's money and the backup merge in src/app.html. Run: node test/unit-app.mjs
// The code under test is cut out of the page as it is; only the screen functions are replaced.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../src/app.html', import.meta.url), 'utf8');
const slice = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('marker not found: ' + a); return src.slice(i, j); };
let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL unit:', name, '->', e.message); process.exitCode = 1; } };

// ---- simulator ----
const engine = 'const START = 10000, SKEW = 0.5; let R = 0.04;\n' + slice('function erf(x)', '// legs: [type, side')
  + slice('const STRATS = [', 'const GROUPS = [') + slice('const stratById =', '  function offsetsOf') + slice('// volatility skew:', 'function describeRange')
  + slice('const REGIMES =', '/* ================= AI tutor') + '\nreturn { setupTrade, openTrade, advance, finish, closeCost, markPnl, STRATS };';
function simulator(cash, setup) {
  const sim = { cash, journal: [], trade: null, settings: { comm: 0 } }, ui = { setup: { offsets: null, plan: {}, ...setup } };
  const nothing = () => {}, any = new Proxy(function () {}, { get: (_, k) => k === Symbol.toPrimitive ? () => '' : any, apply: () => '' });
  const env = { sim, ui, SELFHOST: false, store: { get: (_, d) => d, set: nothing }, SCREENS: {}, ICON: any, saveSim: nothing, render: nothing, go: nothing, $: () => null, document: { getElementById: () => null } };
  return { sim, ui, ...new Function(...Object.keys(env), engine)(...Object.values(env)) };
}

t('closing a limited-loss trade never costs more than was set aside', () => {
  const s = simulator(5000, { scen: 'meme', strat: 'butterfly', qty: 20, seed: 2 });
  s.openTrade();
  for (let d = 0; d < 19; d++) s.advance(1);
  const quoted = s.markPnl(s.sim.trade) - s.closeCost(s.sim.trade), aside = s.sim.trade.reserve;
  s.finish('');
  assert.ok(s.sim.cash >= -1e-6, 'cash ' + s.sim.cash);
  assert.ok(Math.abs(s.sim.journal[0].pnl - quoted) < 1e-6, 'the result is what the close button quoted');
  assert.ok(s.sim.journal[0].pnl >= -aside - 1e-6);
});
t('no limited-loss strategy takes the account below zero', () => {
  let traded = 0;
  for (const st of simulator(1, {}).STRATS) for (const scen of ['meme', 'calm']) for (let seed = 1; seed <= 4; seed++) {
    let s;
    try { s = simulator(25000, { scen, strat: st.id, qty: 10, seed }); s.openTrade(); } catch (e) { continue; }
    if (!s.sim.trade || s.sim.trade.maxL == null || s.sim.trade.legs.some(l => l.ext)) continue; // calendars have an estimated max loss
    for (let d = 0; d < 5 * seed && s.sim.trade; d++) s.advance(1);
    if (s.sim.trade) s.finish('');
    traded++;
    assert.ok(s.sim.cash >= -1e-6, `${st.id} ${scen} ${seed}: ${s.sim.cash}`);
    assert.ok(s.ui.result.mc.every(Number.isFinite));
  }
  assert.ok(traded >= 40, 'only ' + traded + ' trades were tried');
});

// ---- restoring a backup ----
function backup(items) {
  const map = new Map(Object.entries(items));
  const localStorage = { get length() { return map.size; }, key: i => [...map.keys()][i] ?? null, getItem: k => map.has(k) ? map.get(k) : null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
  const code = slice("const BACKUP_PREFIX = 'payofflab.'", 'async function backupStream') + slice('  // finished lessons from both', 'function backupFilename') + '\nreturn backupRestore;';
  return { map, restore: new Function('localStorage', code)(localStorage) };
}
const file = data => ({ app: 'payofflab', v: 1, data });
const P = 'payofflab.progress', S = 'payofflab.sim';

t('merge keeps newer data and adds what is missing', () => {
  const b = backup({ [P]: '{"done":["l1","l2"],"x":1}', [S]: '{"cash":10450}' });
  assert.equal(b.restore(file({ [P]: '{"done":["l1","l9"]}', [S]: '{"cash":9900}', 'payofflab.watch': '["A"]' }), 'merge'), 2);
  assert.deepEqual(JSON.parse(b.map.get(P)), { done: ['l1', 'l2', 'l9'], x: 1 });
  assert.equal(b.map.get(S), '{"cash":10450}');
  assert.equal(b.map.get('payofflab.watch'), '["A"]');
});
t('merging an older copy of the same data changes nothing', () => {
  const b = backup({ [P]: '{"done":["l1","l2"]}' });
  assert.equal(b.restore(file({ [P]: '{"done":["l1"]}' }), 'merge'), 0);
  assert.equal(b.map.get(P), '{"done":["l1","l2"]}');
});
t('damaged progress on either side never loses what is here', () => {
  for (const [here, there] of [['{"done":["l1"]}', 'oops'], ['oops', '{"done":["l1"]}'], ['{"done":["l1"]}', 'null']]) {
    const b = backup({ [P]: here });
    b.restore(file({ [P]: there }), 'merge');
    assert.equal(b.map.get(P), here);
  }
});
t('merge into an empty app and replace both take the file', () => {
  const a = backup({}), r = backup({ [P]: '{"done":["l1"]}', 'payofflab.watch': '[]' });
  a.restore(file({ [P]: '{"done":["l2"]}' }), 'merge'); r.restore(file({ [P]: '{"done":["l2"]}' }), 'replace');
  assert.equal(a.map.get(P), '{"done":["l2"]}'); assert.equal(r.map.get(P), '{"done":["l2"]}');
  assert.equal(r.map.has('payofflab.watch'), false);
});

if (!process.exitCode) console.log(`unit ok: ${n} checks passed`);
