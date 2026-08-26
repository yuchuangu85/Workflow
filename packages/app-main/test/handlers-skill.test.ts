// S18 Skill handlers 测试（skill.* channel 逻辑）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { SkillStore } from "@mx/skill-engine";
import type { SkillManifest } from "@mx/skill-engine";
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

  it("save 新创建默认禁用 → setEnabled 启用 → setDefault", () => {
    expect(h.save({ manifest, level: "user" })).toEqual({ id: "commit.test" });
    expect(h.list().find((e) => e.id === "commit.test")?.status).toBe("disabled");
    h.setEnabled({ id: "commit.test", enabled: true });
    expect(h.list().find((e) => e.id === "commit.test")?.status).toBe("enabled");
    h.setDefault({ bindTo: "n12.commit", id: "commit.test" });
    expect(h.list().find((e) => e.id === "commit.test")?.isDefault).toBe(true);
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
