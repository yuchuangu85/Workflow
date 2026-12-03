/* global console */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const docsDir = path.join(root, "docs");
const failures = [];

const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
function listMarkdownFiles(directory, recursive = true) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory() && recursive) return listMarkdownFiles(entryPath);
    return entry.isFile() && entry.name.endsWith(".md") ? [entryPath] : [];
  });
}

const docsFiles = listMarkdownFiles(docsDir)
  .map((file) => path.relative(root, file).replaceAll(path.sep, "/"))
  .sort();
const packageMarkdownFiles = fs
  .readdirSync(path.join(root, "packages"), { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() && !["node_modules", "dist", "release", "resources"].includes(entry.name),
  )
  .flatMap((entry) => listMarkdownFiles(path.join(root, "packages", entry.name), false));
const markdownFiles = [...listMarkdownFiles(root, false), ...packageMarkdownFiles]
  .map((file) => path.relative(root, file).replaceAll(path.sep, "/"))
  .concat(docsFiles)
  .sort();
const docsIndex = "docs/README.md";

function fail(file, line, message) {
  failures.push(`${file}${line ? `:${line}` : ""} ${message}`);
}

function githubSlug(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function headingAnchors(text) {
  const counts = new Map();
  const anchors = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const base = githubSlug(match[1]);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

const anchorsByFile = new Map(markdownFiles.map((file) => [file, headingAnchors(read(file))]));

for (const relative of markdownFiles) {
  const text = read(relative);
  const lines = text.split(/\r?\n/);

  const fences = lines.filter((line) => /^\s*```/.test(line)).length;
  if (fences % 2 !== 0) fail(relative, 0, "代码围栏数量不是偶数");

  let currentH2;
  lines.forEach((line, index) => {
    const h2 = /^## (\d+)\./.exec(line);
    if (h2) currentH2 = h2[1];
    const h3 = /^### (\d+)\.(\d+)/.exec(line);
    if (h3 && currentH2 && h3[1] !== currentH2) {
      fail(relative, index + 1, `三级标题 ${h3[0]} 与当前二级标题 ${currentH2} 不一致`);
    }

    for (const match of line.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const rawTarget = match[1];
      if (/^(?:https?:|mailto:)/.test(rawTarget)) continue;
      const [filePart, rawAnchor] = rawTarget.split("#", 2);
      let targetFile = relative;
      if (filePart) {
        const resolved = path.resolve(root, path.dirname(relative), filePart);
        targetFile = path.relative(root, resolved).replaceAll(path.sep, "/");
        if (!fs.existsSync(resolved)) {
          fail(relative, index + 1, `相对链接不存在：${rawTarget}`);
          continue;
        }
      }
      if (!rawAnchor || !targetFile.endsWith(".md")) continue;
      let anchor;
      try {
        anchor = decodeURIComponent(rawAnchor).toLowerCase();
      } catch {
        fail(relative, index + 1, `相对锚点编码无效：${rawTarget}`);
        continue;
      }
      const targetAnchors = anchorsByFile.get(targetFile) ?? headingAnchors(read(targetFile));
      if (!targetAnchors.has(anchor)) fail(relative, index + 1, `相对锚点不存在：${rawTarget}`);
    }
  });
}

const indexLinks = new Set();
for (const match of read(docsIndex).matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
  const rawTarget = match[1];
  if (/^(?:https?:|mailto:|#)/.test(rawTarget)) continue;
  const [filePart] = rawTarget.split("#", 1);
  if (!filePart) continue;
  const resolved = path.resolve(root, path.dirname(docsIndex), filePart);
  const relative = path.relative(root, resolved).replaceAll(path.sep, "/");
  if (docsFiles.includes(relative)) indexLinks.add(relative);
}
for (const relative of docsFiles) {
  if (relative === docsIndex) continue;
  if (!indexLinks.has(relative)) fail(docsIndex, 0, `未索引 ${relative}`);
}

for (const stale of [
  "本仓库为设计文档仓库",
  "等待评审后进入 M1",
  "9 组 52 个变量",
  "17 个错误码",
  "15 + 2 补充",
  "10 个阶段 22 步",
  "任务挂起（可恢复）",
]) {
  for (const file of markdownFiles) {
    const text = read(file);
    const index = text.indexOf(stale);
    if (index >= 0) {
      const line = text.slice(0, index).split(/\r?\n/).length;
      fail(file, line, `包含已知过时表述：${stale}`);
    }
  }
}

if (read("docs/contracts/config-schema-spec.md").includes('"$defs": { "$ref": "#/$defs" }')) {
  fail("docs/contracts/config-schema-spec.md", 0, "包含无效的自引用 $defs 示例");
}

const protocolSource = read("packages/shared-ipc/src/protocol.ts");
const sourceErrorCodes = new Set(
  [...protocolSource.matchAll(/\|?\s*"(E_[A-Z_]+)"/g)].map((match) => match[1]),
);
for (const file of ["docs/contracts/ipc-protocol-spec.md", "docs/contracts/error-code-spec.md"]) {
  const codes = new Set(
    [...read(file).matchAll(/^\|\s+(E_[A-Z_]+)(?:（[^）]+）)?\s+\|/gm)].map((match) => match[1]),
  );
  const missing = [...sourceErrorCodes].filter((code) => !codes.has(code));
  const extra = [...codes].filter((code) => !sourceErrorCodes.has(code));
  if (missing.length || extra.length) {
    fail(
      file,
      0,
      `错误码表与源码不一致；缺少=${missing.join(",") || "无"}，多余=${extra.join(",") || "无"}`,
    );
  }
}

function stringsInExport(source, start, end) {
  const block = source.split(start, 2)[1]?.split(end, 1)[0] ?? "";
  return new Set(
    [...block.matchAll(/"([a-z][a-zA-Z0-9_]*\.[a-zA-Z0-9_.]+)"/g)].map((match) => match[1]),
  );
}

const channelSource = read("packages/shared-ipc/src/channels.ts");
const channels = stringsInExport(channelSource, "export const CHANNELS", "export const TOPICS");
const topics = stringsInExport(
  channelSource,
  "export const TOPICS",
  "export const CHANNEL_NAME_PATTERN",
);
const handlerSource = read("packages/app-main/src/handlers.ts");
const registeredHandlers = new Set(
  [...handlerSource.matchAll(/ipcMain\.handle\("([^"]+)"/g)].map((match) => match[1]),
);
// AgentRun has a strict shared operation registry installed by the composition root.
// Count actual register() calls, not arbitrary schema names or documentation text.
if (/registerAgentRunHandlers\(\s*ipcMain,/.test(handlerSource)) {
  const agentRunHandlerSource = read("packages/app-main/src/agent-run-ipc.ts");
  const agentRunChannelBlock = channelSource.split("agentRun:", 2)[1]?.split("},", 1)[0] ?? "";
  const names = new Map([...agentRunChannelBlock.matchAll(/(\w+):\s*"([^"]+)"/g)].map((match) => [match[1], match[2]]));
  for (const match of agentRunHandlerSource.matchAll(/register\(channels\.(\w+),/g)) {
    const name = names.get(match[1]);
    if (name) registeredHandlers.add(name);
  }
}
// These desktop surfaces register typed channel maps from the composition root.
for (const [register, filename, group, channelMap] of [
  ["registerAiSettingsHandlers", "ai-settings.ts", "aiSettings", "AI_SETTINGS_CHANNELS"],
  ["registerTicketChatHandlers", "ticket-chat.ts", "ticketChat", "TICKET_CHAT_CHANNELS"],
]) {
  if (!handlerSource.includes(`${register}(ipcMain,`)) continue;
  const source = read(`packages/app-main/src/${filename}`);
  const block = channelSource.split(`${group}:`, 2)[1]?.split("},", 1)[0] ?? "";
  const names = new Map([...block.matchAll(/(\w+):\s*"([^"]+)"/g)].map((match) => [match[1], match[2]]));
  for (const match of source.matchAll(new RegExp(`ipc\\.handle\\(\\s*${channelMap}\\.(\\w+),`, "g"))) {
    const name = names.get(match[1]);
    if (name) registeredHandlers.add(name);
  }
}
// The same schema/handler boundary is used by the desktop and external Fix transports.
if (/registerJiraFixHandlers\(\s*ipcMain,/.test(handlerSource)) {
  const fixSource = read("packages/app-main/src/jira-fix-ipc.ts");
  for (const match of fixSource.matchAll(/register\("(\w+)",/g)) registeredHandlers.add(`fix.${match[1]}`);
}
if (/registerJiraFixWriteHandlers\(\s*ipcMain,/.test(handlerSource)) {
  const fixSource = read("packages/app-main/src/jira-fix-ipc.ts");
  for (const match of fixSource.matchAll(/register<\w+>\("(fix\.write\w+)",/g)) registeredHandlers.add(match[1]);
}
if (/registerConversationHandlers\(\s*ipcMain,/.test(handlerSource)) {
  const source = read("packages/app-main/src/jira-fix-ipc.ts");
  for (const m of source.matchAll(/register<\w+>\("(conversation\.\w+)",/g)) registeredHandlers.add(m[1]);
}
const appMainSource = fs
  .readdirSync(path.join(root, "packages/app-main/src"))
  .filter((file) => file.endsWith(".ts"))
  .map((file) => read(`packages/app-main/src/${file}`))
  .join("\n");
// onEvent 有可选（onEvent?.(...)）和必填（deps.onEvent(...)）两种调用形态，都算生产发送点。
const topicExportBlock =
  channelSource
    .split("export const TOPICS", 2)[1]
    ?.split("export const CHANNEL_NAME_PATTERN", 1)[0] ?? "";
const topicNamesByKey = new Map(
  [...topicExportBlock.matchAll(/(\w+):\s*"([^"]+)"/g)].map((match) => [match[1], match[2]]),
);
const emittedCandidates = new Set([
  ...[...appMainSource.matchAll(/(?:broadcast|onEvent\??\.?|this\.emit)\("([^"]+)"/g)].map(
    (match) => match[1],
  ),
  ...[...appMainSource.matchAll(/(?:broadcast|onEvent\??\.?|this\.emit)\(TOPICS\.(\w+)/g)]
    .map((match) => topicNamesByKey.get(match[1]))
    .filter((topic) => topic !== undefined),
]);
const emittedTopics = new Set([...emittedCandidates].filter((topic) => topics.has(topic)));

function sortedDifference(left, right) {
  return [...left].filter((value) => !right.has(value)).sort();
}

function parseDeclaredDifference(text, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^- ${escaped}：(.+)$`, "m").exec(text);
  if (!match) return undefined;
  if (match[1].trim() === "无") return [];
  return match[1]
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .sort();
}

const ipcDoc = read("docs/contracts/ipc-protocol-spec.md");
for (const [label, actual] of [
  ["常量中未注册 handler", sortedDifference(channels, registeredHandlers)],
  ["已注册但未进入 CHANNELS", sortedDifference(registeredHandlers, channels)],
  ["TOPICS 中尚无生产发送点", sortedDifference(topics, emittedTopics)],
  ["已有生产发送点但未进入 TOPICS", sortedDifference(emittedCandidates, topics)],
]) {
  const declared = parseDeclaredDifference(ipcDoc, label);
  if (!declared) {
    fail("docs/contracts/ipc-protocol-spec.md", 0, `缺少覆盖差异声明：${label}`);
  } else if (declared.join("\n") !== actual.join("\n")) {
    fail(
      "docs/contracts/ipc-protocol-spec.md",
      0,
      `${label} 与源码不一致；文档=${declared.join(",") || "无"}，源码=${actual.join(",") || "无"}`,
    );
  }
}

const typeAliases = { S: "string", SA: "string[]", N: "number", B: "boolean" };
const catalogSource = read("packages/skill-engine/src/catalog.ts");
const catalogBlock =
  catalogSource
    .split("export const VARIABLE_CATALOG", 2)[1]
    ?.split("export function isKnownVariable", 1)[0] ?? "";
const sourceVariables = new Map();
for (const match of catalogBlock.matchAll(/"([a-zA-Z][a-zA-Z0-9.]*)":\s*\{([\s\S]*?)\},/g)) {
  const type = /type:\s*(SA|S|N|B)/.exec(match[2])?.[1];
  const scope = /scope:\s*"(all|commit|transition)"/.exec(match[2])?.[1];
  if (type && scope) sourceVariables.set(match[1], { type: typeAliases[type], scope });
}

const variableDoc = read("docs/contracts/skill-variable-catalog.md");
const documentedVariables = new Map();
let variableScope;
for (const line of variableDoc.split(/\r?\n/)) {
  const heading = /^## (?:[2-9]|10)\..*scope=(all|commit|transition)/.exec(line);
  if (heading) variableScope = heading[1];
  const row = /^\|\s+\$([a-zA-Z][a-zA-Z0-9.]*)\s+\|\s+(string\[\]|string|number|boolean)\s+\|/.exec(
    line,
  );
  if (row) documentedVariables.set(row[1], { type: row[2], scope: variableScope });
}

for (const [name, expected] of sourceVariables) {
  const actual = documentedVariables.get(name);
  if (!actual) {
    fail("docs/contracts/skill-variable-catalog.md", 0, `缺少变量：${name}`);
  } else if (actual.type !== expected.type || actual.scope !== expected.scope) {
    fail(
      "docs/contracts/skill-variable-catalog.md",
      0,
      `变量 ${name} 不一致；文档=${actual.type}/${actual.scope}，源码=${expected.type}/${expected.scope}`,
    );
  }
}
for (const name of documentedVariables.keys()) {
  if (!sourceVariables.has(name))
    fail("docs/contracts/skill-variable-catalog.md", 0, `文档存在源码外变量：${name}`);
}

const testCatalog = read("docs/quality/test-case-catalog.md");
const testCounts = {
  unit: new Set([...testCatalog.matchAll(/\|\s+(U-[A-Z]+-\d+)\s+\|/g)].map((match) => match[1]))
    .size,
  integration: new Set(
    [...testCatalog.matchAll(/\|\s+(I-[A-Z]+-\d+)\s+\|/g)].map((match) => match[1]),
  ).size,
  e2e: new Set([...testCatalog.matchAll(/\|\s+(E2E-\d+)\s+\|/g)].map((match) => match[1])).size,
};
for (const [kind, count] of Object.entries(testCounts)) {
  const label = { unit: "单元", integration: "集成", e2e: "E2E" }[kind];
  if (!testCatalog.includes(`${label}用例（${count} 条）`)) {
    fail("docs/quality/test-case-catalog.md", 0, `${label}用例汇总数量未与表格一致：${count}`);
  }
}

for (const file of [
  "docs/design/task-queue-concurrency.md",
  "docs/design/task-scheduler-design.md",
  "docs/quality/evaluation-benchmark.md",
  "docs/governance/case-library-governance.md",
]) {
  if (!/planned|未实现/.test(read(file))) fail(file, 0, "缺少 planned/未实现状态声明");
}

if (failures.length) {
  console.error(`文档校验失败（${failures.length} 项）：`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(
  `文档校验通过：${markdownFiles.length} 份 Markdown，错误码 ${sourceErrorCodes.size} 个，Channel ${channels.size} 个，Topic ${topics.size} 个，Skill 变量 ${sourceVariables.size} 个。`,
);
