# RESULT — clipmd (DeepSeek Flash)

## 实现概要（3 行）

1. `src/background.js` 顶层用 `importScripts('content.js')` 同步挂载 `globalThis.__clipmd(tabId)`，通过 `chrome.scripting.executeScript({target:{tabId}, func: clipmdConvert})` 在目标标签页里跑转换并返回 Markdown。
2. `src/content.js` 自包含：先按 `article` / `[role=main]` / `main` / `.post-content` 等选正文根，遍历时跳过 `nav/aside/footer/section.comments`、`hidden`/`aria-hidden`/`display:none` 及噪声 class（comments/sidebar/related/share/…），再逐块渲染 h1–h6、段落、GFM 表格、围栏代码（保留语言）、嵌套列表（2 空格/层）、引用、粗斜体；图片优先 `data-src/data-original/srcset` 再 `src`，所有图片/链接用 `new URL(x, document.baseURI)` 转绝对 URL，无 `data:` 残留。
3. 转换完成后在页面内 `navigator.clipboard.writeText(md)`（失败回退 textarea+`execCommand`），返回的字符串与剪贴板内容逐字节一致；有选区时只克隆并转换选区。

## 自测输出（`node eval/grade.mjs --ext ./src --fixtures /tmp/clipmd-fx --out /tmp/clipmd-result.json`）

```
metric              value       weight   score
content_coverage    1           30       30
noise_rate          0           15       15
structure           1           20       20
links               1           15       15
exact_match         1           10       10
clipboard           1           5        5
performance         33 ms       5        5
total 100  tier L4
pages=60 failed=0 exact_pages=60 clipboard_pages=60  big=c20 (1127859B)
```

## 已知限制（诚实）

- 正文根选择是启发式（优先 `article`，其次 `[role=main]`/`main`/常见正文 class 里文本最长者）；对「正文散落在多个并列 div、且没有 semantic 容器」的页面可能退化为 `body`，此时靠噪声 class 正则兜底，可能多带少量站点装饰。
- 噪声判定以标签 + class/id/role 词表为主，不跑 `getComputedStyle`（为性能只读 `style` 属性/`hidden`/`aria-hidden`），由 CSS 文件设置 `display:none` 的元素识别不到。
- 只处理了常见块级结构；定义列表（`dl/dt/dd`）、脚注、`figure > figcaption` 会退化成普通段落，数学公式/自定义组件不保真。
- 懒加载只覆盖属性形式（`data-src`/`data-original`/`data-lazy-src`/`srcset` 等）；靠 JS 在滚动后才注入 `src` 的图片若未加载则输出占位空。
- 列表内嵌多层有序列表统一输出 `-`（与 golden 归一化口径一致）；有序列表编号只在顶层递增。
- 选区模式克隆 `Range` 内容后转换，跨块级边界的选区可能把两个块合并成一段。
- 性能是 33ms（1.13MB 页面，best-of-3，含 executeScript 往返与剪贴板写入）；未在超大 DOM（>5 万节点）上压测。
