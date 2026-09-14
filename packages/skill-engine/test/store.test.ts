// SkillStore 单测（主设计 §12.4 + UI §10：三级覆盖/软删除恢复/设默认/导入冲突）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { SkillStore } from "../src/store";
import type { SkillManifest } from "../src/types";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-"));

function makeStore(): SkillStore {
  return new SkillStore({
    userDir: path.join(dir, "user"),
    projectDir: path.join(dir, "project"),
    stateFile: path.join(dir, "state.json"),
  });
}

const customCommit: SkillManifest = {
  skillManifest: 1,
  id: "commit.custom",
  name: "自定义提交规范",
  version: "1.0.0",
  bindTo: "n12.commit",
  prompt: "chore: $plan.summary",
  variables: { summary: "$plan.summary" },
  rules: [],
  requiresApproval: true,
};

afterEach(() => {
  fs.rmSync(path.join(dir, "user"), { recursive: true, force: true });
  fs.rmSync(path.join(dir, "project"), { recursive: true, force: true });
  fs.rmSync(path.join(dir, "state.json"), { force: true });
});

describe("SkillStore 三级覆盖与热加载", () => {
  it("内置 skill 默认可用且默认设置就位", () => {
    const store = makeStore();
    const list = store.list();
    expect(
      list.some((e) => e.id === "commit.conventional" && e.level === "builtin" && e.isDefault),
    ).toBe(true);
    expect(list.some((e) => e.id === "transition.default" && e.isDefault)).toBe(true);
    expect(store.resolve("n12.commit")?.id).toBe("commit.conventional");
  });

  it("保存用户级 skill：新创建默认禁用（热加载后启用生效）", () => {
    const store = makeStore();
    store.save(customCommit, "user");
    let entry = store.get("commit.custom");
    expect(entry?.status).toBe("disabled");
    expect(entry?.effective).toBe(false);
    store.setEnabled("commit.custom", true);
    entry = store.get("commit.custom");
    expect(entry?.status).toBe("enabled");
    // 热加载：保存/启用均触发 onChanged 回调。
    let changed = 0;
    const s2 = new SkillStore({
      userDir: path.join(dir, "user"),
      stateFile: path.join(dir, "state2.json"),
      onChanged: () => {
        changed += 1;
      },
    });
    s2.setEnabled("commit.custom", true);
    expect(changed).toBeGreaterThan(0);
  });

  it("三级覆盖：项目级同 id 覆盖用户级", () => {
    const store = makeStore();
    store.save(customCommit, "user");
    store.save({ ...customCommit, name: "项目级版本" }, "project");
    const entry = store.get("commit.custom");
    expect(entry?.level).toBe("project");
    expect(entry?.manifest.name).toBe("项目级版本");
  });

  it("同 id 的 user/project 状态、删除和默认精确按 level 隔离", () => {
    const store = makeStore();
    store.save(customCommit, "user");
    store.setEnabled("commit.custom", true, "user");
    store.save({ ...customCommit, name: "项目级版本" }, "project");
    store.setEnabled("commit.custom", true, "project");
    store.setDefault("n12.commit", "commit.custom", "project");

    store.setEnabled("commit.custom", false, "user");
    store.delete("commit.custom", "user");

    expect(store.get("commit.custom", "user")?.status).toBe("trashed");
    expect(store.get("commit.custom", "project")?.status).toBe("enabled");
    expect(store.get("commit.custom", "project")?.isDefault).toBe(true);
    expect(store.resolve("n12.commit")?.name).toBe("项目级版本");
  });

  it("provider resolver 在加载、保存和导入时显式 fail closed", () => {
    const providerSkill = {
      ...customCommit,
      id: "commit.provider",
      model: { provider: "private" },
    };
    const store = new SkillStore({
      userDir: path.join(dir, "user"),
      projectDir: path.join(dir, "project"),
      stateFile: path.join(dir, "state.json"),
      providerIds: () => ["allowed"],
    });

    expect(() => store.save(providerSkill, "user")).toThrow(/model\/provider/);
    expect(() => store.import(JSON.stringify(providerSkill))).toThrow(/model\/provider/);

    fs.mkdirSync(path.join(dir, "user"), { recursive: true });
    fs.writeFileSync(path.join(dir, "user", "commit.provider.json"), JSON.stringify(providerSkill));
    expect(store.get("commit.provider", "user")).toBeUndefined();
  });

  it("setDefault 切换默认并回退语义（验收：切换 commit skill 后格式变化）", () => {
    const store = makeStore();
    store.save(customCommit, "user");
    store.setEnabled("commit.custom", true);
    store.setDefault("n12.commit", "commit.custom");
    expect(store.resolve("n12.commit")?.id).toBe("commit.custom");
    // 回退：删除默认后回下一个可用（内置）
    store.delete("commit.custom");
    expect(store.resolve("n12.commit")?.id).toBe("commit.conventional");
  });

  it("内置软删除 → 恢复还原默认（验收：一键恢复）", () => {
    const store = makeStore();
    store.delete("transition.default");
    expect(store.get("transition.default")?.status).toBe("trashed");
    // 删除后回退：transition 节点无默认 → 无可用 skill
    expect(store.resolve("n16.transition")).toBeNull();
    store.restore("transition.default");
    const entry = store.get("transition.default");
    expect(entry?.status).toBe("enabled");
    expect(entry?.isDefault).toBe(true);
    expect(store.resolve("n16.transition")?.id).toBe("transition.default");
  });

  it("自定义 skill purge 永久删除；内置禁止 purge", () => {
    const store = makeStore();
    store.save(customCommit, "user");
    store.delete("commit.custom");
    store.purge("commit.custom");
    expect(store.get("commit.custom")).toBeUndefined();
    expect(() => store.purge("commit.conventional")).toThrow();
  });

  it("导入冲突清单：id 已存在返回 conflicts", () => {
    const store = makeStore();
    store.save(customCommit, "user");
    store.setEnabled("commit.custom", true);
    const res = store.import(JSON.stringify(customCommit));
    expect(res.imported).toBe(0);
    expect(res.conflicts).toEqual([{ id: "commit.custom" }]);
    const fresh = store.import(JSON.stringify({ ...customCommit, id: "commit.fresh" }));
    expect(fresh.imported).toBe(1);
    expect(store.get("commit.fresh")?.status).toBe("disabled");
  });

  it("非法清单保存被拒绝；文件损坏被跳过", () => {
    const store = makeStore();
    expect(() => store.save({ ...customCommit, version: "1" }, "user")).toThrow();
    fs.mkdirSync(path.join(dir, "user"), { recursive: true });
    fs.writeFileSync(path.join(dir, "user", "bad.json"), "not-json");
    const list = store.list();
    expect(list.some((e) => e.id === "bad")).toBe(false);
    expect(list.some((e) => e.id === "commit.conventional")).toBe(true);
  });
});
