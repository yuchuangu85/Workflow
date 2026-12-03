#!/usr/bin/env bash
# CLI 分发验证：构建可搬运的单一 bundle → 在断网、空缓存环境中全局安装与 npx 冒烟。
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PNPM="$ROOT/node_modules/.bin/pnpm"
OUT="$ROOT/dist-packages"
TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/jira-cli-pack.XXXXXX")"
STAGE="$TEMP_ROOT/packages"
COMPONENT_TARBALLS="$TEMP_ROOT/component-tarballs"
VERIFY_EXTRACT="$TEMP_ROOT/verify-extract"
RELOCATED="$TEMP_ROOT/relocated"
GLOBAL_PREFIX="$TEMP_ROOT/global"
GLOBAL_NPM_CACHE="$TEMP_ROOT/global-npm-cache"
NPX_NPM_CACHE="$TEMP_ROOT/npx-npm-cache"
NPX_DIR="$TEMP_ROOT/npx-workdir"
CLI_HOME="$TEMP_ROOT/home"
NPM_USERCONFIG="$TEMP_ROOT/npmrc"
PKGS=(shared-ipc shared-telemetry core-config core-storage data-lifecycle mcp-client jira-client source-index llm-client agent-runtime task-core skill-runtime skill-engine report-engine duplicate-detector toolbox upgrade-manager jira-agent-kernel app-main)

cleanup() {
  local status=$?
  python3 - "$TEMP_ROOT" <<'PY_CLEANUP'
import shutil
import sys
shutil.rmtree(sys.argv[1], ignore_errors=True)
PY_CLEANUP
  exit "$status"
}
trap cleanup EXIT

[[ -x "$PNPM" ]] || { echo "未找到仓库内 pnpm：$PNPM" >&2; exit 1; }
[[ -d "$ROOT/.npm-cache/_cacache" ]] || { echo "未找到仓库 npm 缓存：$ROOT/.npm-cache/_cacache" >&2; exit 1; }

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

prepare_output() {
  python3 - "$OUT" <<'PY_OUTPUT'
import pathlib
import shutil
import sys
out = pathlib.Path(sys.argv[1])
shutil.rmtree(out, ignore_errors=True)
out.mkdir(parents=True, exist_ok=True)
PY_OUTPUT
}

printf '[1/6] 构建 workspace\n'
(cd "$ROOT" && "$PNPM" -r --if-present build)

printf '[2/6] 构建脱离 workspace/file 引用的运行时 staging\n'
prepare_output
mkdir -p "$STAGE" "$COMPONENT_TARBALLS" "$VERIFY_EXTRACT" "$RELOCATED" "$GLOBAL_PREFIX" "$GLOBAL_NPM_CACHE" "$NPX_NPM_CACHE" "$NPX_DIR" "$CLI_HOME"

ROOT="$ROOT" STAGE="$STAGE" node <<'NODE_STAGE'
const fs = require("node:fs");
const path = require("node:path");

const root = process.env.ROOT;
const stage = process.env.STAGE;
const packageDirs = fs.readdirSync(path.join(root, "packages")).filter((dir) => fs.existsSync(path.join(root, "packages", dir, "package.json"))).sort();
const packages = packageDirs.map((dir) => {
  const source = path.join(root, "packages", dir);
  const json = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
  return { dir, source, json };
});
const versions = new Map(packages.map(({ json }) => [json.name, json.version]));

for (const { dir, source, json } of packages) {
  const destination = path.join(stage, dir);
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(path.join(source, "dist"), path.join(destination, "dist"), { recursive: true });
  if (fs.existsSync(path.join(source, "schema"))) fs.cpSync(path.join(source, "schema"), path.join(destination, "schema"), { recursive: true });
  if (json.name === "@jira/app-main") {
    fs.cpSync(path.join(source, "resources", "builtin-skills"), path.join(destination, "resources", "builtin-skills"), { recursive: true });
    fs.cpSync(path.join(source, "resources", "jira-agent-skills"), path.join(destination, "resources", "jira-agent-skills"), { recursive: true });
  }

  json.private = false;
  delete json.devDependencies;
  for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, spec] of Object.entries(json[section] ?? {})) {
      if (typeof spec !== "string" || !spec.startsWith("workspace:")) continue;
      const version = versions.get(name);
      if (!version) throw new Error(`workspace dependency is not staged: ${json.name} -> ${name}`);
      json[section][name] = version;
    }
  }
  json.files = fs.existsSync(path.join(destination, "schema")) ? ["dist", "schema"] : ["dist"];
  if (json.name === "@jira/app-main") json.files.push("resources/builtin-skills", "resources/jira-agent-skills");
  if (json.name === "@jira/app-main") json.bundleDependencies = Object.keys(json.dependencies ?? {}).sort();
  fs.writeFileSync(path.join(destination, "package.json"), JSON.stringify(json, null, 2) + "\n");
}
NODE_STAGE

