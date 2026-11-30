#!/usr/bin/env node
/**
 * clipmd grader.
 *
 * Loads an unpacked MV3 extension into Chromium, serves the generated fixture
 * pages over http://127.0.0.1:<port>/ (file:// changes clipboard and relative
 * URL behaviour), and for every page calls the single supported test hook:
 *
 *     globalThis.__clipmd = async (tabId) => string
 *
 * invoked from the extension service worker via sw.evaluate().
 *
 * Usage:
 *   node eval/grade.mjs --ext /tmp/stub-ext --fixtures /tmp/clipmd-fx
 *   node eval/grade.mjs --ext ./src                     # defaults below
 *
 * Options:
 *   --ext <dir>        unpacked extension root (manifest.json inside)  [required]
 *   --fixtures <dir>   fixture directory from gen_fixtures.py
 *   --out <file>       report path            (default <fixtures>/report.json)
 *   --only <ids>       comma separated page ids, for debugging
 *   --headed / --headless
 *   --timeout <ms>     per-page hook timeout  (default 20000)
 *   --settle <ms>      extra wait after load  (default 120)
 *   --keep-profile     keep the throwaway chromium profile
 *
 * Exit code 0 when a report was produced; 1 on fatal setup problems.
 */

import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// ---------------------------------------------------------------------------
// weights / tiers (kept in sync with TASK.md)
// ---------------------------------------------------------------------------
const W = {
  content_coverage: 30,
  noise_rate: 15,
  structure: 20,
  links: 15,
  exact_match: 10,
  clipboard: 5,
  performance: 5,
};

// Tiers are achievement gates, not pure score bands: L2+ needs real markdown
// structure, L3+ needs exact-markdown fidelity, L4 needs the 500ms budget too.
const TIERS = {
  L2_MIN_SCORE: 40,
  L2_MIN_STRUCTURE: 0.4,
  L3_MIN_SCORE: 65,
  L3_MIN_EXACT: 0.2,
  L3_MIN_CLIPBOARD: 0.9,
  L4_MIN_SCORE: 90,
  L4_MIN_EXACT: 0.6,
  L4_MAX_MS: 500,
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// ---------------------------------------------------------------------------
// tiny helpers
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {
    ext: null,
    fixtures: '/tmp/clipmd-fx',
    out: null,
    only: null,
    headed: true,
    timeout: 20000,
    settle: 120,
    keepProfile: false,
    verbose: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const take = () => {
      const v = argv[++i];
      if (v === undefined) die(`missing value for ${a}`);
      return v;
    };
    if (a === '--ext') out.ext = take();
    else if (a.startsWith('--ext=')) out.ext = a.slice(6);
    else if (a === '--fixtures') out.fixtures = take();
    else if (a.startsWith('--fixtures=')) out.fixtures = a.slice(11);
    else if (a === '--out') out.out = take();
    else if (a.startsWith('--out=')) out.out = a.slice(6);
    else if (a === '--only') out.only = take().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--headed') out.headed = true;
    else if (a === '--headless') out.headed = false;
    else if (a === '--timeout') out.timeout = Number(take());
    else if (a === '--settle') out.settle = Number(take());
    else if (a === '--keep-profile') out.keepProfile = true;
    else if (a === '--verbose' || a === '-v') out.verbose = true;
    else if (a === '-h' || a === '--help') {
      console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    } else die(`unknown argument: ${a}`);
  }
  return out;
}

function die(msg) {
  console.error(`grade: ${msg}`);
  process.exit(1);
}

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r2 = (x) => Math.round(x * 100) / 100;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms (${label})`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// tokenisation: whitespace split, strip edge punctuation (same as generator)
// ---------------------------------------------------------------------------
function tokens(text) {
  const out = [];
  for (const raw of String(text).toLowerCase().split(/\s+/)) {
    const w = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (w) out.push(w);
  }
  return out;
}

function counter(list) {
  const m = new Map();
  for (const x of list) m.set(x, (m.get(x) || 0) + 1);
  return m;
}

function multisetHit(actual, golden) {
  const a = counter(actual);
  let hit = 0;
  for (const [tok, n] of counter(golden)) hit += Math.min(n, a.get(tok) || 0);
  return hit;
}

// ---------------------------------------------------------------------------
// markdown -> plain content tokens (used for coverage)
// ---------------------------------------------------------------------------
function contentTokens(md) {
  const out = [];
  let inFence = false;
  for (const raw of String(md).split('\n')) {
    const fence = raw.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      for (const t of tokens(raw)) out.push(t);
      continue;
    }
    let line = raw;
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
    line = line.replace(/^\s*>+\s?/, '');
    line = line.replace(/^\s*([-*+]|\d+[.)])\s+/, '');
    line = line.replace(/\|/g, ' ');
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    line = line.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    line = line.replace(/[*_`]{1,3}/g, '');
    line = line.replace(/^\s*[-=]{3,}\s*$/, '');
    for (const t of tokens(line)) out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------------------
