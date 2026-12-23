// Settings the owner can change from the admin page instead of editing .env. Pure helpers plus a tiny file store, no
// dependencies, so test/unit-settings.mjs can exercise everything directly. server.mjs does the wiring (live config, routes).
//   SETTINGS / READONLY           -> the allow-list (labels, groups, which ones are secret) and the settings that stay in .env
//   validateField(key, raw)       -> { value } | { error }   one value, trimmed and checked
//   planChange(input, current, rawEnv) -> { errors } | { next, applied }   validates everything first; nothing is applied on any error
//   settingsList({...})           -> rows for GET /api/admin/settings (secrets masked, never returned in full)
//   loadSettings(file) / saveSettings(file, values) -> settings.json (atomic write, mode 0600)
// Precedence: a value saved in the app beats .env; "reset" removes the saved value so .env (or the built-in default) applies again.
// A saved empty string means "blank, even if .env has a value" (turns an optional feature off).

import fs from 'node:fs';
import path from 'node:path';

export const GROUPS = ['Market data', 'Scanner', 'AI tutor', 'Limits', 'Publishing'];
// kind: key (secret token), email, url, text (no spaces), int, price, token (Cloudflare tunnel token: 80 to 600 characters)
export const SETTINGS = [
  { key: 'AV_API_KEY', label: 'Alpha Vantage key', group: 'Market data', secret: true, kind: 'key', note: 'Turns on market data and replays. Free key from alphavantage.co.' },
  { key: 'SEC_CONTACT_EMAIL', label: 'Contact email for SEC filings', group: 'Market data', kind: 'email', note: 'Turns on free company financials and insider trades from the SEC. Sent only to sec.gov, which asks for a contact.' },
  { key: 'FRED_API_KEY', label: 'FRED key (optional)', group: 'Market data', secret: true, kind: 'key', note: 'Optional. Serves the 3-month Treasury rate from the Federal Reserve so it does not use Alpha Vantage calls.' },
  { key: 'ALPACA_KEY_ID', label: 'Alpaca key ID', group: 'Scanner', secret: true, kind: 'key', note: 'Free Alpaca paper-trading key. With the secret it turns on the Breakout watch scanner. It only reads prices.' },
  { key: 'ALPACA_SECRET_KEY', label: 'Alpaca secret key', group: 'Scanner', secret: true, hideTail: true, kind: 'key', note: 'Never shown again after saving, not even the last characters.' },
  { key: 'SCAN_MIN_PRICE', label: 'Scanner lowest price ($)', group: 'Scanner', kind: 'price', def: '1', note: 'Breakout watch: the lowest last price included.' },
  { key: 'SCAN_MAX_PRICE', label: 'Scanner highest price ($)', group: 'Scanner', kind: 'price', def: '20', note: 'Breakout watch: the highest last price included.' },
  { key: 'AI_BASE_URL', label: 'AI server address', group: 'AI tutor', kind: 'url', note: 'Any OpenAI-compatible server, for example http://host.docker.internal:11434/v1 for Ollama. The tutor is off when empty.' },
  { key: 'AI_MODEL', label: 'AI model', group: 'AI tutor', kind: 'text', note: 'Model name, for example llama3.1:8b. The server always uses this one.' },
  { key: 'AI_API_KEY', label: 'AI key', group: 'AI tutor', secret: true, kind: 'key', note: 'Only for hosted providers. Not needed for Ollama.' },
  { key: 'AI_FALLBACK_BASE_URL', label: 'Backup AI server address', group: 'AI tutor', kind: 'url', note: 'Optional backup used when the main model fails.' },
  { key: 'AI_FALLBACK_MODEL', label: 'Backup AI model', group: 'AI tutor', kind: 'text', note: 'Backup model name.' },
  { key: 'AI_FALLBACK_API_KEY', label: 'Backup AI key', group: 'AI tutor', secret: true, kind: 'key', note: 'Only if the backup server needs a key.' },
  { key: 'AI_VISION_MODEL', label: 'AI picture model', group: 'AI tutor', kind: 'text', note: 'Optional model that can read pictures. Without it, picture questions are refused.' },
  { key: 'AI_CONSENSUS', label: 'Ask the AI this many times', group: 'AI tutor', kind: 'int', min: 1, max: 5, def: '1', note: '1 = off. Higher asks the main model that many times and keeps the most agreed answer (more load on your computer).' },
  { key: 'AV_DAILY_BUDGET', label: 'Alpha Vantage calls per day', group: 'Limits', kind: 'int', min: 1, max: 1000, def: '25', note: 'Most Alpha Vantage calls this server makes per UTC day. The free plan allows about 25.' },
  { key: 'AV_RESERVE', label: 'Calls kept in reserve', group: 'Limits', kind: 'int', min: 0, max: 1000, def: '5', note: 'The last calls of the day kept for things a visitor opens on purpose. Cannot be more than the daily calls.' },
  { key: 'TUNNEL_TOKEN', label: 'Cloudflare tunnel token', group: 'Publishing', secret: true, kind: 'token', note: 'Publishes this app at your own address through a Cloudflare Tunnel that runs inside this app. Saving a new token reconnects the tunnel within seconds.' },
];
const BY_KEY = new Map(SETTINGS.map(s => [s.key, s]));
export const isEditable = key => typeof key === 'string' && BY_KEY.has(key);

