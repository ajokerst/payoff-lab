// Unit tests for server/settings.mjs (validation, precedence, masking, atomic write, reset). Run: node test/unit-settings.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SETTINGS, READONLY, GROUPS, isEditable, mask, validateField, planChange, settingsList, loadSettings, saveSettings } from '../server/settings.mjs';

let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL unit:', name, '->', e.message); process.exitCode = 1; } };
const ok = (key, raw) => { const r = validateField(key, raw); assert.equal(r.error, undefined, `${key}=${JSON.stringify(raw)} -> ${r.error}`); return r.value; };
const bad = (key, raw) => { const r = validateField(key, raw); assert.equal(typeof r.error, 'string', `${key}=${JSON.stringify(raw)} should be refused`); assert.ok(r.error.length > 8); return r.error; };
const noEnv = () => '';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plset-'));

// ---- the allow-list ----
t('allow-list is exactly the 18 editable keys', () => {
  assert.deepEqual(SETTINGS.map(s => s.key).sort(), ['AI_API_KEY', 'AI_BASE_URL', 'AI_CONSENSUS', 'AI_FALLBACK_API_KEY', 'AI_FALLBACK_BASE_URL', 'AI_FALLBACK_MODEL', 'AI_MODEL', 'AI_VISION_MODEL',
    'ALPACA_KEY_ID', 'ALPACA_SECRET_KEY', 'AV_API_KEY', 'AV_DAILY_BUDGET', 'AV_RESERVE', 'FRED_API_KEY', 'SCAN_MAX_PRICE', 'SCAN_MIN_PRICE', 'SEC_CONTACT_EMAIL', 'TUNNEL_TOKEN']);
});
t('secrets are exactly the six key fields and the tunnel token', () => {
  assert.deepEqual(SETTINGS.filter(s => s.secret).map(s => s.key).sort(), ['AI_API_KEY', 'AI_FALLBACK_API_KEY', 'ALPACA_KEY_ID', 'ALPACA_SECRET_KEY', 'AV_API_KEY', 'FRED_API_KEY', 'TUNNEL_TOKEN']);
});
t('every setting has a known group and a label and a note', () => {
  for (const s of SETTINGS) { assert.ok(GROUPS.includes(s.group), s.key); assert.ok(s.label && s.note, s.key); }
});
t('nothing sensitive or test-only is editable', () => {
  for (const k of ['ADMIN_TOKEN', 'BASIC_AUTH_USER', 'BASIC_AUTH_PASS', 'TRUST_PROXY', 'PORT', 'CACHE_DIR', 'SETTINGS_FILE', 'COMPOSE_PROFILES', 'AV_BASE_URL', 'ALPACA_DATA_URL', 'ALPACA_TRADING_URL',
    'SEC_BASE_URL', 'SEC_DATA_URL', 'FRED_BASE_URL', 'RATE_LIMIT_AI', 'RATE_LIMIT_DATA', 'AV_PER_MINUTE', '__proto__', 'constructor']) assert.equal(isEditable(k), false, k);
  assert.ok(READONLY.some(r => r.key === 'ADMIN_TOKEN') && !READONLY.some(r => r.key === 'TUNNEL_TOKEN' || r.key === 'COMPOSE_PROFILES'));
  assert.equal(isEditable('TUNNEL_TOKEN'), true);
});

// ---- validation: common rules ----
t('values are trimmed', () => { assert.equal(ok('AI_MODEL', '  llama3.1:8b  '), 'llama3.1:8b'); assert.equal(ok('AV_API_KEY', '\tABC123\n'), 'ABC123'); });
t('numbers as JSON numbers are accepted, other types refused', () => {
  assert.equal(ok('AV_DAILY_BUDGET', 30), '30');
  for (const v of [null, undefined, true, {}, [], NaN, Infinity]) bad('AV_DAILY_BUDGET', v);
});
t('empty means blank / built-in default and is always allowed', () => { for (const s of SETTINGS) assert.equal(ok(s.key, '   '), ''); });
t('control characters and line breaks are refused everywhere', () => {
  for (const s of SETTINGS) for (const bit of ['a\nb', 'a\rb', 'a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u2028b']) bad(s.key, bit);
});
t('unknown keys are refused', () => { assert.equal(validateField('NOPE', 'x').error, 'Unknown setting.'); });

