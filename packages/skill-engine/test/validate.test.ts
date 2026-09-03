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

  it("assertValidManifest 抛带定位的错误", () => {
    expect(() => assertValidManifest({ ...BUILTIN_SKILLS[0], version: "1" })).toThrow(/version/);
  });

  it("拒绝旧实验性 Application Skill 字段，并给出迁移错误", () => {
    expect(() =>
      assertValidManifest({
        ...BUILTIN_SKILLS[0],
        runtime: { python: "/usr/bin/python3" },
      }),
    ).toThrow(/Legacy Application Skill field "runtime".*configured Application Skill Root and declared Tool/);
  });
});
