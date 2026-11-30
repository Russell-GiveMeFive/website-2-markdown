#!/usr/bin/env python3
"""clipmd fixture generator.

Same-source generation: every page is built from one JSON model.
  * ``blocks``  -> the article HTML  (and the golden Markdown)
  * ``noise``   -> nav / aside / comments / footer decoration (HTML only)

The golden Markdown is derived *only* from ``blocks``, so the answer is
correct by construction and never needs hand annotation.

Usage:
    python3 eval/gen_fixtures.py --out /tmp/clipmd-fx [--seed 20261130]

Output:
    <out>/pages/<id>.html     60 pages
    <out>/golden/<id>.md      golden Markdown, body only
    <out>/img/<id>_<n>.png    1x1 placeholder images referenced by the pages
    <out>/manifest.json       [{"id","tier","title"}]
"""

import argparse
import html
import json
import os
import random
import shutil
import sys

# --------------------------------------------------------------------------
# vocabulary
# --------------------------------------------------------------------------
# Body and noise vocabularies are deliberately disjoint (asserted below), so a
# token found in a noise block really is noise and the noise-rate metric is
# meaningful without any stop-word guesswork.
NOUNS = [
    "buffer", "kernel", "pipeline", "shard", "cluster", "vector", "tensor",
    "encoder", "decoder", "gradient", "latency", "throughput", "protocol",
    "socket", "worker", "queue", "cache", "index", "schema", "module",
    "runtime", "compiler", "session", "payload", "frame", "pixel", "glyph",
    "stream", "chunk", "signal", "packet", "ledger", "segment", "replica",
    "quota", "budget", "cursor", "digest", "anchor", "lattice", "orbit",
    "prism", "vault", "bridge", "channel", "marker", "sample", "batch",
    "epoch", "weight", "bias", "layer", "feature", "label", "metric",
    "baseline", "figure", "dataset", "accuracy", "robustness", "overhead",
    "footprint", "tradeoff", "constraint", "allocation", "scheduling",
    "priority", "observer", "handler", "callback", "promise", "request",
    "response", "header", "cookie", "document", "element", "selector",
    "browser", "client", "server", "storage", "memory", "compute", "render",
    "texture", "material", "shadow", "camera", "scene", "vertex", "shader",
    "atlas", "sprite", "oracle", "monitor", "beacon", "probe", "relay",
]
ADJS = [
    "sparse", "dense", "stable", "volatile", "portable", "fragile", "compact",
    "verbose", "lazy", "eager", "shallow", "deep", "linear", "recursive",
    "atomic", "deterministic", "adaptive", "robust", "precise", "coarse",
    "subtle", "narrow", "broad", "modest", "steep", "flat", "warm", "cold",
    "silent", "cheap", "costly", "durable", "transient", "persistent",
    "elastic", "rigid", "hollow", "sturdy", "faint", "crisp",
]
VERBS = [
    "measure", "estimate", "reduce", "expand", "encode", "decode", "merge",
    "split", "trace", "probe", "flush", "retain", "evict", "schedule", "route",
    "batch", "sample", "align", "prune", "tune", "seed", "pack", "unpack",
    "scan", "poll", "commit", "replay", "mirror", "throttle", "drain",
    "refill", "stitch", "fold", "unroll", "skip", "advance", "release",
]
VERBS3 = [
    "measures", "estimates", "reduces", "expands", "encodes", "decodes",
    "merges", "splits", "traces", "probes", "flushes", "retains", "evicts",
    "schedules", "routes", "batches", "samples", "aligns", "prunes", "tunes",
    "seeds", "packs", "scans", "polls", "commits", "replays", "mirrors",
    "throttles", "drains", "refills", "stitches", "folds", "unrolls", "skips",
    "advances", "releases",
]
ADVS = [
    "quietly", "briefly", "tightly", "loosely", "evenly", "abruptly",
    "steadily", "sparsely", "rarely", "often", "mostly", "partly",
]
FUNC = [
    "the", "a", "an", "of", "and", "to", "in", "is", "that", "for", "with",
    "on", "as", "by", "it", "this", "we", "be", "are", "from", "at", "or",
    "not", "but", "can", "when", "which", "more", "than", "also", "such",
    "these", "each", "every", "while", "if", "so", "into", "over", "under",
    "across", "before", "after", "between", "both", "only", "very", "then",
    "there", "their", "its", "our", "you", "they", "was", "were", "has",
    "have", "had", "will", "would", "may", "might", "should", "than",
]