// ---- validation: per kind ----
t('key/secret charset [A-Za-z0-9_-.:] and 200 characters', () => {
  assert.equal(ok('ALPACA_KEY_ID', 'PK0123_abc-DEF.9:x'), 'PK0123_abc-DEF.9:x');
  for (const v of ['has space', 'quote"', "it's", 'a/b', 'a=b', 'é', 'a;b', '<x>', '$(x)']) bad('AV_API_KEY', v);
  assert.equal(ok('AI_API_KEY', 'k'.repeat(200)).length, 200);
  bad('AI_API_KEY', 'k'.repeat(201));
});
t('email', () => {
  assert.equal(ok('SEC_CONTACT_EMAIL', ' me@example.com '), 'me@example.com');
  for (const v of ['me', 'me@', '@example.com', 'me@example', 'me @example.com', 'a@b@c.com']) bad('SEC_CONTACT_EMAIL', v);
  bad('SEC_CONTACT_EMAIL', 'a'.repeat(250) + '@x.com');
});
t('url: http and https only, no credentials', () => {
  assert.equal(ok('AI_BASE_URL', 'http://host.docker.internal:11434/v1'), 'http://host.docker.internal:11434/v1');
  assert.equal(ok('AI_FALLBACK_BASE_URL', 'https://api.openai.com/v1'), 'https://api.openai.com/v1');
  for (const v of ['ftp://x.example/v1', 'javascript:alert(1)', 'file:///etc/passwd', 'localhost:11434', 'not a url', '//x.example/v1', 'http://user:pw@x.example/v1', 'https://user@x.example/']) bad('AI_BASE_URL', v);
  bad('AI_BASE_URL', 'https://x.example/' + 'a'.repeat(300));
});
t('model names: no spaces, 120 characters', () => {
  assert.equal(ok('AI_VISION_MODEL', 'org/model-7b:q4_K_M'), 'org/model-7b:q4_K_M');
  bad('AI_MODEL', 'two words'); bad('AI_FALLBACK_MODEL', 'm'.repeat(121)); assert.equal(ok('AI_MODEL', 'm'.repeat(120)).length, 120);
});
t('AV_DAILY_BUDGET 1 to 1000, whole numbers', () => {
  assert.equal(ok('AV_DAILY_BUDGET', '1'), '1'); assert.equal(ok('AV_DAILY_BUDGET', '1000'), '1000'); assert.equal(ok('AV_DAILY_BUDGET', '025'), '25');
  for (const v of ['0', '1001', '-1', '2.5', '1e3', 'abc', '99999999']) bad('AV_DAILY_BUDGET', v);
});
t('AV_RESERVE 0 and up', () => { assert.equal(ok('AV_RESERVE', '0'), '0'); assert.equal(ok('AV_RESERVE', '7'), '7'); bad('AV_RESERVE', '-1'); bad('AV_RESERVE', '1.5'); });
t('AI_CONSENSUS 1 to 5', () => { for (const v of ['1', '3', '5']) ok('AI_CONSENSUS', v); for (const v of ['0', '6', '2.5', 'x']) bad('AI_CONSENSUS', v); });
t('scan prices 0.01 to 10000', () => {
  assert.equal(ok('SCAN_MIN_PRICE', '0.01'), '0.01'); assert.equal(ok('SCAN_MAX_PRICE', '10000'), '10000'); assert.equal(ok('SCAN_MAX_PRICE', '20.50'), '20.5');
  for (const v of ['0', '0.001', '10000.01', '-3', '1,5', '$5', 'abc', '1e2']) bad('SCAN_MAX_PRICE', v);
});

