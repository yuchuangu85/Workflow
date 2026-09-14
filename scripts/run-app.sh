#!/usr/bin/env bash
# 启动桌面应用：检查/解压 electron 二进制 → 构建 → 启动 Electron。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ZIP=/tmp/electron-v37.10.3-darwin-arm64.zip
DIST="$ROOT/packages/app-main/node_modules/electron/dist"

# 1) 解压 electron（若 dist 缺失且 zip 就绪）
if [ ! -f "$DIST/Electron.app/Contents/MacOS/Electron" ]; then
  if [ ! -f "$ZIP" ]; then
    echo "electron zip 尚未下载完成（$ZIP），稍后重试"
    exit 1
  fi
  echo "解压 electron..."
  rm -rf "$DIST"
  mkdir -p "$DIST"
  unzip -q "$ZIP" -d "$DIST"
  printf 'Electron.app/Contents/MacOS/Electron' > "$ROOT/packages/app-main/node_modules/electron/path.txt"
  echo "解压完成"
fi

# 2) 构建 main + ui
echo "构建 app-main + app-ui..."
(cd "$ROOT" && ./node_modules/.bin/pnpm --filter @jira/app-main build >/dev/null)
(cd "$ROOT" && ./node_modules/.bin/pnpm --filter @jira/app-ui build >/dev/null)

# 3) 启动 Electron（受限环境/无 GPU 时降级：--no-sandbox --disable-gpu 仅本地开发）
echo "启动 Jira 故障自愈 Agent..."
cd "$ROOT/packages/app-main"
# 开发模式应用数据目录放工作区内（正式安装用 ~/.mx-jira-agent）
if [ -z "${MX_AGENT_HOME:-}" ]; then
  export MX_AGENT_HOME="$ROOT/.mx-agent-home"
fi
exec node_modules/.bin/electron --no-sandbox --disable-gpu --disable-crash-reporter --user-data-dir="$MX_AGENT_HOME/chromium-data" dist/main.js
