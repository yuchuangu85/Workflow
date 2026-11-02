import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";

const agentRoot = fileURLToPath(new URL("../", import.meta.url));
const read = relative => fs.readFileSync(path.join(agentRoot, relative), "utf8");
const bugfixPath = "skills/jira-bugfix/SKILL.md";
const releasePath = "skills/jira-ready-to-release/SKILL.md";
const commitPath = "skills/git-commit/SKILL.md";
const downloadPath = "skills/jira-download/SKILL.md";
const pythonDownloadReference = "skills/jira-download/references/python-downloader.md";
const proguardPath = "skills/proguard/SKILL.md";
const recordPath = "skills/bugfix-record/SKILL.md";

test("bugfix keeps repair and explicit comments but routes Jira transitions to the release skill", () => {
  const instructions = read(bugfixPath);
  assert.match(instructions, /^name: bugfix$/m);
  assert.match(instructions, /jira-ready-to-release/);
  assert.match(instructions, /步骤 7：添加评论/);
  assert.doesNotMatch(instructions, /# 二、走单流程|## 处理人保护规则|--preset ready_to_release/);
  assert.match(instructions, /bugfix-record/);
  assert.doesNotMatch(instructions, /doc\/bugfix\/bugfix_|append_to_bugfix_md|用户修复记录文件规则|追加用户修复记录|bugfix-get/);
  assert.match(instructions, /the comment add by ai/);
});

test("local repair records have an independent skill and Agent routing", () => {
  const instructions = read(recordPath);
  assert.match(instructions, /^name: bugfix-record$/m);
  for (const required of ["append --from-file", "get <defectID>", "scripts/bugfix_records.py", "--bugfix-file", "--bugfix-user", "Root Cause", "不访问 Jira"]) {
    assert.ok(instructions.includes(required), `record skill must describe ${required}`);
  }
  for (const relative of [recordPath, bugfixPath, releasePath, "AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md", "prompts/bugfix.md"]) {
    const document = read(relative);
    assert.ok(document.includes("bugfix-record"), `${relative} must route record requests separately`);
    for (const match of document.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
      const file = path.resolve(agentRoot, path.dirname(relative), decodeURIComponent(target.split("#")[0]));
      assert.ok(fs.existsSync(file), `${relative} references a missing file: ${target}`);
    }
  }
  const config = JSON.parse(read("config.example.json"));
  assert.equal(config.skills["bugfix-record"], undefined);
});

test("release skill owns both workflow types and the existing completion safeguards", () => {
  const instructions = read(releasePath);
  assert.match(instructions, /^name: jira-ready-to-release$/m);
  for (const required of ["Defect_new", "READY TO RELEASE", "Opened,Resolve,Verified_SW", "assignee", "customfield_17854", "VAL Refuse", "allowedValues", "bugfix-set-testissue", "--bugfix-file", "unknown"]) {
    assert.ok(instructions.includes(required), `release instructions must preserve ${required}`);
  }
  assert.match(instructions, /chain.*没有.*--comment/);
  assert.match(instructions, /显式|明确/);
  assert.match(instructions, /不得报告走单成功/);
});

test("release skill owns its scripts and presets and all local Markdown links resolve", () => {
  const instructions = read(releasePath);
  assert.match(instructions, /\]\(scripts\/jira_actions\.py\)/);
  assert.match(instructions, /\]\(scripts\/presets\.json\)/);
  assert.doesNotMatch(instructions, /\.\.\/jira-bugfix\/scripts\//);
  assert.equal(fs.existsSync(path.join(agentRoot, "skills/jira-bugfix/scripts/jira_actions.py")), false);
  assert.equal(fs.existsSync(path.join(agentRoot, "skills/jira-bugfix/scripts/presets.json")), false);
  assert.ok(fs.statSync(path.join(agentRoot, "skills/jira-bugfix/scripts/bugfix_actions.py")).isFile());
  const presets = JSON.parse(read("skills/jira-ready-to-release/scripts/presets.json"));
  for (const preset of ["accept", "resolve", "verified_sw", "ready_to_release"]) {
    assert.ok(presets[preset], `release preset ${preset} must remain available`);
  }
  for (const relative of [bugfixPath, releasePath, "AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md"]) {
    for (const match of read(relative).matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
      const file = path.resolve(agentRoot, path.dirname(relative), decodeURIComponent(target.split("#")[0]));
      assert.ok(fs.existsSync(file), `${relative} references a missing file: ${target}`);
    }
  }
});