// ---- cross-field rules (planChange) ----
t('reserve may not exceed the budget (using the value after the change)', () => {
  assert.ok(planChange({ values: { AV_DAILY_BUDGET: '10', AV_RESERVE: '10' } }, {}, noEnv).next);
  assert.ok(planChange({ values: { AV_DAILY_BUDGET: '10', AV_RESERVE: '11' } }, {}, noEnv).errors.AV_RESERVE);
  assert.ok(planChange({ values: { AV_RESERVE: '30' } }, {}, noEnv).errors.AV_RESERVE, 'default budget 25');
  assert.ok(planChange({ values: { AV_DAILY_BUDGET: '3' } }, {}, noEnv).errors.AV_DAILY_BUDGET, 'default reserve 5');
  assert.ok(planChange({ values: { AV_DAILY_BUDGET: '3' } }, {}, k => (k === 'AV_RESERVE' ? '2' : '')).next, 'reserve from .env is used');
  assert.ok(planChange({ values: { AV_RESERVE: '0' } }, { AV_DAILY_BUDGET: '1' }, noEnv).next);
  assert.ok(planChange({ reset: ['AV_RESERVE'] }, { AV_RESERVE: '1', AV_DAILY_BUDGET: '2' }, k => (k === 'AV_RESERVE' ? '9' : '')).errors.AV_RESERVE, 'reset falls back to .env, which is too high');
});
t('scan min must be below max', () => {
  assert.ok(planChange({ values: { SCAN_MIN_PRICE: '2', SCAN_MAX_PRICE: '3' } }, {}, noEnv).next);
  assert.ok(planChange({ values: { SCAN_MIN_PRICE: '5', SCAN_MAX_PRICE: '5' } }, {}, noEnv).errors.SCAN_MAX_PRICE);
  assert.ok(planChange({ values: { SCAN_MIN_PRICE: '25' } }, {}, noEnv).errors.SCAN_MIN_PRICE, 'default max is 20');
  assert.ok(planChange({ values: { SCAN_MAX_PRICE: '0.5' } }, {}, noEnv).errors.SCAN_MAX_PRICE, 'default min is 1');
  assert.ok(planChange({ values: { SCAN_MIN_PRICE: '25' } }, {}, k => (k === 'SCAN_MAX_PRICE' ? '50' : '')).next, '.env max is used');
});

// ---- planChange: all or nothing, input shapes, applied list ----
t('one bad field means no plan at all, with a message for every bad field', () => {
  const p = planChange({ values: { AV_API_KEY: 'GOODKEY', SEC_CONTACT_EMAIL: 'nope', AV_DAILY_BUDGET: '5000', ADMIN_TOKEN: 'x', WHAT: 'y' }, reset: ['ALPACA_KEY_ID', 'PORT'] }, { ALPACA_KEY_ID: 'KEEP' }, noEnv);
  assert.equal(p.next, undefined); assert.equal(p.applied, undefined);
  assert.deepEqual(Object.keys(p.errors).sort(), ['ADMIN_TOKEN', 'AV_DAILY_BUDGET', 'PORT', 'SEC_CONTACT_EMAIL', 'WHAT']);
  assert.match(p.errors.ADMIN_TOKEN, /only be changed in \.env/); assert.equal(p.errors.WHAT, 'Unknown setting.');
});
t('the current overrides object is never modified', () => {
  const cur = { AV_API_KEY: 'OLD' }, copy = { ...cur };
  planChange({ values: { AV_API_KEY: 'NEW', AI_MODEL: 'm' }, reset: [] }, cur, noEnv); planChange({ values: {}, reset: ['AV_API_KEY'] }, cur, noEnv);
  assert.deepEqual(cur, copy);
});
t('applied lists real changes only, values first then resets', () => {
  const p = planChange({ values: { AI_MODEL: 'm2', AV_API_KEY: 'SAME' }, reset: ['FRED_API_KEY', 'AI_BASE_URL'] }, { AV_API_KEY: 'SAME', AI_BASE_URL: 'http://a.example/v1' }, noEnv);
  assert.deepEqual(p.applied, ['AI_MODEL', 'AI_BASE_URL']);
  assert.deepEqual({ ...p.next }, { AV_API_KEY: 'SAME', AI_MODEL: 'm2' });
});
t('nothing to do gives an empty plan', () => { const p = planChange({ values: {}, reset: [] }, { AI_MODEL: 'x' }, noEnv); assert.deepEqual(p.applied, []); assert.deepEqual({ ...p.next }, { AI_MODEL: 'x' }); assert.deepEqual(planChange({}, {}, noEnv).applied, []); });
t('bad shapes are refused', () => {
  for (const b of [null, 'x', 5, [], { values: [] }, { values: 'x' }, { reset: 'AV_API_KEY' }, { reset: { a: 1 } }, { values: { AV_API_KEY: 'ok' }, reset: [5] }]) assert.ok(planChange(b, {}, noEnv).errors, JSON.stringify(b));
});
t('same key saved and reset at once is refused', () => { assert.ok(planChange({ values: { AI_MODEL: 'a' }, reset: ['AI_MODEL'] }, {}, noEnv).errors.AI_MODEL); });
t('prototype-style names cannot sneak in', () => {
  const p = planChange(JSON.parse('{"values":{"__proto__":"x","constructor":"y","AI_MODEL":"ok"}}'), {}, noEnv);
  assert.equal(p.errors['__proto__'], 'Unknown setting.'); assert.equal(p.errors.constructor, 'Unknown setting.'); assert.equal(p.next, undefined);
  assert.deepEqual(Object.keys(planChange(JSON.parse('{"values":{"__proto__":"x"}}'), {}, noEnv).errors), ['__proto__'], 'refused even when it is the only entry');
});
t('a blank value is a saved override (turns an optional feature off even if .env has it)', () => {
  const p = planChange({ values: { AI_FALLBACK_MODEL: '' } }, {}, k => (k === 'AI_FALLBACK_MODEL' ? 'fb' : ''));
  assert.deepEqual(p.applied, ['AI_FALLBACK_MODEL']); assert.equal(p.next.AI_FALLBACK_MODEL, '');
});

