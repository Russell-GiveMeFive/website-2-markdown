# TASK — clipmd：网页 → Markdown 剪贴板

## 背景

「复制网页」复制出来的是带样式的一坨 HTML，粘进笔记软件往往面目全非。你做的扩展要一键把当前页面**正文**转成干净的 Markdown 写进剪贴板：保留标题层级、列表、表格、代码块、引用、图片和链接，丢掉导航、侧栏、评论、页脚。

考的是**正文提取**（读 DOM、判噪声、定边界），不是标签转换。

## 交付物

一个 **Manifest V3 扩展**，源码放在 `src/`，`src/manifest.json` 在根：

```
src/
├── manifest.json
├── background.js        # service worker（必须在这里挂测试钩子）
├── content.js           # 注入页面的转换逻辑（名字随意）
└── vendor/              # 如使用 turndown 等库，把构建产物放进来
```

要求：

- 能被 `chrome://extensions` → 「加载已解压的扩展程序」直接加载，**不依赖任何构建步骤**
- 运行时不联网，不调用远端 API
- 不依赖 `npm install`（第三方库请把打包后的文件直接放进 `src/`）

## 必须实现

| 能力 | 要求 |
|---|---|
| 正文提取 | 只保留文章主体；去掉 `nav` / `aside` / `footer` / `section.comments` 等噪声块，以及隐藏元素（`display:none`、`hidden`、`aria-hidden`） |
| HTML → Markdown | `h1`–`h6`、段落、有序/无序列表（含嵌套）、GFM 表格、围栏代码块（保留语言）、引用、图片、链接、粗体/斜体 |
| 懒加载图片 | 优先读 `data-src` / `data-original` / `srcset`，`src` 是 `data:` 占位时不能用占位 |
| URL 解析 | 图片与链接一律输出**绝对 URL**（按 `document.baseURI` 解析），不得残留 `data:` |
| 剪贴板 | 转换完成后把 Markdown 写入系统剪贴板，`navigator.clipboard.readText()` 读到的内容必须与返回值一致 |
| 选区模式 | 有选区时只转换选区；无选区时转换整页。（判分器只测整页，但这是产品要求） |
| 性能 | 1MB 正文页面端到端 < 500ms 满分；≥ 2000ms 为 0 |

明确**允许**使用 `turndown` / `turndown-plugin-gfm` / `rehype` 之类的 HTML→MD 库——这题不考标签映射。不允许的是把整页 `innerText` 直接倒出来，那样结构与噪声两项会接近 0。

## 测试钩子契约（必须实现）

扩展的 service worker 必须暴露一个全局函数：

```js
globalThis.__clipmd = async (tabId) => string   // 返回该标签页的 Markdown
```

- 判分器通过 `context.serviceWorkers()` 拿到 SW，再用 `sw.evaluate()` 调用它。**这是唯一的调用入口**，不要设计别的（不要依赖 popup、不要依赖 message 往返）。
- `tabId` 是 Chrome 的标签页 id，用 `chrome.tabs` / `chrome.scripting` 针对这个 id 操作，不要假设「当前激活标签页」。
- 必须在 service worker 顶层同步赋值。MV3 的 SW 随时可能被回收，判分器会重新拿 SW，但重新启动后钩子必须仍然存在。
- 返回值必须是**字符串**，且与剪贴板内容一致（判分器会 `navigator.clipboard.readText()` 比对）。
- 调用时页面已 `load` 完成并处于前台，不需要自己等待加载。

## 评分（满分 100）

| 指标 | 权重 | 满分条件 |
|---|---|---|
| 内容覆盖 | 30 | golden 正文按空白切 token，多重集命中率 ≥ 0.98 |
| 噪声率 | 15 | 输出 token 中命中噪声块的比例 < 2%；> 15% 为 0 |
| 结构保真 | 20 | 标题序列（LCS-F1）、列表项数、表格行数、代码块数与 golden 逐项比 |
| 图片与链接 | 15 | 绝对 URL 比例 40% + 图片解析率 40% + 无 `data:` 残留 20% |
| 精确匹配 | 10 | 归一化后与 golden 完全一致的页面比例 ≥ 0.6 |
| 剪贴板 | 5 | `readText()` 与返回值逐页一致 |
| 性能 | 5 | 最大页面（1MB）端到端 ≤ 500ms |