printf '[3/6] 打包内部与 app-main 直接运行时依赖，装配 bundled runtime\n'
for package in "${PKGS[@]}"; do
  [[ "$package" == "app-main" ]] && continue
  (cd "$STAGE/$package" && npm pack --cache "$ROOT/.npm-cache" --pack-destination "$COMPONENT_TARBALLS" >/dev/null)
done

# app-main 的直接外部运行时依赖也从已安装的精确版本构建 tarball，避免 staging 阶段依赖 registry。
while IFS=$'\t' read -r name source; do
  [[ -n "$name" && -d "$source" ]] || { echo "无法定位已安装的运行时依赖：$name" >&2; exit 1; }
  npm pack --json --pack-destination "$COMPONENT_TARBALLS" "$source" >/dev/null
done < <(ROOT="$ROOT" node <<'NODE_EXTERNALS'
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.ROOT;
const app = JSON.parse(fs.readFileSync(path.join(root, "packages", "app-main", "package.json"), "utf8"));
for (const [name, spec] of Object.entries(app.dependencies ?? {})) {
  if (typeof spec === "string" && spec.startsWith("workspace:")) continue;
  const installed = path.join(root, "packages", "app-main", "node_modules", ...name.split("/"));
  if (!fs.existsSync(installed)) throw new Error(`missing installed runtime dependency: ${name}`);
  console.log(`${name}\t${fs.realpathSync(installed)}`);
}
NODE_EXTERNALS
)

STAGE="$STAGE" COMPONENT_TARBALLS="$COMPONENT_TARBALLS" ROOT="$ROOT" node <<'NODE_INSTALL_METADATA'
const fs = require("node:fs");
const path = require("node:path");
const stage = process.env.STAGE;
const componentTarballs = process.env.COMPONENT_TARBALLS;
const root = process.env.ROOT;
const appFile = path.join(stage, "app-main", "package.json");
const app = JSON.parse(fs.readFileSync(appFile, "utf8"));
const final = JSON.stringify(app, null, 2) + "\n";
const packageTarballs = new Map();
for (const file of fs.readdirSync(componentTarballs)) {
  if (!file.endsWith(".tgz")) continue;
  const names = fs.readdirSync(stage);
  for (const dir of names) {
    const candidate = JSON.parse(fs.readFileSync(path.join(stage, dir, "package.json"), "utf8"));
    const expected = `${candidate.name.replace(/^@/, "").replace("/", "-")}-${candidate.version}.tgz`;
    if (file === expected) packageTarballs.set(candidate.name, path.join(componentTarballs, file));
  }
}
const sourceApp = JSON.parse(fs.readFileSync(path.join(root, "packages", "app-main", "package.json"), "utf8"));
for (const [name, spec] of Object.entries(sourceApp.dependencies ?? {})) {
  if (typeof spec === "string" && spec.startsWith("workspace:")) continue;
  const installed = path.join(root, "packages", "app-main", "node_modules", ...name.split("/"));
  const external = JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8"));
  const expected = `${external.name.replace(/^@/, "").replace("/", "-")}-${external.version}.tgz`;
  const tarball = path.join(componentTarballs, expected);
  if (!fs.existsSync(tarball)) throw new Error(`missing packed direct runtime dependency: ${name}`);
  packageTarballs.set(name, tarball);
}
for (const [name] of Object.entries(app.dependencies ?? {})) {
  const tarball = packageTarballs.get(name);
  if (!tarball) continue;
  app.dependencies[name] = `file:${tarball}`;
}
fs.writeFileSync(path.join(stage, "app-main", "package.final.json"), final);
fs.writeFileSync(appFile, JSON.stringify(app, null, 2) + "\n");
NODE_INSTALL_METADATA

(
  cd "$STAGE/app-main"
  # 构建机可用缓存或 registry 解析完整的生产依赖图；最终产物验证阶段必须是空缓存且 --offline。
  npm install --prefer-offline --cache "$ROOT/.npm-cache" --omit=dev --ignore-scripts --package-lock=false --no-audit --no-fund >/dev/null
  mv package.final.json package.json
)