SENTENCES = [
    "the {adj} {noun} {verb3} the {noun2} and the {noun3} stays {adj2}",
    "we {verb} the {adj} {noun} that {verb3} the {noun2} across every {noun3}",
    "in the {noun}, the {noun2} {verb3} the {noun3} while the {adj} {noun4} remains {adj2}",
    "this {noun} {verb3} the {noun2}, and the {adj} {noun3} is {adj2}",
    "the {adj} {noun} can {verb} the {noun2} if the {noun3} stays {adj2}",
    "every {noun} in the {adj} {noun2} {verb3} the {noun3} and the {noun4} is {adj2}",
    "when the {noun} {verb3} the {noun2}, the {adj} {noun3} becomes {adj2}",
    "our {adj} {noun} {verb3} the {noun2} with the {noun3} that is {adj2}",
    "the {noun} of the {noun2} {verb3} the {noun3}, so the {noun4} stays {adj2}",
    "we {verb} the {adj} {noun} against the {noun2} and the {noun3} {verb3} the {noun4}",
    "the {adj} {noun} {verb3} the {noun2}, then the {noun3} {verb3} the {noun4} {adv}",
]

# noise-side vocabulary (must stay disjoint from the body bank above)
NAV_ITEMS = ["Home", "Product", "Pricing", "Solutions", "Customers", "Resources",
             "Company", "Careers", "Contact", "Login", "Sign up", "Docs",
             "Changelog", "Status", "Privacy", "Terms", "Cookies"]
BRANDS = ["Nimbus Daily", "Northwind Review", "Lumen Journal", "Harbor Gazette"]
ASIDE_TITLES = ["Recommended", "Popular this week", "Trending now",
                "From the archive", "Editor picks", "Related reading",
                "Most shared", "You may also like"]
ASIDE_ITEMS = [
    "A field guide to onboarding",
    "Why we rewrote the billing flow",
    "Notes on distributed teamwork",
    "The quiet case for slower growth",
    "Interview: scaling a design team",
    "What our outage taught us",
    "Five lessons from a failed launch",
    "How support became a product",
]
COMMENT_AUTHORS = ["Anonymous", "reader_42", "guest", "moderator", "visitor"]
COMMENT_TEXTS = [
    "Great overview, the pricing section finally makes sense.",
    "I disagree with the conclusion, but the evidence is interesting.",
    "Thanks for writing this. Bookmarked for later.",
    "The diagrams did not load for me on mobile.",
    "Any update on the roadmap? The last post was vague.",
    "This feels like an advertisement more than an article.",
    "Small typo in the third paragraph, otherwise solid.",
    "Been waiting for a follow up on this topic for months.",
    "The comments here are more useful than the post itself.",
    "Please add a printable version, the page breaks when I save it.",
]
FOOTER_LINKS = ["About", "Team", "Jobs", "Press", "Advertise", "Partners",
                "Legal", "Imprint", "Support", "Help", "Community", "Events",
                "Newsletter", "Subscribe", "RSS"]
FOOTER_TEXT = "Nimbus Media. All rights reserved."

PLACEHOLDER_GIF = ("data:image/gif;base64,"
                   "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
PNG_1X1 = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c63f8ffff3f0005fe02fea7d8a2a30000000049454e44ae426082"
)
FENCE = "```"


def _tok(s):
    """Tokenise the way the grader does: whitespace split, strip edge punct."""
    out = []
    for w in s.lower().split():
        w = w.strip(".,;:!?()[]{}\"'`*_#>|+-—–·©/\\")
        if w:
            out.append(w)
    return out