// Shown read-only with the note "set in .env". The server fills in values.
export const READONLY = [
  { key: 'ADMIN_TOKEN', label: 'Admin token', secret: true },
  { key: 'BASIC_AUTH_USER', label: 'Site password: user' },
  { key: 'BASIC_AUTH_PASS', label: 'Site password: password', secret: true },
  { key: 'TRUST_PROXY', label: 'Trust proxy headers' },
  { key: 'PORT', label: 'Port' },
  { key: 'CACHE_DIR', label: 'Saved data folder' },
  { key: 'SETTINGS_FILE', label: 'Saved settings file' },
  { key: 'RATE_LIMIT_AI', label: 'Tutor questions per visitor' },
  { key: 'RATE_LIMIT_DATA', label: 'Data requests per visitor' },
  { key: 'RATE_LIMIT_WINDOW_MS', label: 'Rate-limit window (ms)' },
];

/* ---------------- masking ---------------- */
// "not set" / "set (••••)" for short values / "set (••••last4)". hideTail never reveals any character.
export function mask(v, hideTail = false) {
  if (!v) return 'not set';
  return hideTail || v.length < 12 ? 'set (••••)' : `set (••••${v.slice(-4)})`;
}

/* ---------------- validation ---------------- */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const KEY_CHARS = /^[A-Za-z0-9_\-.:]+$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INT = /^\d{1,6}$/;
const PRICE = /^\d{1,5}(\.\d{1,4})?$/;
const LIMIT = { key: 200, email: 254, url: 300, text: 120, int: 6, price: 10 };
const TOKEN_CHARS = /^[A-Za-z0-9+/=_-]{80,600}$/;
export const TOKEN_HELP = 'Paste the token from Cloudflare: the long text after --token in the install command.';

