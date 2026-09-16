#!/usr/bin/env bash
# CLI 分发验证：构建 → 在临时 staging 中改写依赖并 pack → 本地 tarball 全局安装与 npx 冒烟。
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PNPM="$ROOT/node_modules/.bin/pnpm"
OUT="$ROOT/dist-packages"
TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/jira-cli-pack.XXXXXX")"
STAGE="$TEMP_ROOT/packages"
NPM_CACHE="$TEMP_ROOT/npm-cache"
GLOBAL_PREFIX="$TEMP_ROOT/global"
NPX_DIR="$TEMP_ROOT/npx-workdir"
CLI_HOME="$TEMP_ROOT/home"
NPM_USERCONFIG="$TEMP_ROOT/npmrc"
cleanup() {
  local status=$?
  rm -rf "$TEMP_ROOT"
  exit "$status"
}
trap cleanup EXIT

[[ -x "$PNPM" ]] || { echo "未找到仓库内 pnpm：$PNPM" >&2; exit 1; }
[[ -d "$ROOT/.npm-cache/_cacache" ]] || { echo "未找到仓库 npm 缓存：$ROOT/.npm-cache/_cacache" >&2; exit 1; }
PKGS=(shared-ipc shared-telemetry core-config core-storage data-lifecycle mcp-client jira-client source-index llm-client agent-runtime task-core skill-runtime skill-engine report-engine duplicate-detector toolbox upgrade-manager app-main)

assert_package_version() {
  local package_json=$1
  local expected=$2
  local label=$3
  local actual
  actual=$(node -e 'const p=require(process.argv[1]); process.stdout.write(p.version)' "$package_json")
  [[ "$actual" == "$expected" ]] || {
    echo "$label 版本错误：期望 ${expected}，实际 ${actual}" >&2
    exit 1
  }
}

assert_banner_version() {
  local output=$1
  local expected=$2
  local label=$3
  grep -Fqx "@jira/app-main v${expected}（Jira 故障自愈 Agent：查单/分析/修复/走单全链路）" "$output" || {
    echo "$label 未输出预期版本横幅：$expected" >&2
    sed -n '1,6p' "$output" >&2
    exit 1
  }
}

echo "[1/5] 构建 workspace"
(cd "$ROOT" && "$PNPM" -r --if-present build)

echo "[2/5] 在临时 staging 中改写 workspace 依赖并 pack"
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
[[ "$actual" == "$expected" ]] || { echo "打包数量错误：期望 ${expected}，实际 ${actual}" >&2; exit 1; }

CLI_VERSION=$(node -e 'const p=require(process.argv[1]); process.stdout.write(p.version)' "$STAGE/app-main/package.json")
APP_TARBALL="$OUT/jira-app-main-$CLI_VERSION.tgz"
[[ -f "$APP_TARBALL" ]] || { echo "缺少 CLI tarball：$APP_TARBALL" >&2; exit 1; }

printf '[3/5] 准备隔离的 npm 缓存并从本地 tarball 执行临时全局安装\n'
mkdir -p "$NPM_CACHE" "$GLOBAL_PREFIX" "$NPX_DIR" "$CLI_HOME"
: >"$NPM_USERCONFIG"
cp -R "$ROOT/.npm-cache/_cacache" "$NPM_CACHE/_cacache"
HOME="$CLI_HOME" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" npm install --global --prefix "$GLOBAL_PREFIX" --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund "$APP_TARBALL" >/dev/null
GLOBAL_ROOT=$(HOME="$CLI_HOME" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" npm root --global --prefix "$GLOBAL_PREFIX")
GLOBAL_PACKAGE_JSON="$GLOBAL_ROOT/@jira/app-main/package.json"
GLOBAL_CLI="$GLOBAL_PREFIX/bin/jira-agent"
[[ -x "$GLOBAL_CLI" ]] || { echo "临时全局 CLI bin 未安装：$GLOBAL_CLI" >&2; exit 1; }
[[ -f "$GLOBAL_PACKAGE_JSON" ]] || { echo "临时全局包未安装：$GLOBAL_PACKAGE_JSON" >&2; exit 1; }
assert_package_version "$GLOBAL_PACKAGE_JSON" "$CLI_VERSION" "临时全局安装"

run_global_smoke() {
  local label=$1
  shift
  local output="$TEMP_ROOT/global-$label.log"
  echo "-- global $label --"
  HOME="$CLI_HOME" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" XDG_CONFIG_HOME="$CLI_HOME/.config" XDG_CACHE_HOME="$CLI_HOME/.cache" \
    "$GLOBAL_CLI" "$@" >"$output" 2>&1
  sed -n '1,6p' "$output"
}

echo "[4/5] 临时全局 CLI 冒烟"
run_global_smoke banner
assert_banner_version "$TEMP_ROOT/global-banner.log" "$CLI_VERSION" "临时全局 CLI"
run_global_smoke mcp-list mcp list
run_global_smoke skill-list skill list

printf '[5/5] 离线使用 npx 执行本地 tarball\n'
NPX_OUTPUT="$TEMP_ROOT/npx-banner.log"
(
  cd "$NPX_DIR"
  HOME="$CLI_HOME" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" XDG_CONFIG_HOME="$CLI_HOME/.config" XDG_CACHE_HOME="$CLI_HOME/.cache" \
    npx --yes --offline --cache "$NPM_CACHE" --package "$APP_TARBALL" -- jira-agent >"$NPX_OUTPUT" 2>&1
)
sed -n '1,6p' "$NPX_OUTPUT"
assert_banner_version "$NPX_OUTPUT" "$CLI_VERSION" "npx CLI"

npx_package_jsons=()
while IFS= read -r package_json; do
  npx_package_jsons+=("$package_json")
done < <(find "$NPM_CACHE/_npx" -type f -path '*/node_modules/@jira/app-main/package.json' -print 2>/dev/null | sort)
[[ ${#npx_package_jsons[@]} -eq 1 ]] || {
  echo "npx 安装的 @jira/app-main 数量错误：期望 1，实际 ${#npx_package_jsons[@]}" >&2
  exit 1
}
assert_package_version "${npx_package_jsons[0]}" "$CLI_VERSION" "npx tarball 安装"

echo "CLI 分发验证完成：全局安装使用本地 tarball，npx 离线复用该 artifact，版本 $CLI_VERSION"
