// Cloudflare Tunnel supervisor: runs `cloudflared tunnel --no-autoupdate run` as a child of the app, so one container does both jobs.
//   createTunnel({ bin, getToken, log }) -> { start, apply, restart, shutdown, killNow, status, lines, ready }
// The token goes to the child ONLY through its environment (TUNNEL_TOKEN); it is never on the command line and never logged.
// The child gets a minimal environment (PATH, HOME=/tmp, TUNNEL_TOKEN), so the app's own secrets (ADMIN_TOKEN, API keys) do not leak into it.
// Lifecycle: no token -> 'off'. A token -> 'starting' -> 'connected' (one per "Registered tunnel connection" line, usually 4).
// An unexpected exit -> 'retrying' with exponential backoff (2 s doubling to a 60 s cap; the count starts over after 5 minutes of healthy running).
// A missing or non-executable program -> 'unavailable' (no retry loop; Restart or a new token tries again).
// Pure helpers (maskSecrets, backoffMs) are exported so test/unit-tunnel.mjs can check them directly. No dependencies.

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';

export const BACKOFF = { baseMs: 2000, capMs: 60000, healthyMs: 5 * 60e3, killMs: 5000 };
export const backoffMs = (attempt, base = BACKOFF.baseMs, cap = BACKOFF.capMs) => Math.min(cap, base * 2 ** Math.max(0, attempt));

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LONG_SECRET = /[A-Za-z0-9+/_-]{40,}={0,2}/g;   // anything that looks like a long base64 secret (tunnel IDs are 36 characters, so they stay readable)
// The token is base64 JSON {"a": account, "t": tunnel id, "s": secret}; the secret part is masked on its own as well.
function secretsOf(token) {
  const out = token ? [token] : [];
  try { const j = JSON.parse(Buffer.from(token, 'base64').toString('utf8')); if (j && typeof j.s === 'string' && j.s.length >= 8) out.push(j.s); } catch {}
  return out;
}
export function maskSecrets(line, token = '') {
  let s = String(line == null ? '' : line).replace(CONTROL, ' ');
  for (const x of secretsOf(token)) s = s.split(x).join('[hidden]');
  return s.replace(LONG_SECRET, '[hidden]').trim().slice(0, 300);
}

const ERROR_LINE = /unauthorized|invalid[ a-z]*(token|secret)|failed to|register tunnel error/i;
const ERROR_LEVEL = /\b(ERR|FTL)\b/;   // case-sensitive: cloudflared's own level tags
const PREFIX = /^\S+\s+(INF|ERR|WRN|DBG|FTL|TRC)\s+/;   // "2026-07-01T12:00:00Z ERR " in front of cloudflared lines
const MISSING = 'The tunnel program (cloudflared) is not available in this container, so the tunnel cannot start. Rebuild the image with docker compose up -d --build.';