// ---- precedence and listing ----
const row = (rows, k) => rows.find(r => r.key === k);
t('precedence: saved in app beats .env, which beats the default, else unset', () => {
  const env = { AV_API_KEY: 'ENVKEYENVKEYENVK1234', AI_MODEL: 'envmodel', AV_DAILY_BUDGET: '40' };
  const rows = settingsList({ overrides: { AI_MODEL: 'appmodel' }, rawEnv: k => env[k] || '' });
  assert.equal(row(rows, 'AI_MODEL').source, 'app'); assert.equal(row(rows, 'AI_MODEL').value, 'appmodel');
  assert.equal(row(rows, 'AV_API_KEY').source, 'env'); assert.equal(row(rows, 'AV_DAILY_BUDGET').source, 'env'); assert.equal(row(rows, 'AV_DAILY_BUDGET').value, '40');
  assert.equal(row(rows, 'AV_RESERVE').source, 'default'); assert.equal(row(rows, 'AV_RESERVE').value, '5');
  assert.equal(row(rows, 'AI_CONSENSUS').source, 'default'); assert.equal(row(rows, 'SCAN_MAX_PRICE').value, '20');
  assert.equal(row(rows, 'FRED_API_KEY').source, 'unset'); assert.equal(row(rows, 'SEC_CONTACT_EMAIL').value, '');
});
t('reset: removing the saved value brings back .env, or unset', () => {
  const env = { AI_MODEL: 'envmodel' }, cur = { AI_MODEL: 'appmodel', FRED_API_KEY: 'FREDFREDFRED1234' };
  const p = planChange({ reset: ['AI_MODEL', 'FRED_API_KEY'] }, cur, k => env[k] || '');
  const rows = settingsList({ overrides: p.next, rawEnv: k => env[k] || '' });
  assert.equal(row(rows, 'AI_MODEL').source, 'env'); assert.equal(row(rows, 'AI_MODEL').value, 'envmodel'); assert.equal(row(rows, 'FRED_API_KEY').source, 'unset'); assert.equal(row(rows, 'FRED_API_KEY').value, 'not set');
  assert.deepEqual(p.applied, ['AI_MODEL', 'FRED_API_KEY']);
});
t('a blank saved value shows as app + blank for text, not the .env value', () => {
  const rows = settingsList({ overrides: { AI_FALLBACK_MODEL: '' }, rawEnv: k => (k === 'AI_FALLBACK_MODEL' ? 'fb' : '') });
  assert.equal(row(rows, 'AI_FALLBACK_MODEL').source, 'app'); assert.equal(row(rows, 'AI_FALLBACK_MODEL').value, '');
});
t('listing shape: key, label, group, secret, value, source, editable, note', () => {
  const rows = settingsList({ overrides: {}, rawEnv: noEnv });
  assert.equal(rows.length, 18);
  for (const r of rows) { for (const f of ['key', 'label', 'group', 'secret', 'value', 'source', 'editable', 'note']) assert.ok(f in r, r.key + ' ' + f); assert.equal(r.editable, true); assert.ok(['app', 'env', 'default', 'unset'].includes(r.source)); }
});
t('live values (shown) win for non-secrets', () => { const rows = settingsList({ overrides: {}, rawEnv: noEnv, shown: k => (k === 'AV_DAILY_BUDGET' ? 33 : undefined) }); assert.equal(row(rows, 'AV_DAILY_BUDGET').value, '33'); });
t('urls from .env never show a password', () => {
  const rows = settingsList({ overrides: {}, rawEnv: k => (k === 'AI_BASE_URL' ? 'http://bob:hunter2@host.example:1234/v1/?x=1' : '') });
  const v = row(rows, 'AI_BASE_URL').value; assert.equal(v, 'http://host.example:1234/v1'); assert.ok(!/hunter2|bob/.test(v));
});

