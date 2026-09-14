// S18 Skill handlers 测试（skill.* channel 逻辑）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillStore } from "@jira/skill-engine";
import type { SkillManifest } from "@jira/skill-engine";
import { createSkillHandlers } from "../src/handlers";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-hdl-"));
const store = new SkillStore({
  userDir: path.join(dir, "user"),
  stateFile: path.join(dir, "state.json"),
});
const h = createSkillHandlers({ store });

const manifest: SkillManifest = {
  skillManifest: 1,
  id: "commit.test",
  name: "测试提交规范",
  version: "1.0.0",
  bindTo: "n12.commit",
  prompt: "test: $plan.summary",
  variables: { summary: "$plan.summary" },
  rules: [],
  requiresApproval: true,
};

describe("IPC skill handlers（S18）", () => {
  it("list 含内置 skill 与默认标记", () => {
    const list = h.list();
    expect(list.some((e) => e.id === "commit.conventional" && e.isDefault)).toBe(true);
    expect(list.some((e) => e.id === "transition.default" && e.level === "builtin")).toBe(true);
  });

  it("允许保存日志下载、日志分析与代码修复节点的 Skill", () => {
    for (const [id, bindTo] of [
      ["log.download", "n2.log-download"],
      ["log.analysis", "n3.log-analysis"],
      ["code.fix", "n8.code-fix"],
    ] as const) {
      expect(h.save({ manifest: { ...manifest, id, bindTo }, level: "user" })).toEqual({ id });
      expect(h.list().find((entry) => entry.id === id)?.bindTo).toBe(bindTo);
    }
  });

  it("save 新创建默认禁用 → setEnabled 启用 → setDefault", () => {
    expect(h.save({ manifest, level: "user" })).toEqual({ id: "commit.test" });
    expect(h.list().find((e) => e.id === "commit.test")?.status).toBe("disabled");
    h.setEnabled({ id: "commit.test", enabled: true });
    expect(h.list().find((e) => e.id === "commit.test")?.status).toBe("enabled");
    h.setDefault({ bindTo: "n12.commit", id: "commit.test" });
    expect(h.list().find((e) => e.id === "commit.test")?.isDefault).toBe(true);
  });

  it("已添加的 Skill 可修改导入节点，并清除旧节点默认设置", () => {
    h.setEnabled({ id: "commit.test", enabled: true });
    h.setDefault({ bindTo: "n12.commit", id: "commit.test" });

    expect(h.rebind({ id: "commit.test", bindTo: "n3.log-analysis" })).toEqual({
      id: "commit.test",
      bindTo: "n3.log-analysis",
    });
    expect(h.list().find((entry) => entry.id === "commit.test")).toMatchObject({
      bindTo: "n3.log-analysis",
      isDefault: false,
    });
    expect(store.resolve("n12.commit")?.id).toBe("commit.conventional");
    expect(store.resolve("n3.log-analysis")?.id).toBe("commit.test");
  });

  it("delete 软删除 → restore 恢复（自定义恢复为禁用态）", () => {
    h.delete({ id: "commit.test" });
    expect(h.list().find((e) => e.id === "commit.test")?.status).toBe("trashed");
    h.restore({ id: "commit.test" });
    expect(h.list().find((e) => e.id === "commit.test")?.status).toBe("disabled");
  });

  it("内置删除 → 恢复还原默认（验收：一键恢复）", () => {
    h.delete({ id: "transition.default" });
    expect(h.list().find((e) => e.id === "transition.default")?.status).toBe("trashed");
    h.restore({ id: "transition.default" });
    const entry = h.list().find((e) => e.id === "transition.default");
    expect(entry?.status).toBe("enabled");
    expect(entry?.isDefault).toBe(true);
  });

  it("export/import 与冲突", () => {
    const json = h.export({ id: "commit.test" });
    expect(JSON.parse(json).id).toBe("commit.test");
    const res = h.import({ content: json });
    expect(res.conflicts).toEqual([{ id: "commit.test" }]);
  });

  it("从 Skill 文件夹读取 SKILL.md，并使用用户选择的绑定节点导入", async () => {
    const folder = path.join(dir, "review-helper");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, "SKILL.md"),
      "---\nname: Review helper\ndescription: Review instructions\n---\n# Review\n\nRead the diff and report risks.",
    );
    const folderHandlers = createSkillHandlers({
      store,
      selectDirectory: async () => folder,
    });

    const result = await folderHandlers.importDirectory({ bindTo: "n16.transition" });

    expect(result).toMatchObject({
      canceled: false,
      imported: 1,
      id: "folder.review-helper",
      bindTo: "n16.transition",
      sourcePath: folder,
    });
    const entry = folderHandlers.list().find((item) => item.id === "folder.review-helper");
    expect(entry?.name).toBe("Review helper");
    expect(entry?.bindTo).toBe("n16.transition");
    expect(entry?.manifest.prompt).toContain("Read the diff and report risks.");
    expect(entry?.manifest.defaults?.targetStatus).toBe("Done");
    expect(entry?.manifest.commentTemplate).toContain("Review helper");
  });

  it("从 SKILL.md 文件夹导入时可绑定 N2 日志下载节点", async () => {
    const folder = path.join(dir, "log-download-helper");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, "SKILL.md"),
      "---\nname: Log download helper\n---\n收集与下载工单关联的日志文件。",
    );
    const folderHandlers = createSkillHandlers({
      store,
      selectDirectory: async () => folder,
    });

    const result = await folderHandlers.importDirectory({ bindTo: "n2.log-download" });

    expect(result).toMatchObject({
      canceled: false,
      imported: 1,
      id: "folder.log-download-helper",
      bindTo: "n2.log-download",
      sourcePath: folder,
    });
    expect(
      folderHandlers.list().find((item) => item.id === "folder.log-download-helper"),
    ).toMatchObject({ bindTo: "n2.log-download", name: "Log download helper" });
  });

  it("从 Skill 文件夹导入并保留 Python 脚本内容与哈希", async () => {
    const folder = path.join(dir, "python-helper");
    fs.mkdirSync(path.join(folder, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(folder, "SKILL.md"),
      "---\nname: Python helper\n---\n先读取随附脚本，再根据输入生成分析结果。",
    );
    fs.writeFileSync(path.join(folder, "analyze.py"), "print('root script')\n");
    fs.writeFileSync(path.join(folder, "scripts", "helper.py"), "def run():\n    return 42\n");
    fs.writeFileSync(path.join(folder, "scripts", "notes.txt"), "ignored");
    const folderHandlers = createSkillHandlers({
      store,
      selectDirectory: async () => folder,
    });

    const result = await folderHandlers.importDirectory({ bindTo: "n3.log-analysis" });

    expect(result).toMatchObject({
      imported: 1,
      id: "folder.python-helper",
      scriptCount: 2,
    });
    const scripts = folderHandlers.list().find((item) => item.id === "folder.python-helper")
      ?.manifest.scripts;
    expect(scripts?.map((script) => script.path)).toEqual(["analyze.py", "scripts/helper.py"]);
    expect(scripts?.[0]).toMatchObject({
      language: "python",
      content: "print('root script')\n",
      size: 21,
    });
    expect(scripts?.[0].sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("文件夹包含 JSON 清单时保留清单中的绑定节点", async () => {
    const folder = path.join(dir, "manifest-skill");
    fs.mkdirSync(folder, { recursive: true });
    const jsonManifest: SkillManifest = {
      ...manifest,
      id: "folder.json-manifest",
      name: "JSON 清单 Skill",
      bindTo: "n12.commit",
    };
    fs.writeFileSync(path.join(folder, "skill.json"), JSON.stringify(jsonManifest));
    const folderHandlers = createSkillHandlers({
      store,
      selectDirectory: async () => folder,
    });

    const result = await folderHandlers.importDirectory({ bindTo: "n16.transition" });

    expect(result).toMatchObject({ imported: 1, id: "folder.json-manifest", bindTo: "n12.commit" });
  });

  it("testRender 渲染样例上下文并定位告警", () => {
    const out = h.testRender({
      manifest: { ...manifest, id: "commit.trender" },
      context: { plan: { summary: "样例方案" } },
    });
    expect(out.ok).toBe(true);
    expect(out.output).toContain("test: 样例方案");
    // 未知变量告警定位
    const bad = h.testRender({
      manifest: { ...manifest, id: "commit.trender2", prompt: "x $plan.nope" },
      context: { plan: {} },
    });
    expect(bad.warnings.some((w) => w.includes("未知变量"))).toBe(true);
  });

  it("参数校验", () => {
    expect(() => h.save({ manifest: null, level: "user" })).toThrow();
    expect(() => h.delete({})).toThrow();
    expect(() => h.testRender({})).toThrow();
  });
});

it("testRender rejects unknown providers and invalid rules before rendering", () => {
  const handlers = createSkillHandlers({ store, providerIds: () => ["allowed"] });
  expect(handlers.testRender({ manifest: { ...manifest, model: { provider: "missing" } } })).toMatchObject({ ok: false, output: "", schemaIssues: [{ path: "/model/provider", message: expect.any(String) }] });
  expect(handlers.testRender({ manifest: { ...manifest, rules: [{ field: "output", pattern: "[", message: "broken" }] } })).toMatchObject({ ok: false, output: "" });
  expect(handlers.testRender({ manifest: { ...manifest, model: { provider: "allowed" } }, context: { plan: { summary: "real" } } })).toMatchObject({ ok: true, output: "test: real" });
});
