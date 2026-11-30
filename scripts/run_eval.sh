#!/usr/bin/env bash
# 一键跑完 clipmd 的功能判分 + 静态质量，打印摘要。
#
#   ./scripts/run_eval.sh
#   ONLY=a01,b07 ./scripts/run_eval.sh      # 只跑指定页面
#
# 注意：判分必须有头模式（Chrome headless shell 加载不了扩展），不要加 --headless。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FX="${FX:-/tmp/clipmd-fx}"
EXT="${EXT:-./src}"
OUT="${OUT:-report.json}"
QOUT="${QOUT:-quality.json}"
ONLY="${ONLY:-}"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

say "0/4 环境检查"
command -v node >/dev/null || { echo "缺 node"; exit 1; }
command -v python3 >/dev/null || { echo "缺 python3"; exit 1; }
if [ ! -d node_modules ]; then
  echo "首次运行，安装依赖..."
  npm install
fi
[ -n "${CI:-}" ] || npx playwright install chromium >/dev/null 2>&1 || true

say "1/4 生成 fixture（60 个页面 + 同源 golden）"
python3 eval/gen_fixtures.py --out "$FX"

say "2/4 功能判分（有头 Chrome，约 1–2 分钟）"
if [ -n "$ONLY" ]; then
  node eval/grade.mjs --ext "$EXT" --fixtures "$FX" --out "$OUT" --only "$ONLY"
else
  node eval/grade.mjs --ext "$EXT" --fixtures "$FX" --out "$OUT"
fi

say "3/4 静态代码质量（仅对照，不进综合分）"
python3 eval/code_quality.py --src "$EXT" --json "$QOUT" || true

say "4/4 摘要"
python3 - "$OUT" "$QOUT" <<'PY'
import json, os, sys
rep = json.load(open(sys.argv[1], encoding="utf-8"))
print(f"  功能分   {rep.get('score')}  / 档位 {rep.get('tier')}")
for k, v in (rep.get("metrics") or {}).items():
    if isinstance(v, dict) and "value" in v:
        print(f"    {k:<18} {v['value']}")
rt = rep.get("runtime") or {}
if rt.get("heap_delta_bytes"):
    print(f"    转换后 heap 净增      {rt['heap_delta_bytes'] / 1048576:.1f} MB")
if os.path.exists(sys.argv[2]):
    q = json.load(open(sys.argv[2], encoding="utf-8"))
    print(f"  静态质量 {q.get('quality_score')}（仅供参考，综合分用 LLM 盲审）")
print()
print("  下一步：按 RUNBOOK.md 第 3 步做两次盲审，再算综合分")
PY