// ---- masking ----
t('mask: not set, short, last four, hidden tail', () => {
  assert.equal(mask(''), 'not set'); assert.equal(mask(undefined), 'not set'); assert.equal(mask('short'), 'set (••••)'); assert.equal(mask('12345678901'), 'set (••••)');
  assert.equal(mask('123456789012'), 'set (••••9012)'); assert.equal(mask('PKABCDEFGHIJKLMNOPQR'), 'set (••••OPQR)'); assert.equal(mask('PKABCDEFGHIJKLMNOPQR', true), 'set (••••)');
});
t('secrets are never listed in full; the Alpaca secret shows no characters at all', () => {
  const ov = { AV_API_KEY: 'AVKEY_abcdef123456WXYZ', ALPACA_KEY_ID: 'PKTESTKEYID0000AAAA', ALPACA_SECRET_KEY: 'SECRETSECRETSECRETSECRET9876', AI_API_KEY: 'sk-short', FRED_API_KEY: 'FREDFREDFREDFRED1234', AI_FALLBACK_API_KEY: 'fallbackkeyfallbackkey55' };
  const rows = settingsList({ overrides: ov, rawEnv: noEnv }), text = JSON.stringify(rows);
  for (const v of Object.values(ov)) assert.ok(!text.includes(v), 'leaked ' + v);
  assert.equal(row(rows, 'AV_API_KEY').value, 'set (••••WXYZ)'); assert.equal(row(rows, 'ALPACA_KEY_ID').value, 'set (••••AAAA)');
  assert.equal(row(rows, 'ALPACA_SECRET_KEY').value, 'set (••••)'); assert.equal(row(rows, 'AI_API_KEY').value, 'set (••••)');
  for (const k of ['AV_API_KEY', 'ALPACA_KEY_ID', 'ALPACA_SECRET_KEY', 'AI_API_KEY', 'FRED_API_KEY', 'AI_FALLBACK_API_KEY']) assert.equal(row(rows, k).secret, true);
  assert.equal(row(rows, 'AI_MODEL').secret, false);
});
t('input hints for the form', () => {
  const rows = settingsList({ overrides: {}, rawEnv: noEnv });
  assert.equal(row(rows, 'AV_API_KEY').input, 'password'); assert.equal(row(rows, 'AV_DAILY_BUDGET').input, 'number'); assert.equal(row(rows, 'SEC_CONTACT_EMAIL').input, 'email'); assert.equal(row(rows, 'AI_BASE_URL').input, 'url'); assert.equal(row(rows, 'AI_MODEL').input, 'text');
  assert.deepEqual([row(rows, 'AI_CONSENSUS').min, row(rows, 'AI_CONSENSUS').max], [1, 5]);
});