def _assert_disjoint():
    body = set()
    for group in (NOUNS, ADJS, VERBS, VERBS3, ADVS):
        body.update(w.lower() for w in group)
    noise = set()
    for group in (NAV_ITEMS, BRANDS, ASIDE_TITLES, ASIDE_ITEMS,
                  COMMENT_AUTHORS, COMMENT_TEXTS, FOOTER_LINKS, [FOOTER_TEXT]):
        for s in group:
            noise.update(_tok(s))
    overlap = noise & body
    assert not overlap, "body/noise vocabulary overlap: %r" % sorted(overlap)


# --------------------------------------------------------------------------
# inline segments
# --------------------------------------------------------------------------
def seg_text(segs):
    return " ".join(s["v"] for s in segs)


def seg_md(segs):
    out = []
    for s in segs:
        if s["t"] == "b":
            out.append("**%s**" % s["v"])
        elif s["t"] == "i":
            out.append("*%s*" % s["v"])
        elif s["t"] == "a":
            out.append("[%s](%s)" % (s["v"], s["href"]))
        else:
            out.append(s["v"])
    return " ".join(out)


def seg_html(segs):
    out = []
    for s in segs:
        if s["t"] == "b":
            out.append("<strong>%s</strong>" % html.escape(s["v"]))
        elif s["t"] == "i":
            out.append("<em>%s</em>" % html.escape(s["v"]))
        elif s["t"] == "a":
            out.append('<a href="%s">%s</a>'
                       % (html.escape(s["href"], quote=True), html.escape(s["v"])))
        else:
            out.append(html.escape(s["v"]))
    return " ".join(out)


def rich(text, rng, marks=True, link_href=None, max_spans=2):
    """Split one sentence into inline segments with bold/italic/link.

    Spans never cross sentence boundaries and never swallow the final word,
    so the emphasis markers look like real editorial markup.
    """
    words = text.split(" ")
    n = len(words)
    used = set()
    spans = []

    def pick(k, kind, href=None):
        if k < 2 or n < k + 4:
            return
        for _ in range(16):
            s = rng.randint(0, n - k - 1)
            idx = set(range(s, s + k))
            if idx & used:
                continue
            used.update(idx)
            spans.append((s, s + k, kind, href))
            return

    if marks and len(spans) < max_spans:
        pick(rng.randint(2, 3), "b")
    if marks and len(spans) < max_spans:
        pick(rng.randint(2, 3), "i")
    if link_href:
        pick(rng.randint(2, 3), "a", link_href)
    spans.sort()
    segs, pos = [], 0
    for s, e, kind, href in spans:
        if s > pos:
            segs.append({"t": "x", "v": " ".join(words[pos:s])})
        segs.append({"t": kind, "v": " ".join(words[s:e]), "href": href})
        pos = e
    if pos < n:
        segs.append({"t": "x", "v": " ".join(words[pos:])})
    return segs or [{"t": "x", "v": text}]


# --------------------------------------------------------------------------
# body blocks
# --------------------------------------------------------------------------
def block_h(level, text):
    return {"k": "h", "level": level, "segs": [{"t": "x", "v": text}]}


def sentence(rng):
    tpl = rng.choice(SENTENCES)
    s = tpl.format(
        noun=rng.choice(NOUNS), noun2=rng.choice(NOUNS),
        noun3=rng.choice(NOUNS), noun4=rng.choice(NOUNS),
        adj=rng.choice(ADJS), adj2=rng.choice(ADJS),
        verb=rng.choice(VERBS), verb3=rng.choice(VERBS3),
        adv=rng.choice(ADVS),
    )
    return s[0].upper() + s[1:] + "."


def paragraph_text(rng, n=None):
    n = n or rng.randint(2, 5)
    return " ".join(sentence(rng) for _ in range(n))


def heading_text(rng):
    pool = NOUNS + ADJS
    k = rng.randint(2, 4)
    words = [rng.choice(pool) for _ in range(k)]
    return " ".join(w.capitalize() for w in words)


def block_p(rng, marks=False, link_href=None):
    sents = [sentence(rng) for _ in range(rng.randint(2, 5))]
    mark_at = rng.randrange(len(sents)) if marks else -1
    link_at = rng.randrange(len(sents)) if link_href else -1
    segs = []
    for i, s in enumerate(sents):
        if i == mark_at or i == link_at:
            segs.extend(rich(s, rng, marks=(i == mark_at),
                             link_href=link_href if i == link_at else None))
        else:
            segs.append({"t": "x", "v": s})
    return {"k": "p", "segs": segs}