test("Agent and skill instructions use independent bugfix and release script packages", () => {
  for (const relative of ["AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md"]) {
    const instructions = read(relative);
    assert.ok(instructions.includes("jira-ready-to-release/scripts/jira_actions.py"), `${relative} must locate the independent release script`);
    assert.ok(instructions.includes("jira-bugfix/scripts/bugfix_actions.py"), `${relative} must locate the limited bugfix script`);
    assert.ok(!instructions.includes("jira-bugfix/scripts/jira_actions.py"), `${relative} retains a removed script path`);
    assert.ok(!instructions.includes("jira-bugfix/scripts/presets.json"), `${relative} retains the release presets under bugfix`);
  }
  const instructions = read(bugfixPath);
  assert.match(instructions, /scripts\/bugfix_actions\.py/);
  assert.doesNotMatch(instructions, /\]\(scripts\/jira_actions\.py\)|^JA=|显式共享|共享脚本仍保留/m);
});

test("Agent documentation and the material-only stage name the independent release skill", () => {
  for (const relative of ["AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md", "prompts/bugfix.md"]) {
    assert.match(read(relative), /jira-ready-to-release/, `${relative} must describe the split`);
  }
  const instructions = read("AGENT.md");
  assert.match(instructions, /--confirm/);
  assert.match(instructions, /TaskEffects\/Gate/);
  assert.match(read("prompts/bugfix.md"), /只准备资料/);
});

test("default configuration does not turn the release instructions into a write executor", () => {
  const config = JSON.parse(read("config.example.json"));
  assert.equal(config.skills.bugfix.path, "prompts/bugfix.md");
  assert.equal(config.skills.transition, undefined);
});

