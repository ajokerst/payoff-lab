#!/usr/bin/env node
// Stand-in for cloudflared in tests (CLOUDFLARED_BIN points here). It never touches the network.
//   fake-cloudflared.mjs --version                      -> prints a version line
//   fake-cloudflared.mjs tunnel --no-autoupdate run     -> reads TUNNEL_TOKEN from the environment
// A token is base64 JSON like a real one: {"a": account, "t": tunnel id, "s": secret}. The secret's first word picks the behaviour:
//   good     4 "Registered tunnel connection" lines, then stays alive
//   slow     the same, after 700 ms (to see the 'starting' state)
//   leak     like good, but also prints the whole token and a long secret, to prove the app masks them
//   stubborn like good, but ignores SIGTERM (the app must SIGKILL it)
//   crash    one connection, then exits with code 3 after 300 ms
//   anything else (bad): prints "Unauthorized: Invalid tunnel secret" and exits 1
// It prints nothing secret in any other mode. Make a token: node -e 'console.log(Buffer.from(JSON.stringify({a:"acct",t:"00000000-0000-0000-0000-000000000000",s:"good-xyz"})).toString("base64"))'
const args = process.argv.slice(2);
const ts = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const say = (lvl, msg) => process.stderr.write(`${ts()} ${lvl} ${msg}\n`);   // the real program logs to stderr

if (args.includes('--version')) { console.log('cloudflared version 2026.7.0-stub (built 2026-07-01-0000 UTC)'); process.exit(0); }
if (!(args[0] === 'tunnel' && args.includes('run'))) { console.error('usage: cloudflared tunnel --no-autoupdate run'); process.exit(2); }

const token = process.env.TUNNEL_TOKEN || '';
let secret = '';
try { const j = JSON.parse(Buffer.from(token, 'base64').toString('utf8')); secret = typeof j.s === 'string' ? j.s : ''; } catch {}
const mode = /^(good|slow|leak|stubborn|crash)/.exec(secret)?.[1] || 'bad';

if (mode === 'bad') {
  say('INF', 'Starting tunnel tunnelID=00000000-0000-0000-0000-000000000000');
  say('ERR', 'Unauthorized: Invalid tunnel secret');
  process.exit(1);
}
const LOC = ['ord01', 'ord02', 'ord05', 'ord06'];
const connect = n => { for (let i = 0; i < n; i++) say('INF', `Registered tunnel connection connIndex=${i} connection=11111111-1111-1111-1111-11111111111${i} event=0 ip=198.41.192.${7 + i} location=${LOC[i]} protocol=quic`); };
if (mode === 'stubborn') process.on('SIGTERM', () => say('INF', 'ignoring SIGTERM (stub)'));
setTimeout(() => {
  say('INF', 'Initial protocol quic');
  if (mode === 'crash') { connect(1); setTimeout(() => process.exit(3), 300); return; }
  connect(4);
  if (mode === 'leak') { say('DBG', `debug token=${token}`); say('DBG', 'blob ' + Buffer.alloc(60, 7).toString('base64')); }
}, mode === 'slow' ? 700 : 0);
setInterval(() => {}, 1 << 30);
