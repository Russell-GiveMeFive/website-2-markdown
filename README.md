# clipmd

「一键把网页正文复制成 Markdown」的 Chrome MV3 扩展评测脚手架。题目见 [TASK.md](TASK.md)，**评分器在 `eval/`，不要修改**。

## 快速开始

```bash
npm i                                              # 只装 playwright，浏览器已在缓存里
npm run fixtures                                   # = python3 eval/gen_fixtures.py --out /tmp/clipmd-fx
npm run grade -- --ext ./src                       # = node eval/grade.mjs --ext ./src --fixtures /tmp/clipmd-fx
```

`grade.mjs` 输出终端汇总，并写 `/tmp/clipmd-fx/report.json`：

```json
{
  "task": "clipmd",
  "score": 72.4,
  "tier": "L3",
  "metrics": {
    "content_coverage": { "score": 28.1, "value": 0.92, "weight": 30 },
    "noise_rate":       { "score": 9.8,  "value": 0.041, "weight": 15 },
    "structure":        { "score": 14.0, "value": 0.70, "weight": 20 },
    "links":            { "score": 12.0, "value": 0.80, "weight": 15 },
    "exact_match":      { "score": 4.0,  "value": 0.24, "weight": 10 },
    "clipboard":        { "score": 5.0,  "value": 1.0,  "weight": 5 },
    "performance":      { "score": 5.0,  "value": 120,  "weight": 5 }
  }
}
```

## 目录

```
TASK.md              题目规格（先读这个）
eval/
  gen_fixtures.py    60 个页面 + golden markdown + 图片，同源生成
  grade.mjs          Playwright 判分器
src/                 你的扩展（manifest.json 放在 src/ 根）
```

`gen_fixtures.py` 产出：

```
/tmp/clipmd-fx/
├── pages/<id>.html      a01..a20 / b01..b20 / c01..c20
├── golden/<id>.md       只含正文的标准 Markdown
├── img/<id>_<n>.png     1×1 占位图，路径与 golden 对应
└── manifest.json        [{"id","tier","title"}]
```

## 判分口径

| 指标 | 权重 | 满分条件 |
|---|---|---|
| 内容覆盖 | 30 | golden 正文 token 多重集命中率 ≥ 0.98 |
| 噪声率 | 15 | 命中噪声块 token 比例 < 2%；> 15% 为 0 |
| 结构保真 | 20 | 标题序列（LCS-F1）、列表项数、表格行数、代码块数 |
| 图片与链接 | 15 | 绝对 URL 40% + 图片解析率 40% + 无 `data:` 残留 20% |
| 精确匹配 | 10 | 归一化后完全一致的页面 ≥ 60% |
| 剪贴板 | 5 | `readText()` 与返回值一致 |
| 性能 | 5 | 1MB 页面端到端 ≤ 500ms；≥ 2000ms 为 0 |

硬门槛：内容覆盖 < 0.5 → 总分 0。

## 测试钩子

判分器只通过一条路调用你的扩展：

```js
globalThis.__clipmd = async (tabId) => string
```

service worker 顶层挂载，`sw.evaluate(([id]) => globalThis.__clipmd(id), [tabId])` 调用；返回值必须与写入剪贴板的内容一致。细节见 TASK.md。

## 校准基线（本机实测）

| 被评测的扩展 | 分数 | 档位 |
|---|---|---|
| stub：钩子直接返回 `''` | 0 | L0 |
| 朴素版：`document.body.innerText` 塞进剪贴板 | 49.5 | L1 |
| 参考实现：直接返回 golden（仅用于校准判分器） | 100 | L4 |

朴素版已经拿到 30/30 覆盖（文本都在）但结构 0、精确匹配 0、噪声 8%，所以卡在 L1 —— 这正是这题的区分点。

## 已知坑（判分器已处理，改判分器时注意）

- **macOS 加载扩展必须 headed**：Playwright 的 headless shell 不支持扩展；`--headless` 时会自动加 `channel: 'chromium'` 走完整 chromium。
- **service worker 时序**：新 profile 首次安装时 SW 可能在我们 `serviceWorkers()` 之前就启动，也可能被回收；判分器先查已有 worker，没有才 `waitForEvent('serviceworker')`，并在调用失败时重新获取。
- **剪贴板**：需要 `grantPermissions(['clipboard-read','clipboard-write'], {origin})`，且页面必须在前台；`readText()` 读不到时重试 3 次。
- **file:// 不行**：剪贴板权限和相对 URL 行为都会变，fixture 必须走 `http://127.0.0.1:<port>`。
- **tabId**：`chrome.tabs.query({})` 在 SW 里没有 `tabs` 权限时拿不到 `url`，判分器按「url 匹配 → 前台标签页」兜底。

## 分支

```bash
git checkout -b attempt/<model>/<yyyymmdd>
```
