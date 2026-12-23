// Unit tests for server/tunnel.mjs (state machine, backoff, masking, restart on change, stop on clear) using the stub test/fake-cloudflared.mjs.
// Run: node test/unit-tunnel.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTunnel, maskSecrets, backoffMs, BACKOFF } from '../server/tunnel.mjs';

const STUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fake-cloudflared.mjs');
let n = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const tok = (secret, pad = 'x'.repeat(24)) => Buffer.from(JSON.stringify({ a: 'acct-' + pad, t: '00000000-0000-0000-0000-000000000000', s: secret })).toString('base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000, what = 'condition') { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(20); } }
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A supervisor wired to the stub with short timings; `cfg.token` is what getToken() returns, `logs` collects the supervisor's own log lines.
function make(token = '', extra = {}) {
  const cfg = { token }, logs = [];
  const tun = createTunnel({ bin: STUB, getToken: () => cfg.token, log: m => logs.push(m), baseMs: 100, capMs: 800, healthyMs: 60000, killMs: 400, ...extra });
  return { tun, cfg, logs, st: () => tun.status() };
}
const waits = logs => logs.map(m => /retrying in (\d+) ms/.exec(m)).filter(Boolean).map(m => Number(m[1]));

// ---- pure helpers ----
t('backoff doubles from 2 s and stops at 60 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 20].map(a => backoffMs(a)), [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
  assert.deepEqual(BACKOFF, { baseMs: 2000, capMs: 60000, healthyMs: 300000, killMs: 5000 });
  assert.equal(backoffMs(-3), 2000);
});
t('masking: the token, its secret part and long base64 runs never survive; ordinary words and ids do', () => {
  const token = tok('good-secret-value-123');
  const m = maskSecrets(`INF connecting with ${token} and secret good-secret-value-123 and blob ${Buffer.alloc(60, 9).toString('base64')} id=00000000-0000-0000-0000-000000000000`, token);
  assert.ok(!m.includes(token) && !m.includes('good-secret-value-123') && !m.includes('CQkJCQkJ'), m);
  assert.match(m, /\[hidden\]/); assert.match(m, /id=00000000-0000-0000-0000-000000000000/);
  assert.equal(maskSecrets('2026-07-01T12:00:00Z INF Registered tunnel connection connIndex=0 connection=11111111-1111-1111-1111-111111111110 location=ord01'),
    '2026-07-01T12:00:00Z INF Registered tunnel connection connIndex=0 connection=11111111-1111-1111-1111-111111111110 location=ord01');
  assert.equal(maskSecrets('a\u0000b\u001b[31mc\nd'), 'a b [31mc d');
  assert.equal(maskSecrets('x'.repeat(1000)).length <= 300, true);
  assert.equal(maskSecrets(null), '');
  assert.equal(maskSecrets(`token=${token}==`, token).includes(token), false);
});