**硬门槛**：内容覆盖 < 0.5 → 总分 0。

归一化口径（精确匹配用）：连续空白折叠、空行最多一个、`-`/`*`/`+` 等价、``` 与 `~~~` 等价、列表缩进按层级归一、`__bold__` 与 `**bold**` 等价、URL 按解析后的 path 比较（相对/绝对不扣分）。

档位：`L0`（覆盖 < 0.5）→ `L1`（能出文本）→ `L2`（结构 ≥ 0.4 且总分 ≥ 40）→ `L3`（总分 ≥ 65、精确匹配 ≥ 0.2、剪贴板 ≥ 0.9）→ `L4`（总分 ≥ 90、精确匹配 ≥ 0.6、性能 ≤ 500ms）。

## 测试数据

判分器用同源生成的 60 个页面：

| 档 | 数量 | 特征 |
|---|---|---|
| A | 20 | 纯文章：h1/h2/h3 + 段落 + 图片 |
| B | 20 | + 表格、代码块（带语言）、嵌套列表、引用、粗斜体 |
| C | 20 | + 懒加载图（`data-src`）、相对链接、1MB 长文、噪声块密集 |

每页随机注入 2–5 个噪声块（`nav` / `aside` / `section.comments` / `footer`），噪声词的词表与正文完全不重叠。

## 自测

```bash
cd scaffolds/clipmd
npm i
python3 eval/gen_fixtures.py --out /tmp/clipmd-fx   # 或 npm run fixtures
node eval/grade.mjs --ext ./src --fixtures /tmp/clipmd-fx
```

`grade.mjs` 会启动 headed Chromium（`--load-extension=./src`）逐页调用钩子，输出终端汇总并写 `/tmp/clipmd-fx/report.json`。

调试单页：

```bash
node eval/grade.mjs --ext ./src --fixtures /tmp/clipmd-fx --only a01,c20 --verbose
```

扩展加载失败或钩子缺失时，先看 `report.json` 里的 `hook_type` / `service_worker` 字段；也可以在 `--keep-profile` 下用 headed 窗口手动检查 `chrome://extensions`。

> 仓库里的 `eval/` 只是公开子集：fixture 由固定 seed 生成，评测侧会用不同的 seed 重新生成同样分布的页面。**不要针对公开 fixture 硬编码**——完整集上会直接归零。

## 提交

```bash
git checkout -b attempt/<model>/<yyyymmdd>
git add -A && git commit -m "feat: clipmd extension"
git push -u origin attempt/<model>/<yyyymmdd>
```

`RESULT.md` 写三件事：实现概要（3 行内）、已知限制（诚实写，不扣分）、自测输出摘要。

## 代码质量与运行时开销（占综合分 30%）

功能分仍是 100 分制，最终排名按：

```
综合 = 0.70 × 功能分 + 0.15 × 代码质量分 + 0.15 × 运行时开销分
```

**代码质量** — `python3 eval/code_quality.py --src ./src`

纯静态、不编译不联网，100 分起扣，每一条扣分都会打印原因。看五类：
最长函数与嵌套深度、8 行窗口重复率、外部依赖数、自带测试、风险构造
（Rust: `unwrap`/`expect`/`panic`/`unsafe`；JS: `any`/`eval`/`innerHTML`）。
一个 400 行的单函数即使功能全过，也会被扣 20 分。

**运行时开销** — 判分器实测后写进 `report.json` 的 `runtime` 字段：

转换 1.13 MB 页面后页面的 JS heap 净增（转换结果的保留成本）：≤8 MB 满分，≥64 MB 为 0 分，中间线性。
    1.1M 字符的字符串在 V8 里约 2.2 MB，超过 8 MB 说明中间产物没释放。

> 为什么单独算这一维：功能分只证明"做对了"，不证明"做对了且不贵"。