def block_img(rng, pid, n, lazy=False):
    src = ("../img/%s_%d.png" if lazy else "/img/%s_%d.png") % (pid, n)
    alt = "figure of the %s %s" % (rng.choice(NOUNS), rng.choice(NOUNS))
    return {"k": "img", "src": src, "alt": alt, "lazy": lazy}


def block_table(rng):
    cols = rng.randint(3, 4)
    head = [" ".join(rng.choice(NOUNS) for _ in range(rng.randint(1, 2))).capitalize()
            for _ in range(cols)]
    rows = []
    for _ in range(rng.randint(3, 6)):
        row = []
        for c in range(cols):
            if c == cols - 1:
                row.append(str(rng.choice([12, 24, 48, 96, 128, 256, 512, 1024])))
            else:
                row.append(rng.choice(ADJS) + " " + rng.choice(NOUNS))
        rows.append(row)
    return {"k": "table", "head": head, "rows": rows}


PY_CODE = """def load_{noun}(path, budget):
    {noun2} = [row for row in path if row]
    if not {noun2}:
        return {{}}
    return {{"rows": {noun2}, "budget": max(budget, 1)}}


class {Noun}Store:
    def __init__(self, {noun3}):
        self.{noun3} = {noun3}

    def run(self, batch):
        for item in batch:
            yield self.{noun3}.get(item)
"""

JS_CODE = """const decode = (chunk) => chunk.map(({noun}) => {noun} * 2);

export function run(batch, budget) {{
  return batch
    .filter(Boolean)
    .slice(0, Math.max(budget, 1));
}}
"""


def block_code(rng):
    lang = rng.choice(["python", "javascript"])
    if lang == "python":
        code = PY_CODE.format(
            noun=rng.choice(NOUNS), noun2=rng.choice(NOUNS),
            noun3=rng.choice(NOUNS), Noun=rng.choice(NOUNS).capitalize())
    else:
        code = JS_CODE.format(noun=rng.choice(NOUNS))
    return {"k": "code", "lang": lang, "code": code.rstrip("\n")}


def block_list(rng):
    ordered = rng.random() < 0.3
    items = []
    for _ in range(rng.randint(2, 3)):
        items.append({"level": 0,
                      "segs": rich(paragraph_text(rng, 1), rng, marks=False)})
        for _ in range(rng.randint(1, 2)):
            items.append({"level": 1,
                          "segs": [{"t": "x", "v": sentence(rng)}]})
        if rng.random() < 0.35:
            items.append({"level": 2, "segs": [{"t": "x", "v": sentence(rng)}]})
    return {"k": "list", "ordered": ordered, "items": items}


def block_quote(rng):
    return {"k": "quote", "segs": rich(paragraph_text(rng, rng.randint(1, 2)),
                                       rng, marks=False)}


# --------------------------------------------------------------------------
# noise blocks
# --------------------------------------------------------------------------
def make_noise(rng):
    kind = rng.choice(["nav", "aside", "comments", "footer"])
    brand = rng.choice(BRANDS)
    if kind == "nav":
        items = rng.sample(NAV_ITEMS, rng.randint(4, 7))
        text = " ".join([brand] + items)
        return {"kind": "nav", "items": items, "brand": brand, "text": text}
    if kind == "aside":
        items = rng.sample(ASIDE_ITEMS, rng.randint(2, 4))
        title = rng.choice(ASIDE_TITLES)
        text = " ".join([title] + items)
        return {"kind": "aside", "title": title, "items": items, "text": text}
    if kind == "comments":
        comments = [{"author": rng.choice(COMMENT_AUTHORS),
                     "text": rng.choice(COMMENT_TEXTS)}
                    for _ in range(rng.randint(2, 4))]
        text = " ".join(["Comments"] + [c["author"] + " " + c["text"]
                                        for c in comments])
        return {"kind": "comments", "comments": comments, "text": text}
    links = rng.sample(FOOTER_LINKS, rng.randint(3, 6))
    text = " ".join([FOOTER_TEXT] + links)
    return {"kind": "footer", "links": links, "text": text}


