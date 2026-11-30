// Local debug harness (does NOT touch eval/): loads fixture pages in Chromium,
// injects src/content.js, and compares its output with the golden markdown
// using the same normalisation rules the grader applies.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const ROOT = '/tmp/clipmd-fx';
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };

const ids = process.argv[2] ? process.argv[2].split(',') : ['a01', 'b01', 'b05', 'c01', 'c05', 'c20'];

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const file = path.resolve(ROOT, '.' + decodeURIComponent(url.pathname));
    const body = await fsp.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end('nf'); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ channel: 'chromium' }).catch(() => chromium.launch());
const page = await browser.newPage();
await page.context().grantPermissions(["clipboard-read","clipboard-write"], { origin });

const src = fs.readFileSync('src/content.js', 'utf8');

function tokens(text) {
  const out = [];
  for (const raw of String(text).toLowerCase().split(/\s+/)) {
    const w = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (w) out.push(w);
  }
  return out;
}
function counter(l) { const m = new Map(); for (const x of l) m.set(x, (m.get(x) || 0) + 1); return m; }
function contentTokens(md) {
  const out = []; let inFence = false;
  for (const raw of String(md).split('\n')) {
    if (/^\s*(`{3,}|~{3,})/.test(raw)) { inFence = !inFence; continue; }
    if (inFence) { out.push(...tokens(raw)); continue; }
    let line = raw;
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/^\s*>+\s?/, '');
    line = line.replace(/^\s*([-*+]|\d+[.)])\s+/, '').replace(/\|/g, ' ');
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    line = line.replace(/[*_`]{1,3}/g, '').replace(/^\s*[-=]{3,}\s*$/, '');
    out.push(...tokens(line));
  }
  return out;
}
function normalizeInline(s) {
  return String(s).replace(/[ \t]+/g, ' ').trim().replace(/__/g, '**').replace(/_/g, '*');
}
function normalizeMd(md, originUrl, pageUrl) {
  let s = String(md).replace(/\r\n?/g, '\n');
  if (originUrl) s = s.split(originUrl).join('');
  s = s.replace(/(!?\[[^\]]*\]\()([^)\s]+)(\))/g, (m, head, u, tail) => {
    if (/^(#|mailto:|tel:|data:|javascript:)/i.test(u)) return m;
    try { return head + (new URL(u, pageUrl).pathname || '/') + tail; } catch { return m; }
  });
  const out = []; let fence = null;
  for (const raw of s.split('\n')) {
    let line = raw.replace(/[ \t]+$/, '');
    const fm = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (fm && fm[2][0] === fence) { out.push('```'); fence = null; } else out.push(line);
      continue;
    }
    if (fm) { fence = fm[2][0]; out.push('```' + (fm[3] || '').trim()); continue; }
    const lm = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (lm) {
      const indent = lm[1].replace(/\t/g, '  ').length;
      const depth = indent === 0 ? 0 : Math.max(1, Math.round(indent / 4));
      const ordered = /^\d/.test(lm[2]);
      out.push('  '.repeat(depth) + (ordered ? '1.' : '-') + ' ' + normalizeInline(lm[3]));
      continue;
    }
    const hm = line.match(/^(#{1,6})\s+(.*?)\s*$/);
    if (hm) { out.push(hm[1] + ' ' + normalizeInline(hm[2].replace(/\s+#+\s*$/, ''))); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      out.push('| ' + cells.map((c) => (/^:?-{3,}:?$/.test(c) ? '---' : normalizeInline(c))).join(' | ') + ' |');
      continue;
    }
    const qm = line.match(/^(\s*)>\s?(.*)$/);
    if (qm) { out.push(qm[1] + '> ' + normalizeInline(qm[2])); continue; }
    out.push(normalizeInline(line));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

let failures = 0;
for (const id of ids) {
  const pageUrl = `${origin}/pages/${id}.html`;
  const golden = fs.readFileSync(`${ROOT}/golden/${id}.md`, 'utf8');
  const noiseText = await page.evaluate(() => '').catch(() => '');
  await page.goto(pageUrl, { waitUntil: 'load' });
  await page.addScriptTag({ content: src });
  const t0 = Date.now();
  const md = await page.evaluate(() => globalThis.clipmdConvert());
  const ms = Date.now() - t0;
  const nt = await page.evaluate(() => Array.from(document.querySelectorAll('nav, aside, footer, section.comments')).map((n) => n.innerText || n.textContent || '').join('\n'));
  const gTok = contentTokens(golden), oTok = contentTokens(md);
  const gSet = new Set(gTok), nSet = new Set(tokens(nt).filter((t) => !gSet.has(t)));
  const gc = counter(gTok), oc = counter(oTok);
  let hit = 0;
  for (const [t, n] of gc) hit += Math.min(n, oc.get(t) || 0);
  const cov = gTok.length ? hit / gTok.length : 1;
  let nn = 0; for (const t of oTok) if (nSet.has(t)) nn++;
  const noise = oTok.length ? nn / oTok.length : 0;
  const a = normalizeMd(md, origin, pageUrl), g = normalizeMd(golden, origin, pageUrl);
  const exact = a === g;
  if (!exact) failures++;
  console.log(`${id} cov=${cov.toFixed(3)} noise=${noise.toFixed(3)} exact=${exact} ${ms}ms len=${md.length}`);
  if (!exact) {
    const al = a.split('\n'), gl = g.split('\n');
    let i = 0;
    while (i < Math.min(al.length, gl.length) && al[i] === gl[i]) i++;
    console.log(`  first diff line ${i + 1}:\n   ACT: ${JSON.stringify(al[i])}\n   GLD: ${JSON.stringify(gl[i])}`);
  }
}
console.log(`exact failures: ${failures}/${ids.length}`);
await browser.close();
server.close();
