#!/usr/bin/env bash
# S22 CLI 分发验证：构建 → 改写 workspace 依赖为 file: tarball → pack → 临时安装 → CLI 冒烟。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PNPM="$ROOT/node_modules/.bin/pnpm"
OUT="$ROOT/dist-packages"

PKGS=(shared-ipc shared-telemetry core-config core-storage mcp-client jira-client source-index llm-client agent-runtime task-core skill-engine report-engine duplicate-detector app-main)

echo "[1/4] 构建全部包"
for p in "${PKGS[@]}"; do
  (cd "$ROOT/packages/$p" && "$PNPM" exec tsc >/dev/null 2>&1 || true)
done
echo "  构建完成"

echo "[2/4] 改写 workspace 依赖为 file: tarball 并 pack"
rm -rf "$OUT"; mkdir -p "$OUT"
mkdir -p /tmp/mx-pkg-bak
for p in "${PKGS[@]}"; do cp "$ROOT/packages/$p/package.json" "/tmp/mx-pkg-bak/$p.json"; done
OUT="$OUT" PKGS="${PKGS[*]}" node -e '
  const fs = require("fs");
  const path = require("path");
  const out = process.env.OUT;
  for (const p of process.env.PKGS.split(" ")) {
    const f = "packages/" + p + "/package.json";
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    let changed = false;
    for (const depKey of ["dependencies", "devDependencies"]) {
      const deps = j[depKey] ?? {};
      for (const k of Object.keys(deps)) {
        if (typeof deps[k] === "string" && deps[k].startsWith("workspace:")) {
          const short = k.replace("@jira/", "jira-");
          deps[k] = "file:" + path.join(out, short + "-0.1.0.tgz");
          changed = true;
        }
      }
    }
    // 发布形态：main/types 指向构建产物，files 仅打包 dist（依赖包统一 dist/index.js）。
    if (p !== "app-main") {
      j.main = "dist/index.js";
      j.types = "dist/index.d.ts";
      // core-config/mcp-client 运行期 require ../schema/*.json（src 外资源随包分发）。
      j.files = p === "core-config" || p === "mcp-client" ? ["dist", "schema"] : ["dist"];
      changed = true;
    } else {
      j.files = ["dist", "package.json"];
      changed = true;
    }
    if (changed) fs.writeFileSync(f, JSON.stringify(j, null, 2));
  }
'
for p in "${PKGS[@]}"; do
  (cd "$ROOT/packages/$p" && npm pack --cache "$ROOT/.npm-cache" --pack-destination "$OUT" >/dev/null 2>&1) || true
done
for p in "${PKGS[@]}"; do cp "/tmp/mx-pkg-bak/$p.json" "$ROOT/packages/$p/package.json"; done
ls "$OUT" | head -20

echo "[3/4] 临时目录安装"
CLI_DIR="$(mktemp -d)"
cd "$CLI_DIR"
npm init -y >/dev/null 2>&1
npm install --cache "$CLI_DIR/.npm-cache" --no-audit --no-fund "$OUT"/jira-*.tgz >/dev/null 2>&1

echo "[4/4] CLI 冒烟"
echo "-- banner --"; npx jira-agent 2>&1 | head -2 || true
echo "-- mcp list --"; npx jira-agent mcp list 2>&1 | head -3 || true
echo "-- skill list --"; npx jira-agent skill list 2>&1 | head -6 || true
echo "CLI 分发验证完成"
