// 渲染引擎单测（skill-variable-catalog 契约 §1/§12 验收）。
import { describe, expect, it } from "vitest";
import {
  buildAliases,
  renderAndValidate,
  renderCommentTemplate,
  renderTemplate,
  runRules,
} from "../src/render";
import { BUILTIN_SKILLS } from "../src/builtin";
import type { RenderContext } from "../src/render";

const fullCtx: RenderContext = {
  ticket: { key: "MX-1234", title: "启动崩溃", components: ["启动", "登录"] },
  plan: { summary: "加空判断保护", rootCause: "配置未就绪时被并发回调", files: ["LaunchTask.kt"] },
  evidence: { summary: "logcat 08:12:33 FATAL LaunchTask", refs: ["log#42"] },
  verify: { verifier: "zhangsan", testResult: "12/12 通过", passed: true },
  commit: { hash: "a1b2c3d4e5f6", shortHash: "a1b2c3d", branch: "fix/MX-1234" },
  runtime: { now: "2026-02-04T00:00:00Z", user: "zhangsan", clientVersion: "0.1.0" },
  transitions: {
    available: ["21", "31"],
    availableNames: ["Resolve", "Close"],
    requiredFields: ["resolution"],
  },
};

describe("renderTemplate（$ 与 {{}} 等价）", () => {
  it("$ 写法渲染 string 变量", () => {
    const out = renderTemplate("fix($ticket.key): $plan.summary", fullCtx);
    expect(out.text).toBe("fix(MX-1234): 加空判断保护");
    expect(out.warnings).toEqual([]);
  });

  it("{{}} 写法与 $ 写法等价", () => {
    const a = renderTemplate("{{ticket.key}} / $ticket.key", fullCtx);
    expect(a.text).toBe("MX-1234 / MX-1234");
  });

  it("数组默认逗号 join；空数组、number/bool 按值转字符串", () => {
    expect(renderTemplate("$ticket.components", fullCtx).text).toBe("启动, 登录");
    expect(renderTemplate("$ticket.labels", { ticket: { labels: [] } }).text).toBe("");
    expect(renderTemplate("$task.durationMs", { task: { durationMs: 0 } }).text).toBe("0");
    expect(renderTemplate("$verify.passed", { verify: { passed: false } }).text).toBe("false");
  });

  it("目录 scope 不影响纯渲染：transition 变量在有值时可由两种语法读取", () => {
    const out = renderTemplate("{{commit.hash}} / $commit.hash", fullCtx);
    expect(out.text).toBe("a1b2c3d4e5f6 / a1b2c3d4e5f6");
    expect(out.warnings).toEqual([]);
  });

  it("未知变量渲染为空并告警", () => {
    const out = renderTemplate("x$ticket.nope", fullCtx);
    expect(out.text).toBe("x");
    expect(out.warnings.some((w) => w.includes("未知变量"))).toBe(true);
  });

  it("目录内缺失变量渲染为空并告警", () => {
    const out = renderTemplate("$commit.hash", { ticket: { key: "MX-1" } });
    expect(out.text).toBe("");
    expect(out.warnings).toEqual(["变量缺失：commit.hash（当前上下文尚无该值）"]);
  });

  it("上下文自有变量为 undefined/null 时分别按变量名告警", () => {
    const undefinedOut = renderTemplate("$local", { local: undefined });
    const nullOut = renderTemplate("{{local}}", { local: null });
    expect(undefinedOut).toEqual({
      text: "",
      warnings: ["变量缺失：local（当前上下文尚无该值）"],
    });
    expect(nullOut).toEqual({
      text: "",
      warnings: ["变量缺失：local（当前上下文尚无该值）"],
    });
  });

  it("别名缺失时使用清理后的目录路径告警", () => {
    const out = renderTemplate("$hash / {{hash}}", { hash: undefined }, { hash: "commit.hash" });
    expect(out.text).toBe(" / ");
    expect(out.warnings).toEqual([
      "变量缺失：commit.hash（当前上下文尚无该值）",
      "变量缺失：commit.hash（当前上下文尚无该值）",
    ]);
  });

  it("对象不可直接渲染", () => {
    const out = renderTemplate("$plan", fullCtx);
    expect(out.text).toBe("");
    expect(out.warnings.some((w) => w.includes("对象不可直接渲染"))).toBe(true);
  });
});

