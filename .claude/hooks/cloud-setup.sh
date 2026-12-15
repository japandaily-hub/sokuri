#!/usr/bin/env bash
# クラウド（GitHub から取り出した環境）の Claude Code セッション開始時に、
# CI と同じ手順で依存を入れて、すぐ pytest・web の検査を回せる状態にする。
#
# - 手元の PC（CLAUDE_CODE_REMOTE が true でない）では何もしない。
# - 失敗してもセッションは止めない（常に exit 0）。何が失敗したかは標準出力に残す。
# - 手順の正本は .github/workflows/ci.yml（backend: pip install -e ".[dev]" -c constraints.txt / web: npm ci）。

set -u

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

ROOT="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
LOG_DIR="${TMPDIR:-/tmp}"
summary=()

run_step() {
  # $1: 表示名, $2: 作業ディレクトリ, 残り: コマンド
  local label="$1" dir="$2"
  shift 2
  local log="$LOG_DIR/cloud-setup-${label}.log"
  if (cd "$ROOT/$dir" && "$@") >"$log" 2>&1; then
    summary+=("${label}: OK")
  else
    summary+=("${label}: 失敗（ログ: ${log}）")
  fi
}

# backend: CI と同じく Python 3.12 前提。python3 が無ければ飛ばす。
if command -v python3 >/dev/null 2>&1; then
  run_step backend backend python3 -m pip install -q -e ".[dev]" -c constraints.txt
else
  summary+=("backend: python3 が見つからないため省略")
fi

# web: package-lock.json どおりに入れる（CI と同じ npm ci）。
if command -v npm >/dev/null 2>&1; then
  run_step web web npm ci --no-audit --no-fund
else
  summary+=("web: npm が見つからないため省略")
fi

echo "[cloud-setup] 依存のインストール結果"
for line in "${summary[@]}"; do
  echo "  - $line"
done
echo "[cloud-setup] backend の検査: cd backend && TZ=Asia/Tokyo pytest -q"
echo "[cloud-setup] web の検査: cd web && npx tsc --noEmit && npx eslint src e2e"
exit 0