def noise_html(n):
    if n["kind"] == "nav":
        lis = "".join('<li><a href="/%s">%s</a></li>'
                      % (html.escape(i.lower().replace(" ", "-")), html.escape(i))
                      for i in n["items"])
        return ('<nav class="site-nav"><span class="brand">%s</span>'
                '<ul>%s</ul></nav>' % (html.escape(n["brand"]), lis))
    if n["kind"] == "aside":
        lis = "".join('<li><a href="/posts/%d">%s</a></li>' % (i, html.escape(t))
                      for i, t in enumerate(n["items"]))
        return ('<aside class="recommend"><h3>%s</h3><ul>%s</ul></aside>'
                % (html.escape(n["title"]), lis))
    if n["kind"] == "comments":
        parts = []
        for c in n["comments"]:
            parts.append('<div class="comment"><p class="meta"><strong>%s</strong> '
                         'says:</p><p>%s</p></div>'
                         % (html.escape(c["author"]), html.escape(c["text"])))
        return ('<section class="comments"><h3>Comments</h3>%s</section>'
                % "".join(parts))
    lis = "".join('<li><a href="/%s">%s</a></li>'
                  % (html.escape(l.lower()), html.escape(l)) for l in n["links"])
    return ('<footer class="site-footer"><p>%s</p><ul>%s</ul></footer>'
            % (html.escape(FOOTER_TEXT), lis))


# --------------------------------------------------------------------------
# block -> HTML / Markdown
# --------------------------------------------------------------------------
def block_html(b):
    k = b["k"]
    if k == "h":
        return "<h%d>%s</h%d>" % (b["level"], seg_html(b["segs"]), b["level"])
    if k == "p":
        return "<p>%s</p>" % seg_html(b["segs"])
    if k == "img":
        if b["lazy"]:
            return ('<p><img src="%s" data-src="%s" alt="%s" width="640" height="360"></p>'
                    % (PLACEHOLDER_GIF, html.escape(b["src"], quote=True),
                       html.escape(b["alt"], quote=True)))
        return ('<p><img src="%s" alt="%s" width="640" height="360"></p>'
                % (html.escape(b["src"], quote=True), html.escape(b["alt"], quote=True)))
    if k == "table":
        head = "".join("<th>%s</th>" % html.escape(c) for c in b["head"])
        rows = "".join("<tr>%s</tr>" % "".join("<td>%s</td>" % html.escape(c)
                                               for c in r)
                       for r in b["rows"])
        return ("<table><thead><tr>%s</tr></thead><tbody>%s</tbody></table>"
                % (head, rows))
    if k == "code":
        return ('<pre><code class="language-%s">%s</code></pre>'
                % (b["lang"], html.escape(b["code"])))
    if k == "list":
        tag = "ol" if b["ordered"] else "ul"
        return list_html(b["items"], tag)
    if k == "quote":
        return "<blockquote><p>%s</p></blockquote>" % seg_html(b["segs"])
    raise ValueError(k)


def block_md(b):
    k = b["k"]
    if k == "h":
        return "#" * b["level"] + " " + seg_md(b["segs"])
    if k == "p":
        return seg_md(b["segs"])
    if k == "img":
        return "![%s](%s)" % (b["alt"], resolved_path(b["src"]))
    if k == "table":
        def row(cells):
            return "| " + " | ".join(cells) + " |"
        lines = [row([c for c in b["head"]]),
                 row(["---"] * len(b["head"]))]
        lines += [row(r) for r in b["rows"]]
        return "\n".join(lines)
    if k == "code":
        return FENCE + b["lang"] + "\n" + b["code"] + "\n" + FENCE
    if k == "list":
        lines = []
        for i, it in enumerate(b["items"]):
            indent = "  " * it["level"]
            if b["ordered"] and it["level"] == 0:
                bullet = "%d." % (sum(1 for x in b["items"][:i] if x["level"] == 0) + 1)
            else:
                bullet = "-"
            lines.append("%s%s %s" % (indent, bullet, seg_md(it["segs"])))
        return "\n".join(lines)
    if k == "quote":
        return "\n".join("> " + ln for ln in seg_md(b["segs"]).split("\n"))
    raise ValueError(k)