// raw may be a string or a finite number; anything else is refused. '' is allowed for every key (blank / built-in default).
export function validateField(key, raw) {
  const def = BY_KEY.get(key);
  if (!def) return { error: 'Unknown setting.' };
  if (typeof raw === 'number' && Number.isFinite(raw)) raw = String(raw);
  if (typeof raw !== 'string') return { error: 'Send this value as text.' };
  const v = raw.trim();
  if (v === '') return { value: '' };
  if (def.kind === 'token') return TOKEN_CHARS.test(v) ? { value: v } : { error: TOKEN_HELP };   // checked before the generic rules so every mistake gets the same plain advice
  if (CONTROL.test(v)) return { error: 'No line breaks or hidden characters, please.' };
  if (v.length > LIMIT[def.kind]) return { error: `Too long (at most ${LIMIT[def.kind]} characters).` };
  switch (def.kind) {
    case 'key':
      if (!KEY_CHARS.test(v)) return { error: 'Keys use only letters, numbers and _ - . : (no spaces). Check you copied the whole key without quotes.' };
      return { value: v };
    case 'email':
      return EMAIL.test(v) ? { value: v } : { error: 'That does not look like an email address (name@example.com).' };
    case 'url': {
      let u; try { u = new URL(v); } catch { return { error: 'That is not a web address. Start with http:// or https://.' }; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'The address must start with http:// or https://.' };
      if (u.username || u.password) return { error: 'Leave the username and password out of the address; use the key field instead.' };
      return { value: v };
    }
    case 'text':
      return /\s/.test(v) ? { error: 'No spaces in a model name.' } : { value: v };
    case 'int': {
      if (!INT.test(v)) return { error: 'Use a whole number.' };
      const n = Number(v);
      if (n < def.min || n > def.max) return { error: `Use a number from ${def.min} to ${def.max}.` };
      return { value: String(n) };
    }
    case 'price': {
      if (!PRICE.test(v)) return { error: 'Use a price in dollars, like 1 or 20.50.' };
      const n = Number(v);
      if (n < 0.01 || n > 10000) return { error: 'Use a price from 0.01 to 10000.' };
      return { value: String(n) };
    }
  }
  return { error: 'Unsupported setting.' };
}

const numOr = (s, d) => { const n = Number(s); return s !== '' && s != null && Number.isFinite(n) ? n : d; };

// Validate a whole change before anything is applied.
//   input   = { values: { KEY: 'text' }, reset: ['KEY'] }
//   current = the saved overrides now ({ KEY: 'text' })
//   rawEnv  = k => trimmed value from the environment ('' when unset)
// Returns { errors: { KEY: 'message' } } or { next, applied } where next is the complete new overrides object and applied lists the keys
// whose saved state really changes (input order: values first, then resets).
export function planChange(input, current, rawEnv = () => '') {
  const errors = Object.create(null);   // no prototype, so a field literally named __proto__ is reported like any other
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!body) return { errors: { _: 'Send an object with "values" and/or "reset".' } };
  const values = body.values == null ? {} : body.values, reset = body.reset == null ? [] : body.reset;
  if (typeof values !== 'object' || Array.isArray(values)) return { errors: { _: '"values" must be an object of KEY: text.' } };
  if (!Array.isArray(reset) || reset.length > 100) return { errors: { _: '"reset" must be a list of setting names.' } };
  const next = Object.assign(Object.create(null), current), touched = [], set = new Set();
  const known = key => {
    if (typeof key !== 'string' || !key) { errors._ = 'Setting names must be text.'; return false; }
    if (BY_KEY.has(key)) return true;
    errors[key.slice(0, 60)] = READONLY.some(r => r.key === key) ? 'This one can only be changed in .env on the server.' : 'Unknown setting.';
    return false;
  };
  for (const key of Object.keys(values)) {
    if (!known(key)) continue;
    const r = validateField(key, values[key]);
    if (r.error) errors[key] = r.error; else { next[key] = r.value; touched.push(key); set.add(key); }
  }
  for (const key of reset) {
    if (!known(key)) continue;
    if (set.has(key)) { errors[key] = 'Cannot save and reset the same setting at once.'; continue; }
    delete next[key]; touched.push(key);
  }
  // Cross-field rules use the values as they will be after the change (saved value, else .env, else the built-in default).
  const eff = (k, d) => numOr(Object.hasOwn(next, k) ? next[k] : rawEnv(k), d);
  const was = k => touched.includes(k);
  if ((was('AV_DAILY_BUDGET') || was('AV_RESERVE')) && !errors.AV_DAILY_BUDGET && !errors.AV_RESERVE) {
    const budget = eff('AV_DAILY_BUDGET', 25), reserve = eff('AV_RESERVE', 5);
    if (reserve > budget) {
      if (was('AV_RESERVE')) errors.AV_RESERVE = `Cannot be more than the daily calls (${budget}).`;
      else errors.AV_DAILY_BUDGET = `Must be at least the calls kept in reserve (${reserve}). Lower the reserve first or at the same time.`;
    }
  }
  if ((was('SCAN_MIN_PRICE') || was('SCAN_MAX_PRICE')) && !errors.SCAN_MIN_PRICE && !errors.SCAN_MAX_PRICE) {
    const lo = eff('SCAN_MIN_PRICE', 1), hi = eff('SCAN_MAX_PRICE', 20);
    if (!(lo < hi)) errors[was('SCAN_MAX_PRICE') ? 'SCAN_MAX_PRICE' : 'SCAN_MIN_PRICE'] = `The lowest price (${lo}) must be less than the highest (${hi}).`;
  }
  if (Object.keys(errors).length) return { errors };
  const applied = touched.filter(k => (Object.hasOwn(current, k) ? current[k] : undefined) !== (Object.hasOwn(next, k) ? next[k] : undefined));
  return { next, applied };
}