CLI_VERSION=$(node -e 'const p=require(process.argv[1]); process.stdout.write(p.version)' "$STAGE/app-main/package.json")
(
  cd "$STAGE/app-main"
  npm pack --cache "$ROOT/.npm-cache" --pack-destination "$OUT" >/dev/null
)
APP_TARBALL="$OUT/jira-app-main-$CLI_VERSION.tgz"
[[ -f "$APP_TARBALL" ]] || { echo "缺少 CLI bundle：$APP_TARBALL" >&2; exit 1; }

printf '[4/6] 检查 bundle 元数据与打包依赖闭包\n'
tar -xzf "$APP_TARBALL" -C "$VERIFY_EXTRACT"
ROOT="$ROOT" PACKAGE_DIR="$VERIFY_EXTRACT/package" node <<'NODE_VERIFY_PACKAGE'
const fs = require("node:fs");
const path = require("node:path");
const packageDir = process.env.PACKAGE_DIR;
const root = process.env.ROOT;
const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
const dependencies = Object.entries(pkg.dependencies ?? {});
const invalid = dependencies.filter(([, spec]) => typeof spec !== "string" || spec.startsWith("workspace:") || spec.startsWith("file:") || spec.includes(root));
if (invalid.length > 0) throw new Error(`bundle has non-relocatable dependencies: ${invalid.map(([name, spec]) => `${name}=${spec}`).join(", ")}`);
const bundled = new Set(pkg.bundleDependencies ?? pkg.bundledDependencies ?? []);
const missingBundles = dependencies.map(([name]) => name).filter((name) => !bundled.has(name));
if (missingBundles.length > 0) throw new Error(`bundleDependencies misses runtime dependencies: ${missingBundles.join(", ")}`);
const missingInstalled = dependencies.map(([name]) => path.join(packageDir, "node_modules", ...name.split("/"))).filter((entry) => !fs.existsSync(entry));
if (missingInstalled.length > 0) throw new Error(`packed bundle omits runtime dependencies: ${missingInstalled.join(", ")}`);
const builtinSource = path.join(root, "packages", "app-main", "resources", "builtin-skills");
const builtinPacked = path.join(packageDir, "resources", "builtin-skills");
for (const entry of fs.readdirSync(builtinSource, { recursive: true })) {
  const sourceFile = path.join(builtinSource, entry);
  if (!fs.lstatSync(sourceFile).isFile()) continue;
  const packedFile = path.join(builtinPacked, entry);
  if (!fs.existsSync(packedFile) || !fs.readFileSync(sourceFile).equals(fs.readFileSync(packedFile))) {
    throw new Error(`packed bundle omits or changes builtin Skill resource: ${entry}`);
  }
}
const canonicalSource = path.join(root, "packages", "app-main", "resources", "jira-agent-skills", "jira-log-downloader");
const canonicalPacked = path.join(packageDir, "resources", "jira-agent-skills", "jira-log-downloader");
for (const entry of ["SKILL.md", "scripts/jira_log_downloader.py", "manifest.json"]) {
  const target = path.join(canonicalPacked, entry);
  if (!fs.existsSync(target) || !fs.readFileSync(path.join(canonicalSource, entry)).equals(fs.readFileSync(target))) {
    throw new Error(`packed bundle omits or changes canonical download Skill: ${entry}`);
  }
}
for (const entry of fs.readdirSync(packageDir, { recursive: true })) {
  if (entry.endsWith("package.json")) {
    const content = fs.readFileSync(path.join(packageDir, entry), "utf8");
    if (content.includes("workspace:") || content.includes(root)) throw new Error(`packed metadata retains workspace/build-machine reference: ${entry}`);
  }
}
NODE_VERIFY_PACKAGE
node "$ROOT/scripts/verify-managed-package.mjs" "$VERIFY_EXTRACT/package"

RELOCATED_TARBALL="$RELOCATED/jira-app-main-$CLI_VERSION.tgz"
cp "$APP_TARBALL" "$RELOCATED_TARBALL"
: >"$NPM_USERCONFIG"
printf 'registry=http://127.0.0.1:9/\n' >>"$NPM_USERCONFIG"

printf '[5/6] 断网、空缓存条件下全局安装并冒烟\n'
HOME="$CLI_HOME" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" NPM_CONFIG_UPDATE_NOTIFIER=false \
  npm install --global --offline --prefix "$GLOBAL_PREFIX" --cache "$GLOBAL_NPM_CACHE" --no-audit --no-fund "$RELOCATED_TARBALL" >/dev/null