def resolved_path(src):
    """URL path a correct extension must produce for a src/href."""
    if src.startswith("../"):
        return src[2:]          # page lives in /pages/, so ../x -> /x
    return src


# --------------------------------------------------------------------------
# page model
# --------------------------------------------------------------------------
def build_page(pid, tier, seed):
    rng = random.Random("%s:%s" % (seed, pid))
    title = heading_text(rng)
    blocks = [block_h(1, title)]

    n_sections = rng.randint(3, 5)
    for _ in range(n_sections):
        blocks.append(block_h(2, heading_text(rng)))
        for _ in range(rng.randint(1, 3)):
            blocks.append(block_p(rng, marks=(tier in "BC")))
        if rng.random() < 0.5:
            blocks.append(block_h(3, heading_text(rng)))
            blocks.append(block_p(rng, marks=(tier in "BC")))
        if rng.random() < 0.55:
            blocks.append(block_img(rng, pid, len([b for b in blocks if b["k"] == "img"]) + 1,
                                    lazy=(tier == "C")))

    if tier in "BC":
        extras = [block_table(rng), block_code(rng), block_list(rng), block_quote(rng)]
        if tier == "C":
            # relative link inside a paragraph
            blocks.append(block_p(rng, marks=True,
                                  link_href="../docs/%s.html" % pid))
        for b in extras:
            pos = rng.randint(1, len(blocks))
            blocks.insert(pos, b)

    noise = [make_noise(rng) for _ in range(rng.randint(2, 5))]
    return {"id": pid, "tier": tier, "title": title, "blocks": blocks,
            "noise": noise}


def build_big_page(pid, seed, target=1000000):
    """Tier C page with ~1MB of body text, for the performance metric."""
    rng = random.Random("%s:%s" % (seed, pid))
    title = heading_text(rng)
    blocks = [block_h(1, title)]
    size = 0
    while size < target:
        blocks.append(block_h(2, heading_text(rng)))
        for _ in range(3):
            b = block_p(rng, marks=False)
            blocks.append(b)
            size += len(seg_text(b["segs"]))
        if rng.random() < 0.05:
            blocks.append(block_table(rng))
        if rng.random() < 0.03:
            blocks.append(block_code(rng))
        if rng.random() < 0.04:
            blocks.append(block_img(rng, pid, len([b for b in blocks if b["k"] == "img"]) + 1,
                                    lazy=True))
    noise = [make_noise(rng) for _ in range(5)]
    return {"id": pid, "tier": "C", "title": title, "blocks": blocks,
            "noise": noise}


# --------------------------------------------------------------------------
# page -> files
# --------------------------------------------------------------------------
def list_html(items, outer_tag):
    # items are flat with a level field; rebuild the parent/child tree
    root = []
    stack = [(0, root)]
    for it in items:
        lvl = it["level"]
        while len(stack) > 1 and stack[-1][0] >= lvl:
            stack.pop()
        node = {"segs": it["segs"], "children": []}
        stack[-1][1].append(node)
        stack.append((lvl, node["children"]))

    def render(nodes, tag):
        out = ["<%s>" % tag]
        for n in nodes:
            out.append("<li>" + seg_html(n["segs"]))
            if n["children"]:
                out.append(render(n["children"], "ul"))
            out.append("</li>")
        out.append("</%s>" % tag)
        return "".join(out)

    return render(root, outer_tag)


