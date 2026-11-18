#!/usr/bin/env bash
# 桌面应用打包一键脚本：构建 workspace → electron-builder 出包 → 校验 aria2 二进制入包。
# 用法：scripts/dist-desktop.sh [mac|win|linux]（缺省按当前平台推断）。
#
# 为什么不用 `pnpm dist:mac`：该脚本内层调用的 pnpm 可能是系统版(如 11.22)，与
# package.json 固定的 packageManager(11.17) 冲突会直接报错。这里统一走仓库内
# node_modules/.bin/pnpm（即固定的 11.17），彻底绕开版本坑。
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PNPM="$ROOT/node_modules/.bin/pnpm"

# 1) 选择目标平台。
TARGET="${1:-}"
if [ -z "$TARGET" ]; then
  case "$(uname -s)" in
    Darwin) TARGET=mac ;;
    Linux) TARGET=linux ;;
    MINGW* | MSYS* | CYGWIN*) TARGET=win ;;
    *) echo "无法推断平台，请显式传入 mac|win|linux" >&2; exit 1 ;;
  esac
fi
case "$TARGET" in
  mac | win | linux) ;;
  *) echo "非法平台: ${TARGET}（可选 mac|win|linux）" >&2; exit 1 ;;
esac

if [ ! -x "$PNPM" ]; then
  echo "未找到仓库内 pnpm（${PNPM}）。先在仓库根跑一次 corepack pnpm install。" >&2
  exit 1
fi

# 2) 构建整个 workspace（所有 @jira/* 包 + 渲染进程产物）。
echo "==> 构建 workspace…"
(cd "$ROOT" && "$PNPM" -r --if-present build)

# 3) 出包。electron-builder 首次会从 github 下载 Electron 二进制（需联网），
#    缓存到 ~/Library/Caches/electron；已缓存则直接复用。
#    在受限网络或离线验收中，可用 MX_ELECTRON_DIST 指向版本匹配的本地
#    Electron dist 目录，避免把下载超时误判为产品打包失败。
echo "==> electron-builder 出包（${TARGET}）…"
BUILDER_ARGS=("--${TARGET}" --config electron-builder.yml)
if [ -n "${MX_ELECTRON_DIST:-}" ]; then
  if [ ! -d "$MX_ELECTRON_DIST" ]; then
    echo "MX_ELECTRON_DIST 不是目录：${MX_ELECTRON_DIST}" >&2
    exit 1
  fi
  BUILDER_ARGS+=("--config.electronDist=${MX_ELECTRON_DIST}")
  echo "使用本地 Electron dist：${MX_ELECTRON_DIST}"
fi
(cd "$ROOT/packages/app-main" && "$PNPM" exec electron-builder "${BUILDER_ARGS[@]}")

# 4) 校验 aria2 二进制已解包进 app.asar.unpacked（asarUnpack: node_modules/@naria2/**）。
#    只在 mac 上能直接查 .app 结构；win/linux 打印产物目录供人工确认。
RELEASE="$ROOT/packages/app-main/release"
echo "==> 校验产物…"
if [ "$TARGET" = "mac" ]; then
  APP="$(find "$RELEASE" -maxdepth 2 -name '*.app' -type d -print -quit)"
  if [ -z "$APP" ]; then
    echo "未找到打包出的 .app，出包可能失败。" >&2
    exit 1
  fi
  # asar:false 下应用在 Contents/Resources/app/ 普通目录；搜整个 Resources 子树以兼容布局变化。
  ARIA2="$(find "$APP/Contents/Resources" \( -name 'aria2c' -o -name 'aria2c.exe' \) -print -quit)"
  if [ -z "$ARIA2" ]; then
    echo "✗ 未在应用资源里找到 aria2c——@naria2 二进制没进包，大文件下载会退回内存下载。" >&2
    echo "  检查 @naria2/node 是否为 app-main 生产依赖，以及打包是否包含 node_modules。" >&2
    exit 1
  fi
  node "$ROOT/scripts/verify-managed-package.mjs" "$APP/Contents/Resources/app" --desktop
  echo "✓ aria2 二进制已入包：${ARIA2#"$APP/"}"
  echo "✓ 应用：$APP"
fi

echo "==> 完成。产物目录：$RELEASE"
find "$RELEASE" -maxdepth 1 -type f \( -name '*.dmg' -o -name '*.exe' -o -name '*.AppImage' \)