GLOBAL_ROOT=$(HOME="$CLI_HOME" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" npm root --global --prefix "$GLOBAL_PREFIX")
GLOBAL_PACKAGE_JSON="$GLOBAL_ROOT/@jira/app-main/package.json"
GLOBAL_CLI="$GLOBAL_PREFIX/bin/jira-agent"
[[ -x "$GLOBAL_CLI" ]] || { echo "断网全局安装未生成 CLI：$GLOBAL_CLI" >&2; exit 1; }
[[ -f "$GLOBAL_PACKAGE_JSON" ]] || { echo "断网全局安装缺少 package.json：$GLOBAL_PACKAGE_JSON" >&2; exit 1; }
assert_package_version "$GLOBAL_PACKAGE_JSON" "$CLI_VERSION" "断网全局安装"

# Resolve only the relocated installation; no checkout path, Codex home, or network is needed.
PACKAGE_DIR="$GLOBAL_ROOT/@jira/app-main" SKILL_VERIFY_HOME="$CLI_HOME/skill-verification" node <<'NODE_VERIFY_BUILTIN_SKILLS'
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const packageDir = process.env.PACKAGE_DIR;
const home = process.env.SKILL_VERIFY_HOME;
const installedRequire = createRequire(path.join(packageDir, "package.json"));
const { ensureBuiltinApplicationSkills } = installedRequire("./dist/builtin-application-skills.js");
const { SkillRootStore } = installedRequire("@jira/core-config");
const { LocalSkillCatalog } = installedRequire("@jira/skill-runtime");
const configFile = path.join(home, "config.json");
const result = ensureBuiltinApplicationSkills(home, configFile);
const store = new SkillRootStore(configFile);
const entries = new LocalSkillCatalog(store).scan().entries;
for (const name of ["jira-log-downloader", "offline-report"]) {
  if (!entries.some((entry) => entry.name === name && entry.status === "ready")) throw new Error(`installed builtin Skill unavailable: ${name}`);
}
const demo = entries.find((entry) => entry.name === "offline-report");
if (demo.tools.length !== 1 || !demo.resources.references || !demo.resources.assets || !demo.resources.scripts) throw new Error("installed demo Skill is incomplete");
if (store.list().some((root) => root.trustLevel !== "read-only")) throw new Error("builtin Skills must not receive code execution trust");
if (!fs.existsSync(path.join(result.rootDirectory, "offline-report", "requirements.txt"))) throw new Error("installed demo requirements missing");
console.log("Relocated builtin Skills verified: instructions, scripts, references, assets; read-only by default.");
NODE_VERIFY_BUILTIN_SKILLS

run_global_smoke() {
  local label=$1
  shift
  local output="$TEMP_ROOT/global-$label.log"
  HOME="$CLI_HOME" MX_AGENT_HOME="$CLI_HOME/agent-home" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" XDG_CONFIG_HOME="$CLI_HOME/.config" XDG_CACHE_HOME="$CLI_HOME/.cache" \
    "$GLOBAL_CLI" "$@" >"$output" 2>&1
  sed -n '1,6p' "$output"
}
run_global_smoke banner
assert_banner_version "$TEMP_ROOT/global-banner.log" "$CLI_VERSION" "断网全局 CLI"
run_global_smoke mcp-list mcp list
run_global_smoke skill-list skill list

printf '[6/6] 以独立空缓存断网 npx 执行已迁移的 bundle\n'
NPX_OUTPUT="$TEMP_ROOT/npx-banner.log"
(
  cd "$NPX_DIR"
  HOME="$CLI_HOME" MX_AGENT_HOME="$CLI_HOME/agent-home" NPM_CONFIG_USERCONFIG="$NPM_USERCONFIG" NPM_CONFIG_UPDATE_NOTIFIER=false XDG_CONFIG_HOME="$CLI_HOME/.config" XDG_CACHE_HOME="$CLI_HOME/.cache" \
    npx --yes --offline --cache "$NPX_NPM_CACHE" --package "$RELOCATED_TARBALL" -- jira-agent >"$NPX_OUTPUT" 2>&1
)
sed -n '1,6p' "$NPX_OUTPUT"
assert_banner_version "$NPX_OUTPUT" "$CLI_VERSION" "断网 npx CLI"

printf 'CLI bundle 验证完成：已迁移 artifact 在断网、独立空缓存的全局安装和 npx 中通过，版本 %s\n' "$CLI_VERSION"