test("a release instruction without a real command is rejected by the transition configuration", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jira-release-config-"));
  try {
    const file = path.join(directory, "config.json");
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, skills: { transition: { path: path.join(agentRoot, releasePath) } } }));
    assert.throws(() => loadConfig(file), /transition 必须使用真实 command 适配器/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("git-commit replaces Jira-specific commit discovery without requiring an issue", () => {
  assert.ok(fs.existsSync(path.join(agentRoot, commitPath)), "git-commit instructions must exist");
  assert.equal(fs.existsSync(path.join(agentRoot, "skills/jira-commit/SKILL.md")), false);
  assert.match(read(commitPath), /^name: git-commit$/m);
  const instructions = read(commitPath) + read("skills/git-commit/references/commit-scope.md");
  assert.match(instructions, /不依赖工单号/);
  assert.match(instructions, /不查询或写入 Jira/);
  assert.doesNotMatch(instructions, /\{\{JIRA_ID\}\}|\{\{JIRA_TITLE\}\}|\/rest\/api\/|JIRA_API_TOKEN|JIRA_PAT/);
});

test("git-commit limits staging to code and preserves other changes and authorization", () => {
  const instructions = read(commitPath) + read("skills/git-commit/references/commit-scope.md");
  for (const required of ["git status", "git diff --cached", "git add --", "git diff --cached --check", "git commit -F", "文档", "日志", "明确要求", "不推送", "无关改动", "用户暂存"]) {
    assert.ok(instructions.includes(required), `code-only commit instructions must include ${required}`);
  }
  assert.match(instructions, /不能明确隔离.*停止提交/);
  assert.match(instructions, /只要求生成提交说明.*不执行.*commit/);
});

test("generic commit template does not carry Jira placeholders or ticket-closing actions", () => {
  const template = read("skills/git-commit/templates/commit-message.txt");
  assert.equal(template, "{{SUBJECT}}\n\n{{BODY}}\n");
  assert.doesNotMatch(template, /JIRA|Closes|Root Cause|TCT-/);
});

test("Agent and related skills route code commits to git-commit with no stale name or link", () => {
  const files = ["AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md", "prompts/bugfix.md", bugfixPath, releasePath, "skills/jira-update/SKILL.md", "skills/jira-update/references/shared-inputs.md", commitPath, "skills/git-commit/references/commit-scope.md"];
  for (const relative of files) {
    const instructions = read(relative);
    assert.ok(instructions.includes("git-commit"), `${relative} must describe code-only commit routing`);
    assert.ok(!instructions.includes("jira-commit"), `${relative} must not route to the old skill name`);
    for (const match of instructions.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
      const file = path.resolve(agentRoot, path.dirname(relative), decodeURIComponent(target.split("#")[0]));
      assert.ok(fs.existsSync(file), `${relative} references a missing file: ${target}`);
    }
  }
  assert.doesNotMatch(read("skills/jira-update/references/shared-inputs.md"), /两个技能.*必须复用/);
  assert.match(read(releasePath), /不调用.*submit-resolve/);
});

test("Jira log and video downloads use one canonical skill without changing the default adapter", () => {
  assert.equal(fs.existsSync(path.join(agentRoot, "skills/jira-log-downloader/SKILL.md")), false);
  const instructions = read(downloadPath);
  assert.match(instructions, /^name: jira-download$/m);
  assert.match(instructions, /日志/);
  assert.match(instructions, /视频/);
  for (const relative of ["download.mjs", "scripts/jira_log_downloader.py", "scripts/log_filter.py", "scripts/log_filter.bat", "references/python-downloader.md"]) {
    assert.ok(fs.statSync(path.join(agentRoot, "skills/jira-download", relative)).isFile(), `merged resource must exist: ${relative}`);
  }
  const config = JSON.parse(read("config.example.json"));
  assert.deepEqual(config.skills.download, {
    path: downloadPath,
    command: "node",
    args: ["{agentRoot}/skills/jira-download/download.mjs"],
  });
});

test("optional Python downloads do not replace the bounded JSON adapter or raw evidence", () => {
  const instructions = read(downloadPath);
  const reference = read(pythonDownloadReference);
  for (const required of ["download.mjs", "unavailable", "同源", "原始", "不会自动回退"]) {
    assert.ok(instructions.includes(required), `default download boundary must include ${required}`);
  }
  for (const required of ["Python CLI", "--list-only", "--verify-ssl", "--yes", "非交互", "派生", "不是", "JSON"]) {
    assert.ok(reference.includes(required), `legacy downloader reference must include ${required}`);
  }
  assert.doesNotMatch(reference, /^name: jira-log-downloader$/m);
});

test("Agent download instructions and all merged resource links use the canonical package", () => {
  for (const relative of ["AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md", downloadPath, pythonDownloadReference]) {
    const instructions = read(relative);
    assert.ok(instructions.includes("jira-download"), `${relative} must describe the canonical downloader`);
    assert.ok(!instructions.includes("skills/jira-log-downloader/"), `${relative} must not use the removed resource directory`);
    for (const match of instructions.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
      const file = path.resolve(agentRoot, path.dirname(relative), decodeURIComponent(target.split("#")[0]));
      assert.ok(fs.existsSync(file), `${relative} references a missing file: ${target}`);
    }
  }
});

test("ProGuard skill is flattened under its canonical package name", () => {
  assert.equal(fs.existsSync(path.join(agentRoot, "skills/proguard/launcher-deobfuscate")), false);
  assert.ok(fs.statSync(path.join(agentRoot, proguardPath)).isFile());
  assert.ok(fs.statSync(path.join(agentRoot, "skills/proguard/deobfuscate.py")).isFile());
  const instructions = read(proguardPath);
  assert.match(instructions, /^name: proguard$/m);
  assert.match(instructions, /python3 jira-agent\/skills\/proguard\/deobfuscate\.py/);
  assert.match(instructions, /目录名称统一为 `proguard`|当前包名为 `proguard`/);
  assert.doesNotMatch(instructions, /skills\/proguard\/launcher-deobfuscate/);
});

test("Agent routes ProGuard to the flat skill without changing mapping and decode permissions", () => {
  const instructions = read(proguardPath);
  for (const required of ["Launcher", "单 JSON", "精确匹配", "派生", "不等于解密"]) {
    assert.ok((instructions + read("AGENT.md")).includes(required), `ProGuard boundary must include ${required}`);
  }
  for (const relative of [proguardPath, "AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md"]) {
    const document = read(relative);
    assert.ok(document.includes("proguard"), `${relative} must describe the canonical skill`);
    assert.ok(!document.includes("proguard/launcher-deobfuscate"), `${relative} retains the removed path`);
    for (const match of document.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1];
      if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
      const file = path.resolve(agentRoot, path.dirname(relative), decodeURIComponent(target.split("#")[0]));
      assert.ok(fs.existsSync(file), `${relative} references a missing file: ${target}`);
    }
  }
  const config = JSON.parse(read("config.example.json"));
  assert.equal(config.skills.mapping, undefined);
  assert.equal(config.skills.decode, undefined);
});