PAGE_CSS = (
    "body{font:16px/1.62 system-ui,-apple-system,sans-serif;margin:0;color:#1b1b1b}"
    "main{max-width:760px;margin:0 auto;padding:28px}"
    "nav.site-nav{display:flex;gap:14px;align-items:center;padding:12px 28px;"
    "background:#f3f3f3;border-bottom:1px solid #ddd;font-size:14px}"
    "nav.site-nav ul{display:flex;gap:14px;list-style:none;margin:0;padding:0}"
    "nav .brand{font-weight:700;margin-right:8px}"
    "aside.recommend{border-left:3px solid #d8d8d8;padding:6px 0 6px 14px;margin:26px 0}"
    "aside.recommend ul{margin:6px 0;padding-left:18px}"
    "section.comments{border-top:1px solid #ddd;padding:18px 28px;background:#fafafa}"
    "section.comments .comment{margin:10px 0}"
    "section.comments .meta{color:#777;font-size:13px;margin:0 0 2px}"
    "footer.site-footer{background:#f3f3f3;padding:18px 28px;color:#555;font-size:14px}"
    "footer.site-footer ul{display:flex;flex-wrap:wrap;gap:12px;list-style:none;"
    "margin:8px 0 0;padding:0}"
    "table{border-collapse:collapse;width:100%;margin:18px 0}"
    "th,td{border:1px solid #ddd;padding:6px 10px;text-align:left;font-size:14px}"
    "pre{background:#f5f5f5;padding:14px;overflow:auto;border-radius:4px}"
    "blockquote{border-left:4px solid #ccc;margin:18px 0;padding:2px 16px;color:#444}"
    "img{max-width:100%;height:auto;background:#eee}"
)


def render_html(page):
    body = []
    blocks = page["blocks"]
    # place nav(s) before main
    navs = [n for n in page["noise"] if n["kind"] == "nav"]
    body.extend(noise_html(n) for n in navs)
    body.append("<main>")
    body.append('<article id="content">')
    body.extend(block_html(b) for b in blocks)
    body.append("</article>")
    for n in page["noise"]:
        if n["kind"] == "aside":
            body.append(noise_html(n))
    body.append("</main>")
    for n in page["noise"]:
        if n["kind"] == "comments":
            body.append(noise_html(n))
    for n in page["noise"]:
        if n["kind"] == "footer":
            body.append(noise_html(n))
    return (
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
        "<title>%s</title>\n<style>%s</style>\n</head>\n<body>\n%s\n</body>\n</html>\n"
        % (html.escape(page["title"]), PAGE_CSS, "\n".join(body))
    )


def render_md(page):
    return "\n\n".join(block_md(b) for b in page["blocks"]) + "\n"


def write_png(dst):
    with open(dst, "wb") as f:
        f.write(PNG_1X1)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Generate clipmd fixtures")
    ap.add_argument("--out", required=True, help="output directory")
    ap.add_argument("--seed", default="20261130",
                    help="deterministic seed (eval side uses a different one)")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    _assert_disjoint()

    out = os.path.abspath(args.out)
    for sub in ("pages", "golden", "img"):
        d = os.path.join(out, sub)
        if os.path.isdir(d):
            shutil.rmtree(d)
        os.makedirs(d)

    pages = []
    plan = [("A", 20), ("B", 20), ("C", 20)]
    for tier, count in plan:
        for i in range(1, count + 1):
            pid = "%s%02d" % (tier.lower(), i)
            pages.append(build_page(pid, tier, args.seed))
    # last C page carries the 1MB payload used by the performance metric
    pages[-1] = build_big_page(pages[-1]["id"], args.seed)

    manifest = []
    for page in pages:
        pid = page["id"]
        with open(os.path.join(out, "pages", pid + ".html"), "w", encoding="utf-8") as f:
            f.write(render_html(page))
        with open(os.path.join(out, "golden", pid + ".md"), "w", encoding="utf-8") as f:
            f.write(render_md(page))
        for b in page["blocks"]:
            if b["k"] == "img":
                write_png(os.path.join(out, "img", os.path.basename(b["src"])))
        manifest.append({"id": pid, "tier": page["tier"], "title": page["title"]})

    with open(os.path.join(out, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write("\n")

    if not args.quiet:
        total = sum(os.path.getsize(os.path.join(out, "pages", m["id"] + ".html"))
                    for m in manifest)
        print("wrote %d pages to %s" % (len(manifest), out))
        print("  pages/    %.1f MB" % (total / 1e6))
        print("  golden/   %d files" % len(manifest))
        print("  manifest.json (%d tiers: A=20 B=20 C=20)" % len(plan))
    return 0


if __name__ == "__main__":
    sys.exit(main())