// ---- file store: atomic write, mode 0600, load ----
t('save: writes JSON, mode 0600, no temp files left, replaces atomically', () => {
  const d = tmp(), f = path.join(d, 'data', 'settings.json');   // the folder is created when missing
  saveSettings(f, { AI_MODEL: 'm1', AV_API_KEY: 'KEY1' });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { v: 1, values: { AI_MODEL: 'm1', AV_API_KEY: 'KEY1' } });
  const before = fs.statSync(f).ino;
  saveSettings(f, { AI_MODEL: 'm2' });
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')).values, { AI_MODEL: 'm2' });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.notEqual(fs.statSync(f).ino, before, 'written to a temp file and renamed over the old one');
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ['settings.json']);
});
t('save: an existing file with loose permissions is tightened', () => {
  const d = tmp(), f = path.join(d, 's.json'); fs.writeFileSync(f, '{}', { mode: 0o644 }); fs.chmodSync(f, 0o644);
  saveSettings(f, { AI_MODEL: 'x' }); assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});
t('save: a failed write leaves the old file untouched and no temp file behind', () => {
  const d = tmp(), f = path.join(d, 's.json'); saveSettings(f, { AI_MODEL: 'keep' });
  fs.mkdirSync(path.join(d, 'blocked'));   // renaming a file over a directory fails
  assert.throws(() => saveSettings(path.join(d, 'blocked'), { AI_MODEL: 'lost' }));
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')).values, { AI_MODEL: 'keep' });
  assert.throws(() => saveSettings(path.join(f, 'nope', 's.json'), {}));   // parent is a file
  assert.deepEqual(fs.readdirSync(d).sort(), ['blocked', 's.json']);
});
t('load: missing file is fine, saved values come back, round trip with reset', () => {
  const d = tmp(), f = path.join(d, 's.json');
  const none = loadSettings(f); assert.deepEqual({ ...none.values }, {}); assert.equal(none.error, '');
  saveSettings(f, { AI_MODEL: 'm', AV_RESERVE: '2' });
  assert.deepEqual({ ...loadSettings(f).values }, { AI_MODEL: 'm', AV_RESERVE: '2' });
  const p = planChange({ reset: ['AI_MODEL'] }, loadSettings(f).values, noEnv); saveSettings(f, p.next);
  assert.deepEqual({ ...loadSettings(f).values }, { AV_RESERVE: '2' });
  const p2 = planChange({ reset: ['AV_RESERVE'] }, loadSettings(f).values, noEnv); saveSettings(f, p2.next);
  assert.deepEqual({ ...loadSettings(f).values }, {});
});
t('load: unknown, read-only and invalid entries are dropped (names only reported)', () => {
  const d = tmp(), f = path.join(d, 's.json');
  fs.writeFileSync(f, JSON.stringify({ v: 1, values: { AI_MODEL: 'ok', ADMIN_TOKEN: 'x'.repeat(30), PORT: '1', AV_DAILY_BUDGET: '99999', SEC_CONTACT_EMAIL: 'bad', AI_API_KEY: 'has space' } }));
  const r = loadSettings(f);
  assert.deepEqual({ ...r.values }, { AI_MODEL: 'ok' }); assert.deepEqual(r.dropped.sort(), ['ADMIN_TOKEN', 'AI_API_KEY', 'AV_DAILY_BUDGET', 'PORT', 'SEC_CONTACT_EMAIL']);
});
t('load: corrupt file is moved aside and ignored; odd shapes give nothing', () => {
  const d = tmp(), f = path.join(d, 's.json'); fs.writeFileSync(f, '{ not json');
  const r = loadSettings(f); assert.deepEqual({ ...r.values }, {}); assert.match(r.error, /not valid JSON/); assert.ok(fs.existsSync(f + '.bad')); assert.ok(!fs.existsSync(f));
  for (const body of ['[]', '"x"', 'null', '{"values":[1]}', '{"values":"x"}']) { fs.writeFileSync(f, body); assert.deepEqual({ ...loadSettings(f).values }, {}); }
  fs.writeFileSync(f, '{"values":{"__proto__":"x","AI_MODEL":"ok"}}'); assert.deepEqual({ ...loadSettings(f).values }, { AI_MODEL: 'ok' }); assert.equal(({}).x, undefined);
});

