#!/usr/bin/env bash
# 启动桌面应用：可选解压本地 Electron 包 → 构建 → 启动 Electron。
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PNPM="$ROOT/node_modules/.bin/pnpm"
ELECTRON_ARCHIVE="${MX_ELECTRON_ZIP:-}"
DIST="$ROOT/packages/app-main/node_modules/electron/dist"
ELECTRON_BIN="${MX_ELECTRON_BIN:-$ROOT/packages/app-main/node_modules/.bin/electron}"

[[ -x "$PNPM" ]] || { echo "未找到仓库内 pnpm：$PNPM" >&2; exit 1; }

if [[ ! -x "$DIST/Electron.app/Contents/MacOS/Electron" && ! -x "$ELECTRON_BIN" ]]; then
  [[ -n "$ELECTRON_ARCHIVE" && -f "$ELECTRON_ARCHIVE" ]] || {
    echo "未找到已安装的 Electron；请安装依赖，或通过 MX_ELECTRON_ZIP 指定本地 macOS Electron 包。" >&2
    exit 1
  }
  command -v unzip >/dev/null || { echo "需要 unzip 才能解压 Electron 包" >&2; exit 1; }
  echo "解压 Electron：$ELECTRON_ARCHIVE"
  rm -rf "$DIST"
  mkdir -p "$DIST"
  unzip -q "$ELECTRON_ARCHIVE" -d "$DIST"
  printf 'Electron.app/Contents/MacOS/Electron\n' > "$ROOT/packages/app-main/node_modules/electron/path.txt"
fi

echo "构建 app-main + app-ui..."
(cd "$ROOT" && "$PNPM" --filter @jira/app-main build >/dev/null)
(cd "$ROOT" && "$PNPM" --filter @jira/app-ui build >/dev/null)

if [[ ! -x "$ELECTRON_BIN" ]]; then
  ELECTRON_BIN="$DIST/Electron.app/Contents/MacOS/Electron"
fi
[[ -x "$ELECTRON_BIN" ]] || { echo "未找到 Electron 可执行文件：$ELECTRON_BIN" >&2; exit 1; }

if [[ -z "${MX_AGENT_HOME:-}" ]]; then
  export MX_AGENT_HOME="$ROOT/.mx-agent-home"
fi
mkdir -p "$MX_AGENT_HOME/chromium-data"
echo "启动 Jira 故障自愈 Agent..."
cd "$ROOT/packages/app-main"
ELECTRON_ARGS=()
if [[ "${MX_ELECTRON_UNSAFE:-0}" == "1" ]]; then
  ELECTRON_ARGS+=(--no-sandbox --disable-gpu --disable-crash-reporter)
fi
if ((${#ELECTRON_ARGS[@]})); then
  exec "$ELECTRON_BIN" "${ELECTRON_ARGS[@]}" --user-data-dir="$MX_AGENT_HOME/chromium-data" dist/main.js
else
  exec "$ELECTRON_BIN" --user-data-dir="$MX_AGENT_HOME/chromium-data" dist/main.js
fi