export function createTunnel(opts = {}) {
  const o = { bin: '/usr/local/bin/cloudflared', getToken: () => '', log: () => {}, ...BACKOFF, versionTimeoutMs: 5000, ...opts };
  let want = '';                // the token this supervisor is working for ('' = none)
  let child = null, stopping = null, timer = null, attempt = 0, connectedAt = 0, chain = Promise.resolve();
  let version = '';
  const st = { state: 'off', connections: 0, startedAt: null, restarts: 0, lastError: '', pid: null };
  const ring = [];            // last 100 masked lines: { t, msg }

  const push = (msg, tag) => { ring.push({ t: new Date().toISOString(), msg: (tag ? '[app] ' : '') + msg }); if (ring.length > 100) ring.shift(); };
  const executable = () => { try { fs.accessSync(o.bin, fs.constants.X_OK); return fs.statSync(o.bin).isFile(); } catch { return false; } };
  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };

  function line(raw, token) {
    const msg = maskSecrets(raw, token);
    if (!msg) return;
    push(msg);
    if (/Registered tunnel connection/.test(msg)) {
      st.connections++; connectedAt = connectedAt || Date.now();
      if (st.state !== 'connected') { st.state = 'connected'; st.lastError = ''; o.log('tunnel: connected to Cloudflare'); }
    } else if (/Unregistered tunnel connection/.test(msg)) {
      st.connections = Math.max(0, st.connections - 1);
      if (st.connections === 0 && st.state === 'connected') st.state = 'retrying';
    } else if (ERROR_LINE.test(msg) || ERROR_LEVEL.test(msg)) {
      st.lastError = msg.replace(PREFIX, '').slice(0, 200);
      if (st.connections === 0 && st.state !== 'unavailable') st.state = 'retrying';
    }
  }

  function unavailable(why) {
    child = null; st.pid = null; st.connections = 0; st.state = 'unavailable'; st.lastError = why; push(why, true);
    o.log('tunnel: unavailable (the cloudflared program is missing or cannot run)');
  }

  function launch() {
    clearTimer();
    if (!want) return;
    if (!executable()) return unavailable(MISSING);
    const token = want;
    let c;
    try { c = spawn(o.bin, ['tunnel', '--no-autoupdate', 'run'], { env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', TUNNEL_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { return unavailable(MISSING); }
    let finished; c.done = new Promise(r => { finished = r; });
    child = c; st.pid = c.pid || null; st.startedAt = new Date().toISOString(); st.connections = 0; connectedAt = 0;
    if (st.state !== 'retrying') st.state = 'starting';   // after a crash it stays 'retrying' until a connection is registered
    const buf = { out: '', err: '' };
    const feed = k => d => {
      buf[k] += d.toString('utf8');
      let i; while ((i = buf[k].indexOf('\n')) >= 0) { line(buf[k].slice(0, i), token); buf[k] = buf[k].slice(i + 1); }
      if (buf[k].length > 8000) { line(buf[k], token); buf[k] = ''; }
    };
    c.stdout.on('data', feed('out')); c.stderr.on('data', feed('err'));
    c.on('error', () => { if (child === c) { unavailable(MISSING); } finished(); });
    c.on('exit', (code, sig) => {
      for (const k of ['out', 'err']) if (buf[k]) { line(buf[k], token); buf[k] = ''; }
      finished();
      if (child !== c) return;
      child = null; st.pid = null;
      if (stopping === c) { stopping = null; return; }   // we asked for this exit
      st.restarts++;
      if (connectedAt && Date.now() - connectedAt >= o.healthyMs) attempt = 0;   // it ran well for a while: start the backoff over
      const wait = backoffMs(attempt++, o.baseMs, o.capMs);
      st.state = 'retrying'; st.connections = 0;
      if (!st.lastError) st.lastError = `The tunnel program stopped (${sig ? 'signal ' + sig : 'exit code ' + code}) and will start again.`;
      push(`stopped (${sig ? 'signal ' + sig : 'exit code ' + code}); starting again in ${Math.round(wait / 1000 * 10) / 10} s`, true);
      o.log(`tunnel: stopped (${sig ? 'signal ' + sig : 'exit code ' + code}); retrying in ${wait} ms`);
      timer = setTimeout(launch, wait); timer.unref();
    });
  }

  async function stopChild() {
    clearTimer();
    const c = child; if (!c) return;
    stopping = c;
    try { c.kill('SIGTERM'); } catch {}
    const k = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, o.killMs);
    try { await c.done; } finally { clearTimeout(k); }
  }

  // Re-read the token. Nothing happens when it has not changed; a change restarts the tunnel, an empty token stops it.
  function apply() {
    const next = String(o.getToken() || '');
    if (next === want) return chain;
    want = next; attempt = 0; st.lastError = ''; st.connections = 0;
    if (want) { st.state = 'starting'; } else { st.state = 'off'; st.startedAt = null; }
    return chain = chain.then(async () => { await stopChild(); if (want === next) launch(); }).catch(() => {});
  }
  function restart() {
    if (!want) return chain;
    attempt = 0; st.lastError = ''; st.connections = 0; st.state = 'starting';
    return chain = chain.then(async () => { await stopChild(); if (want) launch(); }).catch(() => {});
  }
  function shutdown() {
    want = ''; st.state = 'off'; st.startedAt = null;
    return chain = chain.then(stopChild).catch(() => {});
  }
  const killNow = () => { clearTimer(); if (child) { try { child.kill('SIGKILL'); } catch {} } };   // last resort when the app itself exits

  // `cloudflared --version` once, cached for the status page.
  const ready = new Promise(resolve => {
    if (!executable()) return resolve();
    execFile(o.bin, ['--version'], { timeout: o.versionTimeoutMs, env: { PATH: process.env.PATH || '', HOME: '/tmp' } }, (err, out) => {
      if (!err) version = maskSecrets(String(out).split('\n')[0]).slice(0, 80);
      resolve();
    });
  });
  function start() { apply(); return chain; }

  const status = () => ({ state: st.state, connections: st.connections, startedAt: st.state === 'off' ? null : st.startedAt, restarts: st.restarts, lastError: st.lastError,
    binary: executable() ? 'ok' : 'missing', version, pid: st.pid });
  return { start, apply, restart, shutdown, killNow, status, lines: () => ring.slice(), ready };
}