// ---- Cloudflare tunnel token ----
const TOK = 'eyJhIjoiYWNjdC14eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHgiLCJ0IjoiMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAwIiwicyI6Imdvb2QtdGVzdCJ9';
t('tunnel token: lives in the Publishing group, secret, not read-only', () => {
  const d = SETTINGS.find(s => s.key === 'TUNNEL_TOKEN');
  assert.equal(d.group, 'Publishing'); assert.equal(d.secret, true); assert.equal(d.label, 'Cloudflare tunnel token'); assert.ok(GROUPS.includes('Publishing'));
});
t('tunnel token: accepts 80 to 600 characters of [A-Za-z0-9+/=_-], trimmed', () => {
  assert.ok(TOK.length >= 80);
  assert.equal(ok('TUNNEL_TOKEN', '  ' + TOK + '\n'), TOK);
  assert.equal(ok('TUNNEL_TOKEN', 'a'.repeat(80)), 'a'.repeat(80)); assert.equal(ok('TUNNEL_TOKEN', 'A+/=_-'.repeat(100).slice(0, 600)).length, 600);
  assert.equal(ok('TUNNEL_TOKEN', ''), ''); assert.equal(ok('TUNNEL_TOKEN', '   '), '');
});
t('tunnel token: everything else is refused with the same plain advice', () => {
  const help = 'Paste the token from Cloudflare: the long text after --token in the install command.';
  for (const v of ['a'.repeat(79), 'a'.repeat(601), 'a'.repeat(100) + ' b', 'cloudflared service install ' + TOK, '--token ' + TOK, TOK + '\n' + TOK, 'a'.repeat(100) + '!', 'a'.repeat(100) + '"', "a'".repeat(60), 'é'.repeat(100), 'a'.repeat(50) + '\u0000' + 'a'.repeat(50)])
    assert.equal(bad('TUNNEL_TOKEN', v), help, JSON.stringify(v).slice(0, 40));
  for (const v of [null, undefined, true, {}, [], NaN]) bad('TUNNEL_TOKEN', v);
});
t('tunnel token: save, change, clear and reset follow the usual precedence (app > .env > none)', () => {
  const envTok = 'E'.repeat(90), p1 = planChange({ values: { TUNNEL_TOKEN: TOK } }, {}, k => (k === 'TUNNEL_TOKEN' ? envTok : ''));
  assert.deepEqual(p1.applied, ['TUNNEL_TOKEN']); assert.equal(p1.next.TUNNEL_TOKEN, TOK);
  const rows = settingsList({ overrides: p1.next, rawEnv: k => (k === 'TUNNEL_TOKEN' ? envTok : '') }), r = rows.find(x => x.key === 'TUNNEL_TOKEN');
  assert.equal(r.source, 'app'); assert.equal(r.input, 'password'); assert.equal(r.value, 'set (••••' + TOK.slice(-4) + ')'); assert.ok(!JSON.stringify(rows).includes(TOK));
  const p2 = planChange({ values: { TUNNEL_TOKEN: '' } }, p1.next, () => envTok); assert.deepEqual(p2.applied, ['TUNNEL_TOKEN']); assert.equal(p2.next.TUNNEL_TOKEN, '');
  const p3 = planChange({ reset: ['TUNNEL_TOKEN'] }, p1.next, () => envTok); assert.deepEqual(p3.applied, ['TUNNEL_TOKEN']); assert.ok(!('TUNNEL_TOKEN' in p3.next));
  const env = settingsList({ overrides: {}, rawEnv: k => (k === 'TUNNEL_TOKEN' ? envTok : '') }).find(x => x.key === 'TUNNEL_TOKEN'); assert.equal(env.source, 'env'); assert.equal(env.value, 'set (••••EEEE)');
  const bad1 = planChange({ values: { TUNNEL_TOKEN: 'short' } }, {}, noEnv); assert.match(bad1.errors.TUNNEL_TOKEN, /after --token/);
});
t('tunnel token: a bad value in settings.json is dropped on load', () => {
  const d = tmp(), f = path.join(d, 's.json'); fs.writeFileSync(f, JSON.stringify({ v: 1, values: { TUNNEL_TOKEN: 'too short', AI_MODEL: 'ok' } }));
  const r = loadSettings(f); assert.deepEqual(r.dropped, ['TUNNEL_TOKEN']); assert.deepEqual({ ...r.values }, { AI_MODEL: 'ok' });
  saveSettings(f, { TUNNEL_TOKEN: TOK }); assert.equal(loadSettings(f).values.TUNNEL_TOKEN, TOK);
});

console.log(process.exitCode ? 'unit FAILED' : `unit ok: ${n} checks passed`);
