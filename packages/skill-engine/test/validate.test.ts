// manifest 校验单测（config-schema §6 验收：严格拒绝/语义校验）。
import { describe, expect, it } from "vitest";
import { assertValidManifest, semanticValidate, validateManifest } from "../src/validate";
import { BUILTIN_SKILLS } from "../src/builtin";

describe("validateManifest（Schema 严格拒绝）", () => {
  it("内置 2 个 skill 通过", () => {
    for (const s of BUILTIN_SKILLS) {
      expect(validateManifest(s)).toEqual([]);
    }
  });

  it("缺必填字段报错", () => {
    const issues = validateManifest({
      skillManifest: 1,
      id: "x.y",
      name: "n",
      bindTo: "n12.commit",
    });
    expect(issues.some((i) => i.path.includes("version"))).toBe(true);
  });

  it("N2 日志下载节点是合法的 Skill 绑定", () => {
    expect(validateManifest({ ...BUILTIN_SKILLS[0], bindTo: "n2.log-download" })).toEqual([]);
  });

  it("非法 id 与 bindTo 报错", () => {
    expect(validateManifest({ ...BUILTIN_SKILLS[0], id: "Bad Id" }).length).toBeGreaterThan(0);
    expect(validateManifest({ ...BUILTIN_SKILLS[0], bindTo: "n9.plan" }).length).toBeGreaterThan(0);
  });

  it("additionalProperties 严格拒绝（拼写错误字段）", () => {
    const issues = validateManifest({ ...BUILTIN_SKILLS[0], promptt: "typo" });
    expect(issues.some((i) => i.path.includes("promptt"))).toBe(true);
  });

  it("variables 值必须 $ 前缀目录写法", () => {
    const bad = validateManifest({ ...BUILTIN_SKILLS[0], variables: { k: "ticket.key" } });
    expect(bad.length).toBeGreaterThan(0);
  });

  it("允许受控 Python 脚本并拒绝越界路径", () => {
    const script = {
      path: "scripts/analyze.py",
      language: "python",
      content: "print('ok')\n",
      sha256: "a".repeat(64),
      size: 12,
    } as const;
    expect(validateManifest({ ...BUILTIN_SKILLS[0], scripts: [script] })).toEqual([]);
    expect(
      validateManifest({ ...BUILTIN_SKILLS[0], scripts: [{ ...script, path: "../escape.py" }] }),
    ).not.toEqual([]);
  });
});

describe("semanticValidate（语义校验）", () => {
  it("走单 skill 必须提供 targetStatus 与 commentTemplate", () => {
    const issues = semanticValidate({
      ...BUILTIN_SKILLS[0],
      bindTo: "n16.transition",
      defaults: undefined,
    });
    expect(issues.some((i) => i.path.includes("targetStatus"))).toBe(true);
    expect(issues.some((i) => i.path.includes("commentTemplate"))).toBe(true);
  });

  it("variables 值必须存在于变量目录", () => {
    const issues = semanticValidate({
      ...BUILTIN_SKILLS[0],
      variables: { k: "$ticket.nope" },
    });
    expect(issues.some((i) => i.path.includes("/variables/k"))).toBe(true);
  });

  it("model.provider 必须注册", () => {
    const issues = semanticValidate(
      { ...BUILTIN_SKILLS[0], model: { provider: "nope" } },
      { providerIds: ["anthropic", "openai"] },
    );
    expect(issues.some((i) => i.path.includes("/model/provider"))).toBe(true);
  });

  it("按 bindTo 拒绝变量绑定越过 commit/transition scope", () => {
    const commitIssue = semanticValidate({
      ...BUILTIN_SKILLS[0],
      bindTo: "n12.commit",
      variables: { hash: "$commit.shortHash" },
    });
    expect(commitIssue).toContainEqual({
      path: "/variables/hash",
      message: "变量不适用于绑定节点 n12.commit: $commit.shortHash",
    });

    const transitionIssue = semanticValidate({
      ...BUILTIN_SKILLS[0],
      bindTo: "n16.transition",
      defaults: { targetStatus: "Resolved" },
      commentTemplate: "{{plan.summary}}",
      variables: undefined,
    });
    expect(transitionIssue).toContainEqual({
      path: "/commentTemplate",
      message: "变量不适用于绑定节点 n16.transition: $plan.summary",
    });
  });

  it("按 bindTo 检查 prompt 与 rules 中的直接目录变量", () => {
    const issues = semanticValidate({
      ...BUILTIN_SKILLS[0],
      bindTo: "n3.log-analysis",
      prompt: "$verify.testResult",
      rules: [{ field: "commit.shortHash", required: true }],
    });
    expect(issues).toContainEqual({
      path: "/prompt",
      message: "变量不适用于绑定节点 n3.log-analysis: $verify.testResult",
    });
    expect(issues).toContainEqual({
      path: "/rules/0/field",
      message: "规则变量不适用于绑定节点 n3.log-analysis: commit.shortHash",
    });
  });

  it("无效 rules.pattern 在 manifest 边界被拒绝", () => {
    const issues = semanticValidate({
      ...BUILTIN_SKILLS[0],
      rules: [{ field: "output", pattern: "[" }],
    });
    expect(issues).toContainEqual({ path: "/rules/0/pattern", message: "无效正则表达式" });
    expect(() =>
      assertValidManifest({
        ...BUILTIN_SKILLS[0],
        rules: [{ field: "output", pattern: "[" }],
      }),
    ).toThrow(/rules\/0\/pattern/);
  });

  it("assertValidManifest 抛带定位的错误", () => {
    expect(() => assertValidManifest({ ...BUILTIN_SKILLS[0], version: "1" })).toThrow(/version/);
  });
});
