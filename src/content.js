/* clipmd — page -> clean Markdown, injected into the tab by background.js.
 *
 * Self-contained on purpose: chrome.scripting serialises this function and runs
 * it in the page, so it may not close over anything from this file.
 *
 * Strategy: pick the article container, walk it, skip noise subtrees
 * (nav/aside/footer/comments/hidden), and render block-by-block into Markdown
 * with absolute URLs.  The whole Markdown is written to the clipboard from
 * inside the page so navigator.clipboard.readText() sees exactly what we
 * return.
 */
globalThis.clipmdConvert = async function clipmdConvert() {
  'use strict';

  var doc = document;

  // ---------------------------------------------------------------- noise
  var NOISE_TAGS = {
    SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1, CANVAS: 1,
    IFRAME: 1, OBJECT: 1, EMBED: 1, FORM: 1, BUTTON: 1, INPUT: 1,
    SELECT: 1, TEXTAREA: 1, NAV: 1, FOOTER: 1, ASIDE: 1, DIALOG: 1,
    LINK: 1, META: 1, BASE: 1, TITLE: 1, HEAD: 1, MAP: 1, AUDIO: 1,
    VIDEO: 1, TRACK: 1, PARAM: 1, SOURCE: 1, COL: 1, COLGROUP: 1
  };
  // class / id / role tokens that mean "chrome, not content"
  var NOISE_RE = new RegExp(
    '(?:^|[\\s_\\-])(' +
    'comments?|commentlist|sidebar|sidenav|sitenav|navbar|nav|navigation|' +
    'menu|footer|masthead|breadcrumbs?|pagination|pager|share|sharing|' +
    'social|newsletter|subscribe|cookie|consent|advert|advertisement|adslot|' +
    'ads?|promo|sponsor|related|recommend|toolbar|banner|popup|modal|' +
    'overlay|skiplink|sr-only|visually-?hidden|hidden|toc' +
    ')(?:$|[\\s_\\-])', 'i');

  function isNoiseEl(el) {
    if (NOISE_TAGS[el.tagName]) return true;
    if (el.getAttribute('hidden') !== null) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    var st = el.getAttribute('style');
    if (st && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(st)) return true;
    var cn = el.className;
    var id = el.id;
    var role = el.getAttribute('role');
    if (typeof cn !== 'string') cn = '';
    if (cn || id || role) {
      if (NOISE_RE.test(cn + ' ' + id + ' ' + (role || ''))) return true;
    }
    return false;
  }

  // ----------------------------------------------------------------- urls
  function absUrl(u, allowData) {
    if (!u) return '';
    var s = String(u).trim();
    if (!s) return '';
    if (/^(#|mailto:|tel:|javascript:)/i.test(s)) return s;
    if (/^data:/i.test(s)) return allowData ? s : '';
    try {
      return new URL(s, doc.baseURI).href;
    } catch (e) {
      return s;
    }
  }

  function imgSrc(el) {
    var attrs = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy',
      'data-url', 'data-actualsrc', 'data-echo', 'data-original-src',
      'data-srcset', 'srcset', 'src'];
    for (var i = 0; i < attrs.length; i++) {
      var attr = attrs[i];
      var v = el.getAttribute(attr);
      if (!v) continue;
      v = String(v).trim();
      if (!v) continue;
      if (attr === 'srcset' || attr === 'data-srcset' || attr === 'data-srcset') {
        v = v.split(',')[0].trim().split(/\s+/)[0];
      }
      if (!v || /^data:/i.test(v)) continue;
      return absUrl(v, false);
    }
    return '';
  }

  function escText(s) {
    return String(s == null ? '' : s)
      .replace(/\\/g, '\\\\')
      .replace(/([[\]])/g, '\\$1')
      .replace(/\|/g, '\\|');
  }

  // -------------------------------------------------------------- inline
  function collapse(s) {
    return String(s == null ? '' : s).replace(/[ \t\r\n\f\v]+/g, ' ');
  }
  function trimCore(s) {
    return s.replace(/^\s+|\s+$/g, '');
  }

  function inlineChildren(el) {
    var out = '';
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) out += inlineNode(kids[i]);
    return out;
  }

  function inlineToMd(nodes) {
    var raw = '';
    for (var i = 0; i < nodes.length; i++) raw += inlineNode(nodes[i]);
    return trimCore(collapse(raw));
  }

  function marked(el, mark) {
    var raw = inlineChildren(el);
    var core = trimCore(collapse(raw));
    if (!core) return '';
    var lead = /^\s/.test(raw) ? ' ' : '';
    var trail = /\s$/.test(raw) ? ' ' : '';
    return lead + mark + core + mark + trail;
  }

  function linkMd(el) {
    var raw = inlineChildren(el);
    var core = trimCore(collapse(raw));
    if (!core) return '';
    var href = absUrl(el.getAttribute('href'), true);
    var lead = /^\s/.test(raw) ? ' ' : '';
    var trail = /\s$/.test(raw) ? ' ' : '';
    if (!href) return lead + core + trail;
    return lead + '[' + core + '](' + href + ')' + trail;
  }

  function inlineNode(n) {
    if (n.nodeType === 3) return collapse(n.nodeValue);
    if (n.nodeType !== 1) return '';
    var el = n;
    var tag = el.tagName;
    if (isNoiseEl(el)) return '';
    if (tag === 'BR') return ' ';
    if (tag === 'IMG') {
      var src = imgSrc(el);
      if (!src) return '';
      var alt = el.getAttribute('alt') || el.getAttribute('title') || '';
      return '![' + String(alt).replace(/\s+/g, ' ').trim() + '](' + src + ')';
    }
    if (tag === 'STRONG' || tag === 'B') return marked(el, '**');
    if (tag === 'EM' || tag === 'I') return marked(el, '*');
    if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') return marked(el, '~~');
    if (tag === 'CODE') {
      var t = trimCore(collapse(el.textContent || ''));
      if (!t) return '';
      var tick = t.indexOf('`') >= 0 ? '``' : '`';
      return tick + t + tick;
    }
    if (tag === 'A') return linkMd(el);
    if (tag === 'PICTURE') {
      var imgs = el.querySelectorAll('img');
      if (imgs.length) return inlineNode(imgs[0]);
      return '';
    }
    // everything else (span, sub, sup, mark, time, ...) is transparent
    return inlineChildren(el);
  }

  // --------------------------------------------------------------- blocks
  var HEADING = { H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6 };
  var BLOCK = {
    ADDRESS: 1, ARTICLE: 1, BLOCKQUOTE: 1, CENTER: 1, DD: 1, DETAILS: 1,
    DIR: 1, DIV: 1, DL: 1, DT: 1, FIELDSET: 1, FIGCAPTION: 1, FIGURE: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, HEADER: 1, HGROUP: 1, HR: 1,
    LEGEND: 1, LI: 1, MAIN: 1, OL: 1, P: 1, PRE: 1, SECTION: 1, SUMMARY: 1,
    TABLE: 1, UL: 1
  };

  function preMd(pre) {
    var code = pre.querySelector('code') || pre;
    var cls = (code.className || '') + ' ' + (pre.className || '');
    var lang = '';
    var m = /(?:^|\s)(?:language|lang|highlight-source)-([\w+#.\-]+)/.exec(cls);
    if (m) lang = m[1];
    if (!lang) lang = code.getAttribute('data-lang') || pre.getAttribute('data-lang') || '';
    var text = String(code.textContent || '');
    text = text.replace(/^\n+/, '').replace(/\s+$/, '');
    var fence = text.indexOf('```') >= 0 ? '~~~' : '```';
    return fence + String(lang).replace(/[^\w+#.\-]/g, '') + '\n' + text + '\n' + fence;
  }

  function tableMd(tbl) {
    var thead = tbl.querySelector('thead');
    var headerCells = null;
    if (thead) {
      var htr = thead.querySelector('tr');
      if (htr) headerCells = htr.children;
    }
    var bodyTrs = [];
    var tbody = tbl.querySelector('tbody');
    var scope = tbody || tbl;
    var all = scope.querySelectorAll('tr');
    for (var i = 0; i < all.length; i++) {
      var tr = all[i];
      if (thead && thead.contains(tr)) continue;
      if (tr.querySelector('th') && !tr.querySelector('td') && headerCells === null) {
        headerCells = tr.children;
        continue;
      }
      bodyTrs.push(tr);
    }
    if (!headerCells) {
      if (!bodyTrs.length) return '';
      headerCells = bodyTrs.shift().children;
    }
    if (!headerCells.length) return '';

    function cellsMd(cells) {
      var parts = [];
      for (var j = 0; j < cells.length; j++) {
        var cell = cells[j];
        var t = cell.tagName === 'TH' || cell.tagName === 'TD' ? inlineToMd(cell.childNodes) : inlineNode(cell);
        parts.push(t.replace(/\|/g, '\\|'));
      }
      return '| ' + parts.join(' | ') + ' |';
    }

    var lines = [cellsMd(headerCells)];
    var sep = [];
    for (var k = 0; k < headerCells.length; k++) sep.push('---');
    lines.push('| ' + sep.join(' | ') + ' |');
    for (var b = 0; b < bodyTrs.length; b++) {
      var cells = bodyTrs[b].children;
      var hasCell = false;
      for (var c = 0; c < cells.length; c++) {
        if (cells[c].tagName === 'TD' || cells[c].tagName === 'TH') { hasCell = true; break; }
      }
      if (hasCell) lines.push(cellsMd(cells));
    }
    return lines.join('\n');
  }

  function listMd(list, depth) {
    var ordered = list.tagName === 'OL';
    var lines = [];
    var n = 0;
    var items = list.children;
    for (var i = 0; i < items.length; i++) {
      var li = items[i];
      if (li.tagName !== 'LI' || isNoiseEl(li)) continue;
      var inlineNodes = [];
      var subs = [];
      var kids = li.childNodes;
      for (var j = 0; j < kids.length; j++) {
        var c = kids[j];
        if (c.nodeType === 1 && (c.tagName === 'UL' || c.tagName === 'OL')) {
          subs.push(c);
        } else if (c.nodeType === 1 && isNoiseEl(c)) {
          continue;
        } else {
          inlineNodes.push(c);
        }
      }
      var text = inlineToMd(inlineNodes);
      var bullet = ordered && depth === 0 ? String(++n) + '.' : '-';
      lines.push(new Array(depth + 1).join('  ') + bullet + (text ? ' ' + text : ''));
      for (var s = 0; s < subs.length; s++) {
        var sub = listMd(subs[s], depth + 1);
        if (sub) lines.push(sub);
      }
    }
    return lines.join('\n');
  }

  function quoteMd(el) {
    var inner = [];
    renderBlocks(el, inner);
    var text = inner.join('\n\n');
    if (!text) return '';
    var lines = text.split('\n');
    for (var i = 0; i < lines.length; i++) lines[i] = lines[i] ? '> ' + lines[i] : '>';
    return lines.join('\n');
  }

  function renderBlocks(parent, out) {
    var inline = [];
    function flush() {
      if (!inline.length) return;
      var md = inlineToMd(inline);
      inline = [];
      if (md) out.push(md);
    }
    var kids = parent.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var node = kids[i];
      if (node.nodeType === 3) {
        if (node.nodeValue && /\S/.test(node.nodeValue)) inline.push(node);
        continue;
      }
      if (node.nodeType !== 1) continue;
      var el = node;
      if (isNoiseEl(el)) continue;
      var tag = el.tagName;
      if (HEADING[tag]) {
        flush();
        var h = inlineToMd(el.childNodes);
        if (h) out.push(new Array(HEADING[tag] + 1).join('#') + ' ' + h);
        continue;
      }
      if (tag === 'P') {
        flush();
        var p = inlineToMd(el.childNodes);
        if (p) out.push(p);
        continue;
      }
      if (tag === 'PRE') {
        flush();
        var code = preMd(el);
        if (code) out.push(code);
        continue;
      }
      if (tag === 'TABLE') {
        flush();
        var tb = tableMd(el);
        if (tb) out.push(tb);
        continue;
      }
      if (tag === 'UL' || tag === 'OL') {
        flush();
        var list = listMd(el, 0);
        if (list) out.push(list);
        continue;
      }
      if (tag === 'BLOCKQUOTE') {
        flush();
        var q = quoteMd(el);
        if (q) out.push(q);
        continue;
      }
      if (tag === 'HR') {
        flush();
        continue; // a rule carries no content; skipping keeps output clean
      }
      if (tag === 'BR') {
        inline.push(el);
        continue;
      }
      if (BLOCK[tag]) {
        flush();
        renderBlocks(el, out);
        continue;
      }
      inline.push(el);
    }
    flush();
  }

  // ----------------------------------------------------------------- root
  function textLen(el) {
    return (el.textContent || '').length;
  }

  function bestOf(list) {
    var best = null;
    var bestLen = -1;
    for (var i = 0; i < list.length; i++) {
      var len = textLen(list[i]);
      if (len > bestLen) { bestLen = len; best = list[i]; }
    }
    return best;
  }

  function pickRoot() {
    var articles = doc.querySelectorAll('article');
    if (articles.length) {
      var art = bestOf(articles);
      if (art && textLen(art) > 120) return art;
    }
    var roles = doc.querySelectorAll('[role="main"], main');
    var role = bestOf(roles);
    if (role && textLen(role) > 120) return role;
    var content = doc.querySelectorAll(
      '#content, .post-content, .article-content, .entry-content, ' +
      '.markdown-body, .prose, #main, .post, .article'
    );
    var c = bestOf(content);
    if (c && textLen(c) > 120) return c;
    return doc.body || doc.documentElement;
  }

  var root = null;
  try {
    var sel = window.getSelection ? window.getSelection() : null;
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed && String(sel).trim()) {
      var holder = doc.createElement('div');
      holder.appendChild(sel.getRangeAt(0).cloneContents());
      root = holder;
    }
  } catch (e) { /* fall through to whole page */ }
  if (!root) {
    try { root = pickRoot(); } catch (e) { root = doc.body; }
  }

  var blocks = [];
  renderBlocks(root, blocks);
  var md = blocks.join('\n\n').trim();
  md += '\n';

  // ------------------------------------------------------------ clipboard
  var copied = false;
  try {
    await navigator.clipboard.writeText(md);
    copied = true;
  } catch (e) { copied = false; }
  if (!copied) {
    try {
      var ta = doc.createElement('textarea');
      ta.value = md;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
      (doc.body || doc.documentElement).appendChild(ta);
      ta.select();
      try { doc.execCommand('copy'); } catch (e2) { /* ignore */ }
      ta.parentNode.removeChild(ta);
    } catch (e3) { /* ignore */ }
  }

  return md;
};