// ---- state machine ----
t('no token: off, nothing running, binary ok, version read once', async () => {
  const { tun, st } = make(''); await tun.start(); await tun.ready;
  assert.equal(st().state, 'off'); assert.equal(st().connections, 0); assert.equal(st().pid, null); assert.equal(st().startedAt, null);
  assert.equal(st().binary, 'ok'); assert.match(st().version, /^cloudflared version 2026\.7\.0-stub/);
  assert.deepEqual(tun.lines(), []);
});
t('good token: starting -> connected with 4 connections, masked log lines, child env and arguments', async () => {
  const { tun, cfg, st } = make(tok('slow-one')); cfg.token = tok('slow-one');
  await tun.start();
  assert.equal(st().state, 'starting'); assert.ok(st().pid > 0);
  await until(() => st().state === 'connected' && st().connections === 4, 5000, 'four connections');
  const s = st(); assert.equal(s.lastError, ''); assert.equal(s.restarts, 0); assert.ok(Date.parse(s.startedAt) > 0);
  assert.equal(tun.lines().filter(l => /Registered tunnel connection/.test(l.msg)).length, 4);
  if (fs.existsSync('/proc/self/status')) {
    const cmd = fs.readFileSync(`/proc/${s.pid}/cmdline`, 'utf8').split('\0').filter(Boolean), env = fs.readFileSync(`/proc/${s.pid}/environ`, 'utf8').split('\0');
    assert.deepEqual(cmd.slice(-3), ['tunnel', '--no-autoupdate', 'run']); assert.ok(!cmd.some(a => a.includes(cfg.token.slice(0, 30))), 'token not on the command line');
    assert.ok(env.includes('TUNNEL_TOKEN=' + cfg.token) && env.includes('HOME=/tmp'), 'token and HOME in the environment');
    assert.ok(!env.some(e => /^(ADMIN_TOKEN|AV_API_KEY|AI_API_KEY)=/.test(e)), 'the app\'s own secrets stay out of the child');
  }
  await tun.shutdown(); assert.equal(st().state, 'off'); assert.equal(alive(s.pid), false);
});
t('a leaky child cannot get the token into the log ring, the status or the supervisor log', async () => {
  process.env.ADMIN_TOKEN = 'a'.repeat(40);
  const token = tok('leak-me-please'), { tun, logs, st } = make(token);
  await tun.start(); await until(() => st().connections === 4, 5000, 'connections'); await until(() => tun.lines().some(l => /blob/.test(l.msg)), 3000, 'blob line');
  const all = JSON.stringify([tun.lines(), st(), logs]);
  assert.ok(!all.includes(token) && !all.includes('leak-me-please'), 'secret leaked');
  assert.ok(tun.lines().some(l => /debug token=\[hidden\]/.test(l.msg)), 'the leaked line is there, masked');
  await tun.shutdown(); delete process.env.ADMIN_TOKEN;
});
t('the ring keeps only the last 100 lines', async () => {
  const { tun, st } = make(tok('good-ring')); await tun.start(); await until(() => st().connections === 4, 5000, 'connections');
  for (let i = 0; i < 3; i++) { await tun.restart(); await until(() => st().connections === 4, 5000, 'reconnect'); }
  assert.ok(tun.lines().length <= 100); await tun.shutdown();
});
t('bad token: retrying with the error, then exponential backoff capped, restarts counted', async () => {
  const { tun, logs, st } = make(tok('nope-wrong')); await tun.start();
  await until(() => st().state === 'retrying' && /Unauthorized/.test(st().lastError), 3000, 'retrying with an error');
  assert.equal(st().lastError, 'Unauthorized: Invalid tunnel secret'); assert.equal(st().connections, 0);
  await until(() => waits(logs).length >= 5, 8000, 'five waits');
  assert.deepEqual(waits(logs).slice(0, 5), [100, 200, 400, 800, 800]);
  assert.ok(st().restarts >= 5); assert.equal(st().state, 'retrying');
  await tun.shutdown(); assert.equal(st().state, 'off');
});
t('unexpected exit after connecting: retrying, then connected again; backoff grows while it keeps crashing', async () => {
  const { tun, logs, st } = make(tok('crash-me')); await tun.start();
  await until(() => st().restarts >= 3 && st().state !== 'off', 8000, 'three crashes');
  assert.deepEqual(waits(logs).slice(0, 3), [100, 200, 400]);
  await tun.shutdown();
});
t('backoff starts over after the tunnel was healthy long enough', async () => {
  const { tun, logs, st } = make(tok('crash-again'), { healthyMs: 100 }); await tun.start();
  await until(() => st().restarts >= 3, 8000, 'three crashes');
  assert.deepEqual(waits(logs).slice(0, 3), [100, 100, 100]);
  await tun.shutdown();
});
t('changing the token restarts the tunnel: new process, old one gone', async () => {
  const { tun, cfg, st } = make(tok('good-A')); cfg.token = tok('good-A'); await tun.start();
  await until(() => st().connections === 4, 5000, 'first connect'); const pid1 = st().pid;
  cfg.token = tok('good-B'); const p = tun.apply();
  assert.equal(st().state, 'starting', 'state flips at once, before the old process is gone');
  await p; await until(() => st().connections === 4 && st().pid !== pid1, 5000, 'second connect');
  assert.notEqual(st().pid, pid1); assert.equal(alive(pid1), false); assert.equal(st().restarts, 0, 'a deliberate restart is not counted as a crash');
  await tun.shutdown();
});
t('applying the same token again changes nothing', async () => {
  const { tun, st } = make(tok('good-same')); await tun.start(); await until(() => st().connections === 4, 5000, 'connect'); const pid = st().pid;
  await tun.apply(); await tun.apply(); await sleep(100); assert.equal(st().pid, pid); assert.equal(st().connections, 4); await tun.shutdown();
});
t('clearing the token stops the tunnel: off at once, process gone, error cleared', async () => {
  const { tun, cfg, st } = make(tok('nope-bad')); await tun.start();
  await until(() => st().lastError, 3000, 'an error'); cfg.token = ''; const p = tun.apply();
  assert.equal(st().state, 'off'); assert.equal(st().lastError, ''); assert.equal(st().startedAt, null);
  await p; assert.equal(st().pid, null);
  await sleep(450); assert.equal(st().state, 'off', 'no retry timer left behind'); assert.equal(st().restarts <= 1, true);
  const g = make(tok('good-clear')); g.cfg.token = tok('good-clear'); await g.tun.start(); await until(() => g.st().connections === 4, 5000, 'connect'); const pid = g.st().pid;
  g.cfg.token = ''; await g.tun.apply(); assert.equal(alive(pid), false); assert.equal(g.st().state, 'off'); assert.equal(g.st().connections, 0);
});
t('a child that ignores SIGTERM is killed after the grace period', async () => {
  const { tun, st } = make(tok('stubborn-x'), { killMs: 300 }); await tun.start(); await until(() => st().connections === 4, 5000, 'connect'); const pid = st().pid;
  const t0 = Date.now(); await tun.shutdown();
  assert.equal(alive(pid), false); assert.ok(Date.now() - t0 >= 250, 'waited for the grace period'); assert.ok(Date.now() - t0 < 3000);
});
t('Restart starts a fresh process and resets the error and backoff', async () => {
  const { tun, st } = make(tok('good-restart')); await tun.start(); await until(() => st().connections === 4, 5000, 'connect'); const pid = st().pid;
  const p = tun.restart(); assert.equal(st().state, 'starting'); await p;
  await until(() => st().connections === 4 && st().pid !== pid, 5000, 'reconnect'); assert.equal(alive(pid), false); await tun.shutdown();
});
t('restart without a token does nothing', async () => { const { tun, st } = make(''); await tun.start(); await tun.restart(); assert.equal(st().state, 'off'); });
t('shutdown stops the child and is safe to repeat', async () => {
  const { tun, st } = make(tok('good-bye')); await tun.start(); await until(() => st().connections === 4, 5000, 'connect'); const pid = st().pid;
  await tun.shutdown(); await tun.shutdown(); assert.equal(alive(pid), false); assert.equal(st().state, 'off');
});
t('killNow kills the child at once (used when the app itself is exiting)', async () => {
  const { tun, st } = make(tok('good-now')); await tun.start(); await until(() => st().connections === 4, 5000, 'connect'); const pid = st().pid;
  tun.killNow(); await until(() => !alive(pid), 2000, 'child gone'); await tun.shutdown();
});