/* ---------------- listing for the admin page ---------------- */
function showUrl(v) {   // never show a password that may sit in an address from .env
  try { const x = new URL(v); return x.username || x.password ? x.origin + x.pathname.replace(/\/+$/, '') : v; } catch { return v; }
}
// overrides = saved values; rawEnv(k) = environment value; shown(k) = optional live value for non-secrets (already resolved by the server)
export function settingsList({ overrides, rawEnv, shown = () => undefined }) {
  return SETTINGS.map(s => {
    const saved = Object.hasOwn(overrides, s.key), fromEnv = rawEnv(s.key);
    const source = saved ? 'app' : fromEnv !== '' ? 'env' : s.def != null ? 'default' : 'unset';
    const raw = saved ? overrides[s.key] : fromEnv;
    let value;
    if (s.secret) value = mask(raw, s.hideTail);
    else {
      const live = shown(s.key);
      value = live !== undefined ? String(live) : raw !== '' ? raw : s.def != null ? s.def : '';
      if (s.kind === 'url') value = showUrl(value);
    }
    const out = { key: s.key, label: s.label, group: s.group, secret: !!s.secret, value, source, editable: true, note: s.note };
    out.input = s.secret ? 'password' : s.kind === 'int' || s.kind === 'price' ? 'number' : s.kind === 'email' ? 'email' : s.kind === 'url' ? 'url' : 'text';
    if (s.min != null) { out.min = s.min; out.max = s.max; }
    return out;
  });
}

/* ---------------- file store ---------------- */
// settings.json = { "v": 1, "values": { KEY: "text" } }. Unknown or invalid entries are dropped on load (their names are returned).
export function loadSettings(file) {
  const out = { values: Object.create(null), dropped: [], error: '' };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') out.error = 'unreadable (' + (e.code || 'error') + ')'; return out; }
  let j;
  try { j = JSON.parse(text); } catch {
    out.error = 'not valid JSON; kept as ' + path.basename(file) + '.bad';
    try { fs.renameSync(file, file + '.bad'); } catch {}
    return out;
  }
  const src = j && typeof j === 'object' && j.values && typeof j.values === 'object' && !Array.isArray(j.values) ? j.values : {};
  for (const key of Object.keys(src)) {
    const r = BY_KEY.has(key) ? validateField(key, src[key]) : { error: 'unknown' };
    if (r.error) out.dropped.push(key.slice(0, 60)); else out.values[key] = r.value;
  }
  return out;
}
// Temp file in the same folder (mode 0600 from the start), flushed, then renamed over the real file: a crash never leaves half a file.
export function saveSettings(file, values) {
  const dir = path.dirname(file), tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.tmp');
  fs.mkdirSync(dir, { recursive: true });
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeSync(fd, JSON.stringify({ v: 1, values: Object.assign({}, values) }, null, 2) + '\n');
    fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
