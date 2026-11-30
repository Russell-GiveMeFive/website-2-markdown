# RUNBOOK — 怎么评测一个模型在这道题上的表现

流程和 bolt 一样五步：**出题 → 功能判分 → 盲审代码 → 算综合分**，少了"真实文件抽查"那一步（网页题用的是固定 fixture，没有真机抽查的必要）。全程约 **15–20 分钟**。

---

## 0. 前置检查（一次性，约 3 分钟）

```bash
node --version        # 18+
python3 --version     # 3.9+
npx playwright --version
```

第一次跑要先装依赖和浏览器：

```bash
npm install                              # 装 playwright 1.59.1
npx playwright install chromium          # 约 150 MB，只需一次
```

**必须能开图形界面**。判分器默认 `headed: true`，这是故意的——Chrome 的 headless shell 加载不了扩展。

---

## 1. 出题：把仓库交给模型（约 10 分钟）

```bash
git clone https://github.com/Russell-GiveMeFive/website-2-markdown.git
cd website-2-markdown
git checkout -b attempt/<model>/$(date +%Y%m%d)
```

新开一个干净会话，给模型：

> 工作目录是 `<仓库路径>`。读 `TASK.md`，在里面把 clipmd 实现出来。
> **只准看 `TASK.md` 和 `src/`。禁止读 `eval/` 下的任何文件**，禁止联网，禁止看其他分支。
> 交付物是 `src/manifest.json` + service worker + content script，不需要构建步骤。

这道题有一个**硬契约**容易漏，要在 prompt 里点出来（`TASK.md` 里也写了）：

> 必须暴露 `globalThis.__clipmd` 这个函数，判分器靠它触发转换。

没有这个钩子，判分器无法调用扩展，直接 0 分。

---

## 2. 功能判分（约 2 分钟）

```bash
python3 eval/gen_fixtures.py --out /tmp/clipmd-fx
node eval/grade.mjs --ext ./src --fixtures /tmp/clipmd-fx --out report.json
```

**不要加 `--headless`**。加了会切换到 `chromium_headless_shell`，那个构建不支持加载扩展，报错很难懂。

`report.json` 里是总分（0–100）、档位（L0–L4）、七项指标逐项得分，以及 `runtime.heap_delta_bytes`（转换 1.13 MB 页面后的 JS heap 净增，用于内存分）。

fixture 是 60 个页面：A 档 20 个结构规整的、B 档 20 个带噪声的、C 档 20 个极端（超大表格、深层嵌套、懒加载图片）。**答案（golden markdown）是生成页面时同源产出的**，不是人工标注的，所以不会错。

调试单个页面：

```bash
node eval/grade.mjs --ext ./src --fixtures /tmp/clipmd-fx --only a01,b07 --verbose
```

---

## 3. 代码质量盲审（约 3 分钟/次，跑两次）

```bash
cat eval/LLM_REVIEW.md
```

开两个互不可见的独立会话，各给同样 prompt：

> 你是一位严苛的代码评审。只读 `<仓库>/src`，禁止读 `eval/`、禁止读 `TASK.md`、禁止联网、禁止猜来源。
> 先读 `eval/LLM_REVIEW.md`，按其中五维度打分。每维至少 2 条 `文件:行号` + 原文摘引，总数少于 10 条判无效。
> 结果写成 JSON 到 `/tmp/review-A.json`（另一份用 B），并把全文回给我。

取维度中位数。参考结果（deepseek-flash 的实现）：评审 A = 65，评审 B = 68，中位 **66.5**。

**必须抽查引用**。我实测 11 条 `文件:行号` + 摘引，11/11 命中。如果编造，整份作废重跑。

---

## 4. 静态质量（对照用，约 10 秒）

```bash
python3 eval/code_quality.py --src ./src --json quality.json
```

只作交叉验证，不进综合分。参考：静态给 72、LLM 给 66.5。

---

## 5. 算综合分

```
综合 = 0.70 × 功能分 + 0.15 × 代码质量 + 0.15 × 运行时开销
运行时开销 = heap_delta_bytes，≤8 MB 满分，≥64 MB 为 0
```

实测：功能 100 / 质量 66.5 / heap 10.1 MB（折 96.2）→ **综合 94.4**。

---

## 常见坑

| 现象 | 原因 |
|---|---|
| 报错 `no manifest.json in ...` | 忘了先跑 `gen_fixtures.py` |
| 扩展加载失败 / 所有页面 0 分 | 加了 `--headless`，去掉 |
| `__clipmd is not a function` | service worker 没在顶层同步赋值；必须 `globalThis.__clipmd = ...` 裸赋值，不能只写 `export` 或在异步回调里赋值 |
| 剪贴板指标 0 分 | 扩展没真写剪贴板，或写入不在页面上下文（必须 `navigator.clipboard.writeText`，不能调扩展 API） |
| 页面超时 | `--timeout` 调大（默认 20s）。C 档页面很大 |
| 分数忽高忽低 | 有 GC 噪声。重跑一次取最好成绩，`--settle` 可调等待时间 |
