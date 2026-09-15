#!/usr/bin/env bash
# CLI 分发验证：构建 → 在临时 staging 中改写依赖并 pack → 临时安装 → CLI 冒烟。
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PNPM="$ROOT/node_modules/.bin/pnpm"
OUT="$ROOT/dist-packages"
TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/jira-cli-pack.XXXXXX")"
STAGE="$TEMP_ROOT/packages"
CLI_DIR="$TEMP_ROOT/cli"
cleanup() {
  local status=$?
  rm -rf "$TEMP_ROOT"
  exit "$status"
}
trap cleanup EXIT

[[ -x "$PNPM" ]] || { echo "未找到仓库内 pnpm：$PNPM" >&2; exit 1; }
PKGS=(shared-ipc shared-telemetry core-config core-storage mcp-client jira-client source-index llm-client agent-runtime task-core skill-runtime skill-engine report-engine duplicate-detector toolbox app-main)

echo "[1/4] 构建 workspace"
(cd "$ROOT" && "$PNPM" -r --if-present build)

echo "[2/4] 在临时 staging 中改写 workspace 依赖并 pack"
rm -rf "$OUT"
mkdir -p "$OUT" "$STAGE"
for package in "${PKGS[@]}"; do
  source_dir="$ROOT/packages/$package"
  stage_dir="$STAGE/$package"
  [[ -f "$source_dir/package.json" && -d "$source_dir/dist" ]] || {
    echo "缺少已构建包：$source_dir" >&2
    exit 1
  }
  mkdir -p "$stage_dir"
  cp "$source_dir/package.json" "$stage_dir/package.json"
  cp -R "$source_dir/dist" "$stage_dir/dist"
  [[ ! -d "$source_dir/schema" ]] || cp -R "$source_dir/schema" "$stage_dir/schema"
done

STAGE="$STAGE" OUT="$OUT" node <<'NODE'
const fs = require("fs");
const path = require("path");
const stage = process.env.STAGE;
const out = process.env.OUT;
const packages = fs.readdirSync(stage);
const tarballs = new Map();
for (const packageDir of packages) {
  const json = JSON.parse(fs.readFileSync(path.join(stage, packageDir, "package.json"), "utf8"));
  tarballs.set(json.name, path.join(out, `${json.name.replace(/^@/, "").replace("/", "-")}-${json.version}.tgz`));
}
for (const packageDir of packages) {
  const file = path.join(stage, packageDir, "package.json");
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.private = false;
  for (const section of ["dependencies", "devDependencies"]) {
    for (const name of Object.keys(json[section] ?? {})) {
      if (typeof json[section][name] === "string" && json[section][name].startsWith("workspace:")) {
        const tarball = tarballs.get(name);
        if (!tarball) throw new Error(`workspace dependency is not staged: ${json.name} -> ${name}`);
        json[section][name] = `file:${tarball}`;
      }
    }
  }
  json.files = fs.existsSync(path.join(stage, packageDir, "schema")) ? ["dist", "schema"] : ["dist"];
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}
NODE

for package in "${PKGS[@]}"; do
  (cd "$STAGE/$package" && npm pack --cache "$ROOT/.npm-cache" --pack-destination "$OUT" >/dev/null)
done
expected=${#PKGS[@]}
actual=$(find "$OUT" -maxdepth 1 -type f -name '*.tgz' | wc -l | tr -d ' ')
[[ "$actual" == "$expected" ]] || { echo "打包数量错误：期望 $expected，实际 $actual" >&2; exit 1; }

printf '[3/4] 临时目录安装\n'
mkdir -p "$CLI_DIR"
(cd "$CLI_DIR" && npm init -y >/dev/null && npm install --cache "$TEMP_ROOT/npm-cache" --no-audit --no-fund "$OUT"/*.tgz >/dev/null)
CLI="$CLI_DIR/node_modules/.bin/jira-agent"
[[ -x "$CLI" ]] || { echo "CLI bin 未安装" >&2; exit 1; }

run_smoke() {
  local label=$1
  shift
  local output="$TEMP_ROOT/smoke-$label.log"
  echo "-- $label --"
  "$CLI" "$@" >"$output" 2>&1
  sed -n '1,6p' "$output"
}

echo "[4/4] CLI 冒烟"
run_smoke banner
run_smoke mcp-list mcp list
run_smoke skill-list skill list
echo "CLI 分发验证完成"
