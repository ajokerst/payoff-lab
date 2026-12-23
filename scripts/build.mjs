// Builds public/ from src/app.html (the same file that runs as the claude.ai artifact) plus static/.
// The artifact host wraps the page in a document skeleton; this script adds the equivalent for self-hosting.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src', 'app.html');
const STATIC = path.join(ROOT, 'static');
const OUT = path.join(ROOT, 'public');

let app = fs.readFileSync(SRC, 'utf8');
// Self-hosted copies serve the chart library from this server instead of a CDN (works offline, stricter CSP).
app = app.replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/lightweight-charts@[\d.]+\/dist\/lightweight-charts\.standalone\.production\.js/, 'lightweight-charts.standalone.production.js');
app = app.replace(/<meta name="claude:[^"]*"[^>]*>\s*/g, '');
const titleMatch = app.match(/<title>[\s\S]*?<\/title>\s*/);
const title = titleMatch ? titleMatch[0].trim() : '<title>Payoff Lab</title>';
if (titleMatch) app = app.replace(titleMatch[0], '');

// Split the source into head material (links, styles before the first body element) and body.
const bodyStart = app.search(/<(div|nav|main|section|header|script)\b/);
const headPart = bodyStart > 0 ? app.slice(0, bodyStart) : '';
const bodyPart = bodyStart > 0 ? app.slice(bodyStart) : app;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
${title}
<meta name="description" content="Learn options trading visually: lessons with sources, a payoff lab for 28 strategies, and a paper-trading simulator. Education only, not financial advice.">
<meta name="theme-color" content="#0f151c" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#eef1f4" media="(prefers-color-scheme: light)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Payoff Lab">
<link rel="manifest" href="manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" href="icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="icon-180.png">
<style>
:root{color-scheme:light dark;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)}
body{margin:0;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
img{max-width:100%}
[hidden]{display:none!important}
</style>
${headPart.trim()}
</head>
<body>
${bodyPart.trim()}
</body>
</html>
`;

// Refuse to build a page whose inline JavaScript doesn't parse (a broken page would load as a blank screen).
{
  const vm = await import('node:vm');
  [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].forEach((m, i) => {
    try { new vm.Script(m[1], { filename: `inline-script-${i}.js` }); }
    catch (e) { console.error(`build: inline script ${i} has a syntax error: ${e.message}`); process.exit(1); }
  });
}
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'index.html'), html);
for (const f of fs.readdirSync(STATIC)) fs.copyFileSync(path.join(STATIC, f), path.join(OUT, f));
// stamp the service worker cache name with a content hash so updates roll out
const crypto = await import('node:crypto');
const hash = crypto.createHash('sha1').update(html).digest('hex').slice(0, 10);
const swPath = path.join(OUT, 'sw.js');
fs.writeFileSync(swPath, fs.readFileSync(swPath, 'utf8').replace('__BUILD__', hash));
console.log(`built public/ (index.html ${(html.length / 1024).toFixed(0)} KB, build ${hash})`);