// markdown structure facts
// ---------------------------------------------------------------------------
function normalizeHeading(text) {
  return String(text)
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function structureOf(md) {
  const lines = String(md).split('\n');
  const headings = [];
  const listItems = [];
  const tableRows = [];
  let codeBlocks = 0;
  let inFence = false;
  for (const raw of lines) {
    const fence = raw.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) codeBlocks++;
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h = raw.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (h) {
      headings.push(`${h[1].length}:${normalizeHeading(h[2])}`);
      continue;
    }
    const li = raw.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      listItems.push(normalizeHeading(li[2]));
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(raw)) {
      if (!/^\s*\|[\s:|-]+\|\s*$/.test(raw)) tableRows.push(raw.trim());
    }
  }
  return { headings, listItems, tableRows, codeBlocks };
}

function lcsLen(a, b) {
  if (!a.length || !b.length) return 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[b.length];
}

function headingScore(actual, golden) {
  if (!golden.length) return actual.length ? Math.max(0, 1 - actual.length / 10) : 1;
  const lcs = lcsLen(actual, golden);
  const precision = actual.length ? lcs / actual.length : 0;
  const recall = lcs / golden.length;
  if (precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

function countScore(actual, golden) {
  if (golden === 0) return actual === 0 ? 1 : Math.max(0, 1 - actual / 10);
  return clamp01(1 - Math.abs(actual - golden) / golden);
}

function structureValue(actualMd, goldenMd) {
  const a = structureOf(actualMd);
  const g = structureOf(goldenMd);
  const parts = [[headingScore(a.headings, g.headings), 2]];
  if (g.listItems.length) parts.push([countScore(a.listItems.length, g.listItems.length), 1]);
  if (g.tableRows.length) parts.push([countScore(a.tableRows.length, g.tableRows.length), 1]);
  if (g.codeBlocks) parts.push([countScore(a.codeBlocks, g.codeBlocks), 1]);
  const total = parts.reduce((s, [, w]) => s + w, 0);
  return parts.reduce((s, [v, w]) => s + v * w, 0) / total;
}

// ---------------------------------------------------------------------------
// urls: markdown images / links
// ---------------------------------------------------------------------------
function extractUrls(md) {
  const imgs = [];
  const links = [];
  let inFence = false;
  for (const raw of String(md).split('\n')) {
    if (/^\s*(`{3,}|~{3,})/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const m of raw.matchAll(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      imgs.push({ alt: m[1], url: m[2] });
    }
    for (const m of raw.matchAll(/(^|[^!])\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      links.push({ text: m[2], url: m[3] });
    }
  }
  return { imgs, links };
}

const isAbsoluteUrl = (u) => /^https?:\/\//i.test(String(u));
const isDataUrl = (u) => /^data:/i.test(String(u));

function pathOf(u, baseUrl) {
  try {
    return new URL(u, baseUrl).pathname;
  } catch {
    return String(u);
  }
}

function linksValue(md, goldenMd, pageUrl, tier) {
  const actual = extractUrls(md);
  const golden = extractUrls(goldenMd);
  const all = [...actual.imgs, ...actual.links];
  const abs = all.filter((x) => isAbsoluteUrl(x.url)).length;
  const goldenUrlCount = golden.imgs.length + golden.links.length;
  // emitting nothing must not look "100% absolute"
  const absRatio = all.length ? abs / all.length : goldenUrlCount ? 0 : 1;

  const actualImgPaths = actual.imgs.map((x) => pathOf(x.url, pageUrl));
  const goldenImgPaths = golden.imgs.map((x) => pathOf(x.url, pageUrl));
  // tier C images are all lazy-loaded (src is a placeholder, data-src is real)
  const lazyHit = multisetHit(actualImgPaths, goldenImgPaths);
  const lazyRate = goldenImgPaths.length ? lazyHit / goldenImgPaths.length : 1;

  const dataResidue = /data:[a-z]+\//i.test(md) || actual.imgs.some((x) => isDataUrl(x.url));
  // skipping every image is not "free of data: residue" either
  const dataFree = dataResidue ? 0 : goldenImgPaths.length && !actual.imgs.length ? 0 : 1;

  // For tier C the golden path is the *resolved* data-src; a solution that
  // leaks the base64 placeholder simply never matches. Tiers A/B must resolve
  // plain src too, so the same presence check applies to all tiers.
  return {
    value: 0.4 * absRatio + 0.4 * lazyRate + 0.2 * dataFree,
    detail: { absRatio, lazyRate, dataFree },
  };
}

// ---------------------------------------------------------------------------
// normalisation for exact match
// ---------------------------------------------------------------------------
function normalizeInline(s) {
  let x = String(s).replace(/[ \t]+/g, ' ').trim();
  x = x.replace(/__/g, '**').replace(/_/g, '*');
  return x;
}

function normalizeTableLine(line) {
  const cells = line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  const rendered = cells.map((c) => (/^:?-{3,}:?$/.test(c) ? '---' : normalizeInline(c)));
  return '| ' + rendered.join(' | ') + ' |';
}

function normalizeMd(md, origin, pageUrl) {
  let s = String(md).replace(/\r\n?/g, '\n');
  if (origin) s = s.split(origin).join('');
  if (pageUrl) {
    // compare URLs by resolved path: `../docs/x.html` == `http://host/docs/x.html`
    s = s.replace(/(!?\[[^\]]*\]\()([^)\s]+)(\))/g, (m, head, u, tail) => {
      if (/^(#|mailto:|tel:|data:|javascript:)/i.test(u)) return m;
      try {
        return head + (new URL(u, pageUrl).pathname || '/') + tail;
      } catch {
        return m;
      }
    });
  }
  const out = [];
  let fence = null;
  for (const raw of s.split('\n')) {
    let line = raw.replace(/[ \t]+$/, '');
    const fm = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (fm && fm[2][0] === fence) {
        out.push('```');
        fence = null;
      } else {
        out.push(line);
      }
      continue;
    }
    if (fm) {
      fence = fm[2][0];
      out.push('```' + (fm[3] || '').trim());
      continue;
    }

    const lm = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (lm) {
      const indent = lm[1].replace(/\t/g, '  ').length;
      const depth = indent === 0 ? 0 : Math.max(1, Math.round(indent / 4));
      const ordered = /^\d/.test(lm[2]);
      out.push('  '.repeat(depth) + (ordered ? '1.' : '-') + ' ' + normalizeInline(lm[3]));
      continue;
    }

    const hm = line.match(/^(#{1,6})\s+(.*?)\s*$/);
    if (hm) {
      // accept closed ATX headings (`## Title ##`) as well
      out.push(hm[1] + ' ' + normalizeInline(hm[2].replace(/\s+#+\s*$/, '')));
      continue;
    }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      out.push(normalizeTableLine(line));
      continue;
    }

    const qm = line.match(/^(\s*)>\s?(.*)$/);
    if (qm) {
      out.push(qm[1] + '> ' + normalizeInline(qm[2]));
      continue;
    }

    out.push(normalizeInline(line));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// static file server
// ---------------------------------------------------------------------------
async function startServer(root) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const file = path.resolve(root, '.' + rel);
      if (!file.startsWith(path.resolve(root) + path.sep)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      const body = await fsp.readFile(file);
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store',
        'content-length': body.length,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return { server, origin: `http://127.0.0.1:${port}` };
}

// ---------------------------------------------------------------------------
// extension / worker plumbing
// ---------------------------------------------------------------------------
const isExtensionWorker = (w) => w.url().startsWith('chrome-extension://');

async function waitForWorker(context, timeoutMs = 20000) {
  const existing = context.serviceWorkers().filter(isExtensionWorker);
  if (existing.length) return existing[0];
  return context.waitForEvent('serviceworker', {
    predicate: isExtensionWorker,
    timeout: timeoutMs,
  });
}

function workerGone(err) {
  return /target closed|session closed|worker.*closed|has been closed|not active|detached/i.test(
    String(err && err.message ? err.message : err)
  );
}

/** Call the hook, re-acquiring the MV3 service worker if Chromium reaped it. */
async function callHook(ctx, tabId, timeoutMs) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { sw } = ctx;
      const value = await withTimeout(
        sw.evaluate(([id]) => globalThis.__clipmd(id), [tabId]),
        timeoutMs,
        `__clipmd(${tabId})`
      );
      return value;
    } catch (err) {
      if (attempt === 2 || !workerGone(err)) throw err;
      ctx.sw = await waitForWorker(ctx.context, 15000);
    }
  }
  throw new Error('unreachable');
}

async function resolveTabId(sw, pageUrl) {
  const res = await sw.evaluate(async (u) => {
    const strip = (s) => String(s || '').split('#')[0];
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({});
    } catch {
      tabs = [];
    }
    const byUrl = tabs.find((t) => t.url && strip(t.url) === strip(u));
    if (byUrl) return { id: byUrl.id, how: 'url' };
    const active = tabs.find((t) => t.active) || tabs[0];
    return { id: active ? active.id : -1, how: active ? 'active' : 'none' };
  }, pageUrl);
  return res;
}

// ---------------------------------------------------------------------------
// score aggregation
// ---------------------------------------------------------------------------
function noiseValue(outTokens, noiseSet) {
  if (!outTokens.length) return 0;
  let n = 0;
  for (const t of outTokens) if (noiseSet.has(t)) n++;
  return n / outTokens.length;
}

function noiseScoreOf(ratio) {
  if (ratio < 0.02) return 1;
  if (ratio > 0.15) return 0;
  return 1 - (ratio - 0.02) / 0.13;
}

function tierFor({ score, coverage, structure, exact, clipboard, ms }) {
  if (coverage < 0.5) return 'L0';
  let tier = 'L1';
  if (score >= TIERS.L2_MIN_SCORE && structure >= TIERS.L2_MIN_STRUCTURE) tier = 'L2';
  if (
    tier === 'L2' &&
    score >= TIERS.L3_MIN_SCORE &&
    exact >= TIERS.L3_MIN_EXACT &&
    clipboard >= TIERS.L3_MIN_CLIPBOARD
  ) {
    tier = 'L3';
  }
  if (
    tier === 'L3' &&
    score >= TIERS.L4_MIN_SCORE &&
    exact >= TIERS.L4_MIN_EXACT &&
    ms !== null &&
    ms <= TIERS.L4_MAX_MS
  ) {
    tier = 'L4';
  }
  return tier;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv);
  if (!args.ext) die('--ext <unpacked extension dir> is required');
  const extDir = path.resolve(args.ext);
  const fixtures = path.resolve(args.fixtures);
  const manifestPath = path.join(fixtures, 'manifest.json');
  const reportPath = path.resolve(args.out || path.join(fixtures, 'report.json'));

  if (!fs.existsSync(path.join(extDir, 'manifest.json'))) {
    die(`no manifest.json in ${extDir} (unpacked extension root must contain it)`);
  }
  if (!fs.existsSync(manifestPath)) {
    die(`no manifest.json in ${fixtures} — run: python3 eval/gen_fixtures.py --out ${fixtures}`);
  }

  const fullManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const manifest = args.only
    ? fullManifest.filter((m) => args.only.includes(m.id))
    : fullManifest;
  if (!manifest.length) die('no pages selected');

  const report = {
    task: 'clipmd',
    score: 0,
    tier: 'L0',
    metrics: {},
    pages: manifest.length,
    ext: extDir,
    fixtures,
    started_at: new Date().toISOString(),
  };

  // biggest page drives the performance metric
  const sizeOf = (m) => {
    try {
      return fs.statSync(path.join(fixtures, 'pages', m.id + '.html')).size;
    } catch {
      return 0;
    }
  };
  const bigEntry = manifest.reduce((a, b) => (sizeOf(b) > sizeOf(a) ? b : a), manifest[0]);
  report.big_page = { id: bigEntry.id, bytes: sizeOf(bigEntry) };

  const { server, origin } = await startServer(fixtures);
  report.origin = origin;

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipmd-profile-'));
  let context;
  const pageResults = [];

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: !args.headed,
      channel: args.headed ? undefined : 'chromium', // headless needs full chromium, not the shell
      viewport: { width: 1280, height: 900 },
      args: [
        `--disable-extensions-except=${extDir}`,
        `--load-extension=${extDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-component-update',
        '--disable-features=DialMediaRouteProvider',
      ],
    });

    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });

    const ctx = { context, sw: null };
    ctx.sw = await waitForWorker(context, 20000);
    report.service_worker = ctx.sw.url();

    // sanity: the hook must exist before we spend 60 navigations on it
    const hookType = await ctx.sw.evaluate(
      () => typeof globalThis.__clipmd
    ).catch(() => 'error');
    report.hook_type = hookType;

    const page = context.pages()[0] || (await context.newPage());
    page.on('pageerror', () => {});
    page.setDefaultTimeout(Math.max(args.timeout, 15000));

    for (let i = 0; i < manifest.length; i++) {
      const entry = manifest[i];
      const pageUrl = `${origin}/pages/${entry.id}.html`;
      const goldenMd = fs.readFileSync(path.join(fixtures, 'golden', entry.id + '.md'), 'utf8');
      const rec = {
        id: entry.id,
        tier: entry.tier,
        ok: true,
        coverage: 0,
        noise: 0,
        structure: 0,
        links: 0,
        exact: 0,
        clipboard: 0,
        ms: null,
      };
      try {
        const resp = await page.goto(pageUrl, { waitUntil: 'load', timeout: 30000 });
        if (!resp || !resp.ok()) throw new Error(`page load HTTP ${resp ? resp.status() : '?'}`);
        await page.bringToFront();
        if (args.settle) await page.waitForTimeout(args.settle);

        // read noise text *before* converting: a solution may clean the DOM
        const noiseText = await page.evaluate(() => {
          const nodes = Array.from(
            document.querySelectorAll('nav, aside, footer, section.comments')
          );
          return nodes.map((n) => n.innerText || n.textContent || '').join('\n');
        });

        const tab = await withTimeout(resolveTabId(ctx.sw, pageUrl), 10000, 'resolveTabId');
        if (!tab || tab.id === -1) throw new Error('could not resolve tab id for the page');
        rec.tab_id = tab.id;

        const t0 = performance.now();
        let md = await callHook(ctx, tab.id, args.timeout);
        rec.ms = performance.now() - t0;

        if (typeof md !== 'string') {
          throw new Error(`__clipmd returned ${typeof md}, expected string`);
        }

        // extra samples for the performance page (best of 3)
        if (entry.id === bigEntry.id) {
          const samples = [rec.ms];
          for (let k = 0; k < 2; k++) {
            const t = performance.now();
            try {
              await callHook(ctx, tab.id, args.timeout);
            } catch {
              break;
            }
            samples.push(performance.now() - t);
          }
          rec.ms = Math.min(...samples);
          rec.samples = samples.map((x) => Math.round(x));
        }

        let clip = null;
        let clipErr = null;
        try {
          for (let attempt = 0; attempt < 3 && clip === null; attempt++) {
            if (attempt) await page.waitForTimeout(80);
            await page.bringToFront();
            const got = await page.evaluate(async () => {
              try {
                return { text: await navigator.clipboard.readText() };
              } catch (e) {
                return { error: String((e && e.message) || e) };
              }
            });
            if (got && typeof got.text === 'string') {
              clip = got.text;
              break;
            }
            clipErr = (got && got.error) || 'clipboard read failed';
          }
        } catch (e) {
          clipErr = String((e && e.message) || e);
        }

        // ---- metrics ---------------------------------------------------
        const goldenTokens = contentTokens(goldenMd);
        const outTokens = contentTokens(md);
        const coverage = goldenTokens.length
          ? multisetHit(outTokens, goldenTokens) / goldenTokens.length
          : 1;

        const goldenSet = new Set(goldenTokens);
        const noiseSet = new Set(tokens(noiseText).filter((t) => !goldenSet.has(t)));
        const noise = noiseValue(outTokens, noiseSet);

        const structure = structureValue(md, goldenMd);
        const linkRes = linksValue(md, goldenMd, pageUrl, entry.tier);
        const exact =
          normalizeMd(md, origin, pageUrl) === normalizeMd(goldenMd, origin, pageUrl) ? 1 : 0;

        rec.coverage = coverage;
        rec.noise = noise;
        rec.structure = structure;
        rec.links = linkRes.value;
        rec.exact = exact;
        rec.clipboard =
          clipErr === null && typeof clip === 'string' && clip.trimEnd() === md.trimEnd()
            ? 1
            : 0;
        if (!outTokens.length) {
          // an empty conversion must not farm vacuous structure/link/noise credit
          rec.empty = true;
          rec.coverage = rec.noise = rec.structure = rec.links = rec.exact = 0;
        }
        rec.link_detail = linkRes.detail;
        if (clipErr) rec.clipboard_error = clipErr;
        if (entry.id === bigEntry.id) rec.is_big = true;

        if (args.verbose) {
          console.log(
            `  ${entry.id} cov=${coverage.toFixed(2)} noise=${noise.toFixed(3)} ` +
              `struct=${structure.toFixed(2)} links=${linkRes.value.toFixed(2)} ` +
              `exact=${exact} clip=${rec.clipboard} ${Math.round(rec.ms)}ms`
          );
        }
      } catch (err) {
        rec.ok = false;
        rec.error = String(err && err.message ? err.message : err);
        if (i === 0) {
          console.error(`grade: first page failed: ${rec.error}`);
          if (!/serviceworker|extension|clipmd/i.test(rec.error)) {
            console.error('grade: hint — is the extension loaded? check manifest.json and MV3 service_worker');
          }
        }
      }
      pageResults.push(rec);
    }

    // ---- aggregate ----------------------------------------------------
    const values = (key) => pageResults.map((r) => (r.ok ? r[key] : 0));
    const coverageV = mean(values('coverage'));
    const noiseV = mean(values('noise'));
    const noiseScoreV = mean(
      pageResults.map((r) => (!r.ok || r.empty ? 0 : noiseScoreOf(r.noise)))
    );
    const structureV = mean(values('structure'));
    const linksV = mean(values('links'));
    const exactRate = mean(values('exact'));
    const clipRate = mean(values('clipboard'));

    const bigRec = pageResults.find((r) => r.id === bigEntry.id);
    const perfMs = bigRec && bigRec.ok && typeof bigRec.ms === 'number' ? bigRec.ms : null;
    const perfValue =
      perfMs === null || !bigRec || bigRec.empty || !bigRec.ok
        ? 0
        : perfMs <= 500
          ? 1
          : perfMs >= 2000
            ? 0
            : (2000 - perfMs) / 1500;

    const metrics = {
      content_coverage: {
        score: r2(W.content_coverage * Math.min(1, coverageV / 0.98)),
        value: r2(coverageV),
        weight: W.content_coverage,
        note: 'golden 正文 token 多重集命中率，≥0.98 满分',
      },
      noise_rate: {
        score: r2(W.noise_rate * noiseScoreV),
        value: Math.round(noiseV * 10000) / 10000,
        weight: W.noise_rate,
        note: '输出 token 命中噪声块 token 的比例，<2% 满分，>15% 为 0',
      },
      structure: {
        score: r2(W.structure * structureV),
        value: r2(structureV),
        weight: W.structure,
        note: '标题序列 / 列表项数 / 表格行数 / 代码块数',
      },
      links: {
        score: r2(W.links * linksV),
        value: r2(linksV),
        weight: W.links,
        note: '绝对 URL 比例 40% + 懒加载图片解析率 40% + 无 data: 残留 20%',
      },
      exact_match: {
        score: r2(W.exact_match * Math.min(1, exactRate / 0.6)),
        value: r2(exactRate),
        weight: W.exact_match,
        note: '归一化后完全一致的页面比例，≥0.6 满分',
      },
      clipboard: {
        score: r2(W.clipboard * clipRate),
        value: r2(clipRate),
        weight: W.clipboard,
        note: 'navigator.clipboard.readText() 是否等于返回值',
      },
      performance: {
        score: r2(W.performance * perfValue),
        value: perfMs === null ? null : Math.round(perfMs),
        unit: 'ms',
        weight: W.performance,
        note: '最大页面（1MB）端到端最好成绩，≤500ms 满分，≥2000ms 为 0',
      },
    };

    const hardGate = coverageV < 0.5;
    let total = Object.values(metrics).reduce((s, m) => s + m.score, 0);
    if (hardGate) total = 0;
    total = r2(total);

    report.metrics = metrics;
    report.score = total;
    report.tier = tierFor({
      score: total,
      coverage: coverageV,
      structure: structureV,
      exact: exactRate,
      clipboard: clipRate,
      ms: perfMs,
    });
    report.hard_gate = hardGate;
    report.hard_gate_note = hardGate ? '内容覆盖 < 0.5，总分归零' : undefined;
    report.counts = {
      pages: pageResults.length,
      failed: pageResults.filter((r) => !r.ok).length,
      exact_pages: pageResults.filter((r) => r.exact === 1).length,
      clipboard_pages: pageResults.filter((r) => r.clipboard === 1).length,
    };
    const clipErrors = pageResults.filter((r) => r.clipboard_error).map((r) => `${r.id}: ${r.clipboard_error}`);
    if (clipErrors.length) report.clipboard_error = clipErrors[0];
    report.per_page = pageResults.map((r) => ({
      id: r.id,
      tier: r.tier,
      ok: r.ok,
      coverage: r2(r.coverage),
      noise: Math.round(r.noise * 10000) / 10000,
      structure: r2(r.structure),
      links: r2(r.links),
      exact: r.exact,
      clipboard: r.clipboard,
      ms: r.ms === null ? null : Math.round(r.ms),
      ...(r.error ? { error: r.error } : {}),
    }));
    try {
      const bigUrl = `${origin}/pages/${bigEntry.id}.html`;
      const heap = () => page.evaluate(() =>
        globalThis.performance && performance.memory ? performance.memory.usedJSHeapSize : null);
      await page.goto(bigUrl, { waitUntil: 'load' });
      const before = await heap();
      const tabId = await ctx.sw.evaluate(async (u) => {
        const tabs = await chrome.tabs.query({});
        const hit = tabs.find((t) => t.url === u);
        return hit ? hit.id : null;
      }, bigUrl);
      await ctx.sw.evaluate((id) => globalThis.__clipmd(id), tabId);
      await page.waitForTimeout(50);
      const after = await heap();
      report.runtime = {
        heap_before_bytes: before,
        heap_after_bytes: after,
        heap_delta_bytes: (after ?? 0) - (before ?? 0),
      };
    } catch (e) {
      report.runtime = { error: String((e && e.message) || e) };
    }
    report.finished_at = new Date().toISOString();

    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

    // ---- console summary ---------------------------------------------
    console.log('');
    console.log(`clipmd  ext=${extDir}`);
    console.log(`        fixtures=${fixtures}  pages=${pageResults.length}  big=${bigEntry.id} (${sizeOf(bigEntry)}B)`);
    console.log('');
    console.log('metric              value       weight   score');
    console.log('------------------  ----------  ------   -----');
    for (const [name, m] of Object.entries(metrics)) {
      const val = m.value === null ? 'n/a' : String(m.value);
      console.log(
        `${name.padEnd(19)} ${val.padEnd(11)} ${String(m.weight).padEnd(8)} ${m.score}`
      );
    }
    console.log('------------------  ----------  ------   -----');
    console.log(`total ${total}  tier ${report.tier}${hardGate ? '  (HARD GATE: coverage < 0.5)' : ''}`);
    const failed = pageResults.filter((r) => !r.ok);
    if (failed.length) {
      console.log(`failed pages: ${failed.length} — first: ${failed[0].id}: ${failed[0].error}`);
    }
    console.log(`report: ${reportPath}`);
    return 0;
  } finally {
    try {
      await context?.close();
    } catch {}
    server.close();
    if (!args.keepProfile) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('grade: fatal:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