describe("buildAliases（变量绑定）", () => {
  it("variables 缺省时保留原上下文", () => {
    const manifest = { ...BUILTIN_SKILLS[0]!, variables: undefined };
    expect(buildAliases(manifest, fullCtx)).toEqual(fullCtx);
  });

  it("同时支持带 $ 与不带 $ 的目录路径", () => {
    const manifest = {
      ...BUILTIN_SKILLS[0]!,
      variables: { withDollar: "$ticket.key", withoutDollar: "ticket.title" },
    };
    expect(buildAliases(manifest, fullCtx)).toMatchObject({
      withDollar: "MX-1234",
      withoutDollar: "启动崩溃",
    });
  });
});

describe("runRules（确定性校验）", () => {
  it("rules 缺省时直接通过", () => {
    expect(runRules(undefined, fullCtx)).toEqual({ ok: true, errors: [] });
  });

  it("required 缺失报错定位", () => {
    const res = runRules([{ field: "resolution", required: true, error: "必须选择解决结果" }], {});
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatchObject({ field: "resolution", ruleIndex: 0 });
  });

  it("required 缺失且未配置 error 时生成默认消息", () => {
    const res = runRules([{ field: "resolution", required: true }], {});
    expect(res.errors).toEqual([
      { ruleIndex: 0, field: "resolution", message: "必填字段缺失：resolution" },
    ]);
  });

  it("非必填字段为 undefined/null/空字符串时跳过校验", () => {
    const rules = [{ field: "optional", pattern: "^value$", in: ["value"], maxLen: 1 }];
    expect(runRules(rules, {})).toEqual({ ok: true, errors: [] });
    expect(runRules(rules, { optional: null })).toEqual({ ok: true, errors: [] });
    expect(runRules(rules, { optional: "" })).toEqual({ ok: true, errors: [] });
  });

  it("pattern 不匹配报错", () => {
    const res = runRules([{ field: "subject", pattern: "^fix\\([A-Z]+-\\d+\\)", required: true }], {
      subject: "bad subject",
    });
    expect(res.ok).toBe(false);
    expect(res.errors[0].message).toContain("格式不匹配");
    const ok = runRules([{ field: "subject", pattern: "^fix\\([A-Z]+-\\d+\\)", required: true }], {
      subject: "fix(MX-1234): x",
    });
    expect(ok.ok).toBe(true);
  });

  it("in 列表与 maxLen", () => {
    expect(runRules([{ field: "targetStatus", in: ["21", "31"] }], { targetStatus: "99" }).ok).toBe(
      false,
    );
    expect(runRules([{ field: "subject", maxLen: 5 }], { subject: "abcdef" }).ok).toBe(false);
  });
});

