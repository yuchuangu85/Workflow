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
const downloadPath = "skills/jira-log-downloader/SKILL.md";
const proguardPath = "skills/proguard/SKILL.md";
const recordPath = "skills/bugfix-record/SKILL.md";
const commentPath = "skills/jira-comment/SKILL.md";
const nonProjectCommentTemplatePath = "skills/jira-comment/templates/jira-comment-non-project.txt";
const legacyCommentSkillName = ["jira", "update"].join("-");
const legacyCommentSkillPath = path.join("skills", legacyCommentSkillName);

test("bugfix keeps repair and explicit comments but routes Jira transitions to the release skill", () => {
  const instructions = read(bugfixPath);
  assert.match(instructions, /^name: bugfix$/m);
  assert.match(instructions, /jira-ready-to-release/);
  assert.match(instructions, /jira-comment/);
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

test("Agent Step 9 defines one-confirm automatic commit, record and comment gates", () => {
  const instructions = read("AGENT.md");
  assert.match(instructions, /一次确认即授权第 9 步完整自动链路/);
  assert.match(instructions, /自动调用 \[bugfix-record\]/);
  assert.match(instructions, /自动调用 \[jira-comment\]/);
  assert.match(instructions, /不得跳过 commit 直接写记录或评论/);
  assert.match(instructions, /unknown.*状态/s);
  assert.match(instructions, /不能重复写入/);
  assert.match(instructions, /第 9 步不执行 transition/);
});

test("default configuration binds a real release executor but does not invoke it during run", () => {
  const config = JSON.parse(read("config.example.json"));
  assert.equal(config.skills.bugfix.path, "prompts/bugfix.md");
  assert.equal(config.skills.transition.command, "python");
  assert.ok(config.skills.transition.args.at(-1).endsWith("jira-ready-to-release/scripts/transition_adapter.py"));
  for (const role of ["download", "commit", "record", "comment", "transition", "mapping", "decode"]) {
    assert.equal(config.skills[role].command, "python", `${role} adapter must be a Python script`);
    assert.ok(config.skills[role].args.at(-1).endsWith(".py"), `${role} adapter must be a Python script`);
  }
  assert.deepEqual(fs.readdirSync(path.join(agentRoot, "skills"), { recursive: true }).filter(name => String(name).endsWith(".mjs")), [], "skills must not ship Node scripts");
  assert.equal(config.release.deliveryVerified, false);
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
  const files = ["AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md", "prompts/bugfix.md", bugfixPath, releasePath, commentPath, "skills/jira-comment/references/shared-inputs.md", commitPath, "skills/git-commit/references/commit-scope.md"];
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
  assert.match(read(commentPath), /^name: jira-comment$/m);
  assert.match(read(commentPath), /git-commit.*bugfix-record.*comment adapter/s);
  assert.match(read(commentPath), /jira-comment-non-project\.txt/);
  assert.ok(fs.statSync(path.join(agentRoot, nonProjectCommentTemplatePath)).isFile());
  assert.match(read(commentPath), /无法确定|是该项目导致|不是该项目问题/);
  assert.match(read(commentPath), /ROOT_CAUSE|ANALYSIS_RESULT|WETHER_NEED_HELP/);
  assert.match(read("skills/jira-comment/templates/jira-comment.txt"), /\{\{TEST_SUGGESTION\}\}/);
  assert.match(read("skills/jira-comment/templates/jira-comment.txt"), /\{\{TEST_REPORT\}\}/);
  assert.match(read(nonProjectCommentTemplatePath), /\[Analysis Result\]:/);
  assert.match(read(nonProjectCommentTemplatePath), /\{\{ANALYSIS_RESULT\}\}/);
  assert.match(read(nonProjectCommentTemplatePath), /\[Need Help\]:/);
  assert.match(read(nonProjectCommentTemplatePath), /\{\{WETHER_NEED_HELP\}\}/);
  assert.match(read("skills/jira-comment/references/shared-inputs.md"), /jira-comment/);
  assert.doesNotMatch(read("skills/jira-comment/references/shared-inputs.md"), /两个技能.*必须复用/);
  assert.equal(fs.existsSync(path.join(agentRoot, legacyCommentSkillPath)), false);
  assert.doesNotMatch(files.map(relative => read(relative)).join("\n"), new RegExp(legacyCommentSkillName));
  const config = JSON.parse(read("config.example.json"));
  assert.equal(config.skills.comment.path, commentPath);
  assert.match(read(releasePath), /不调用.*submit-resolve/);
});

test("the canonical download skill uses only the bounded Python adapter", () => {
  const instructions = read(downloadPath);
  assert.match(instructions, /scripts\/jira_log_downloader\.py/);
  assert.doesNotMatch(instructions, /jira-download\/|python-downloader|download\.mjs/);
  const config = JSON.parse(read("config.example.json"));
  assert.deepEqual(config.skills.download, {
    path: downloadPath,
    command: "python",
    args: ["-B", "{agentRoot}/skills/jira-log-downloader/scripts/jira_log_downloader.py"],
  });
});

test("the canonical download skill documents the JSON adapter boundary", () => {
  const instructions = read(downloadPath);
  for (const required of ["scripts/jira_log_downloader.py", "unavailable", "同源", "原始", "不使用其他下载实现"]) {
    assert.ok(instructions.includes(required), `download boundary must include ${required}`);
  }
});

test("Agent download instructions and all merged resource links use the canonical package", () => {
  for (const relative of ["AGENT.md", "README.md", "SKILL-CONTRACT.md", "skills/README.md", downloadPath]) {
    const instructions = read(relative);
    assert.ok(instructions.includes("jira-log-downloader"), `${relative} must describe the canonical downloader`);
    assert.ok(!instructions.includes("skills/jira-download/"), `${relative} must not use the removed resource directory`);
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
  assert.equal(config.skills.mapping.command, "python");
  assert.equal(config.skills.decode.command, "python");
});