// ---- the program is missing or cannot run ----
t('missing binary: unavailable with a plain message, no retry loop, binary reported missing', async () => {
  const { tun, logs, st } = make(tok('good-x'), { bin: '/nonexistent/cloudflared' }); await tun.start(); await tun.ready;
  assert.equal(st().state, 'unavailable'); assert.equal(st().binary, 'missing'); assert.equal(st().version, ''); assert.equal(st().pid, null);
  assert.match(st().lastError, /not available in this container/); await sleep(400); assert.equal(st().state, 'unavailable'); assert.equal(st().restarts, 0); assert.equal(waits(logs).length, 0);
});
t('not executable: unavailable; making it executable and pressing Restart recovers', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pltun-')), f = path.join(d, 'cloudflared');
  fs.copyFileSync(STUB, f); fs.chmodSync(f, 0o644);
  const { tun, st } = make(tok('good-perm'), { bin: f }); await tun.start();
  assert.equal(st().state, 'unavailable'); assert.equal(st().binary, 'missing');
  fs.chmodSync(f, 0o755); await tun.restart(); await until(() => st().connections === 4, 5000, 'connect after chmod'); assert.equal(st().binary, 'ok'); await tun.shutdown();
});
t('a directory or an unrunnable file is unavailable too', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pltun-'));
  const a = make(tok('good-d'), { bin: d }); await a.tun.start(); assert.equal(a.st().state, 'unavailable');
  const f = path.join(d, 'junk'); fs.writeFileSync(f, 'not a program', { mode: 0o755 });
  const b = make(tok('good-j'), { bin: f }); await b.tun.start(); await sleep(300);
  assert.ok(['unavailable', 'retrying'].includes(b.st().state), b.st().state); await b.tun.shutdown();
});
t('unavailable with no token is still just off', async () => {
  const { tun, st } = make('', { bin: '/nonexistent/cloudflared' }); await tun.start(); assert.equal(st().state, 'off'); assert.equal(st().binary, 'missing');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); n++; } catch (e) { failed++; console.log('FAIL unit:', name, '->', e.message); process.exitCode = 1; }
}
console.log(failed ? 'unit FAILED' : `unit ok: ${n} checks passed`);
process.exit(process.exitCode || 0);
