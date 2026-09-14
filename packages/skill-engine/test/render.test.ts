// 渲染引擎单测（skill-variable-catalog 契约 §1/§12 验收）。
import { describe, expect, it } from "vitest";
import { renderAndValidate, renderCommentTemplate, renderTemplate, runRules } from "../src/render";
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

  it("数组默认逗号 join；number/bool 转字符串", () => {
    expect(renderTemplate("$ticket.components", fullCtx).text).toBe("启动, 登录");
    expect(renderTemplate("$verify.passed", fullCtx).text).toBe("true");
    expect(renderTemplate("$runtime.clientVersion", fullCtx).text).toBe("0.1.0");
  });

  it("未知变量渲染为空并告警", () => {
    const out = renderTemplate("x$ticket.nope", fullCtx);
    expect(out.text).toBe("x");
    expect(out.warnings.some((w) => w.includes("未知变量"))).toBe(true);
  });

  it("缺失变量渲染为空并告警", () => {
    const out = renderTemplate("$commit.hash", { ticket: { key: "MX-1" } });
    expect(out.text).toBe("");
    expect(out.warnings.some((w) => w.includes("变量缺失"))).toBe(true);
  });

  it("对象不可直接渲染", () => {
    const out = renderTemplate("$plan", fullCtx);
    expect(out.text).toBe("");
    expect(out.warnings.some((w) => w.includes("对象不可直接渲染"))).toBe(true);
  });
});

describe("runRules（确定性校验）", () => {
  it("required 缺失报错定位", () => {
    const res = runRules([{ field: "resolution", required: true, error: "必须选择解决结果" }], {});
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatchObject({ field: "resolution", ruleIndex: 0 });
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
});

describe("renderCommentTemplate（走单评论）", () => {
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