describe("renderAndValidate（渲染结果校验）", () => {
  it("prompt、variables、rules 缺省时渲染空输出并通过", () => {
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      prompt: undefined,
      variables: undefined,
      rules: undefined,
    };
    expect(renderAndValidate(skill, fullCtx)).toMatchObject({
      ok: true,
      attempts: 1,
      output: "",
      warnings: [],
      errors: [],
    });
  });

  it("无 $ 前缀别名路径在渲染与缺失告警中保持目录定位", () => {
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      prompt: "{{title}} / $missingHash",
      variables: { title: "ticket.title", missingHash: "commit.missingHash" },
      rules: undefined,
    };
    const out = renderAndValidate(skill, fullCtx);
    expect(out.output).toBe("启动崩溃 / ");
    expect(out.warnings).toEqual(["变量缺失：commit.missingHash（当前上下文尚无该值）"]);
  });

  it("运行时 string-like prompt 无首行时 subject 使用空字符串", () => {
    const prompt = {
      replace() {
        return this;
      },
      split() {
        return [];
      },
    };
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      prompt: prompt as unknown as string,
      variables: undefined,
      rules: [{ field: "subject", required: true }],
    };
    const out = renderAndValidate(skill, fullCtx);
    expect(out.ok).toBe(false);
    expect(out.errors).toEqual([
      { ruleIndex: 0, field: "subject", message: "必填字段缺失：subject" },
    ]);
  });

  it("变量齐全渲染成功 attempts=1", () => {
    const skill = BUILTIN_SKILLS.find((s) => s.id === "commit.conventional");
    const out = renderAndValidate(skill!, fullCtx);
    expect(out.ok).toBe(true);
    expect(out.attempts).toBe(1);
    expect(out.output).toContain("fix(MX-1234)");
    expect(out.output).toContain("Closes MX-1234");
  });

  it("subject/output 规则校验渲染产物且不接受输入字段伪造", () => {
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      prompt: "bad subject\nbody",
      rules: [
        { field: "subject", pattern: "^fix\\([A-Z]+-\\d+\\)", required: true },
        { field: "output", pattern: "Closes [A-Z]+-\\d+", required: true },
      ],
    };
    const out = renderAndValidate(skill, {
      subject: "fix(MX-1): forged",
      output: "Closes MX-1",
    });
    expect(out.ok).toBe(false);
    expect(out.attempts).toBe(1);
    expect(out.errors.map((error) => error.field)).toEqual(["subject", "output"]);
  });

  it("transition input rules 可读取 manifest defaults", () => {
    const skill = BUILTIN_SKILLS.find((candidate) => candidate.id === "transition.default");
    expect(renderAndValidate(skill!, fullCtx).ok).toBe(true);
  });

  it("普通 input rule 仍从输入上下文读取", () => {
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      rules: [{ field: "targetStatus", in: ["Resolved"], required: true }],
    };
    expect(renderAndValidate(skill, { ...fullCtx, targetStatus: "Resolved" }).ok).toBe(true);
    expect(renderAndValidate(skill, { ...fullCtx, targetStatus: "Closed" }).ok).toBe(false);
  });

  it("生产渲染入口拒绝越过 bindTo scope 的 Manifest", () => {
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      bindTo: "n3.log-analysis" as const,
      prompt: "$plan.summary",
    };
    expect(() => renderAndValidate(skill, fullCtx, { enforceScope: true })).toThrow(
      /变量不适用于绑定节点 n3\.log-analysis/,
    );
  });
});

describe("renderCommentTemplate（走单评论）", () => {
  it("commentTemplate 与 variables 缺省时返回空文本", () => {
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      variables: undefined,
      commentTemplate: undefined,
    };
    expect(renderCommentTemplate(skill, fullCtx)).toEqual({ text: "", warnings: [] });
  });

  it("无 $ 前缀别名路径可用于评论模板", () => {
    const skill = {
      ...BUILTIN_SKILLS[0]!,
      variables: { title: "ticket.title" },
      commentTemplate: "{{title}}",
    };
    expect(renderCommentTemplate(skill, fullCtx)).toEqual({ text: "启动崩溃", warnings: [] });
  });

  it("默认走单评论渲染（变量齐全）", () => {
    const skill = BUILTIN_SKILLS.find((s) => s.id === "transition.default");
    const out = renderCommentTemplate(skill!, fullCtx);
    expect(out.text).toBe(
      "已修复并验证：commit a1b2c3d（分支 fix/MX-1234）。验证人：zhangsan。测试：12/12 通过",
    );
    expect(out.warnings).toEqual([]);
  });

  it("n12.commit 阶段引用 commit.shortHash 输出空并告警", () => {
    const skill = BUILTIN_SKILLS.find((s) => s.id === "transition.default");
    const out = renderCommentTemplate(skill!, { ticket: { key: "MX-1" } });
    expect(out.text).toContain("commit ");
    expect(out.warnings.some((w) => w.includes("变量缺失：commit.shortHash"))).toBe(true);
  });
});
