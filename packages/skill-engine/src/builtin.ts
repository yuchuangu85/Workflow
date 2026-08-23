// 内置 Skill（主设计 §12.2/§13.2）：commit.conventional 与 transition.default。
import type { SkillManifest } from "./types";

export const BUILTIN_SKILLS: SkillManifest[] = [
  {
    skillManifest: 1,
    id: "commit.conventional",
    name: "默认提交规范",
    version: "1.0.0",
    bindTo: "n12.commit",
    prompt:
      "fix($ticket.key): $plan.summary\n\n根因：$plan.rootCause\n证据：$evidence.summary\n验证：$verify.testResult\n\nCloses $ticket.key",
    variables: {
      key: "$ticket.key",
      summary: "$plan.summary",
      rootCause: "$plan.rootCause",
      evidence: "$evidence.summary",
      testResult: "$verify.testResult",
    },
    rules: [
      {
        field: "subject",
        pattern: "^fix\\([A-Z]+-\\d+\\)",
        required: true,
        error: "标题缺少单号前缀",
      },
    ],
    requiresApproval: true,
  },
  {
    skillManifest: 1,
    id: "transition.default",
    name: "默认走单规范",
    version: "1.0.0",
    bindTo: "n16.transition",
    variables: {
      key: "$ticket.key",
      hash: "$commit.shortHash",
      branch: "$commit.branch",
      verifier: "$verify.verifier",
      testResult: "$verify.testResult",
    },
    defaults: { targetStatus: "Resolved", resolution: "Fixed", fixVersionSource: "ticket" },
    commentTemplate:
      "已修复并验证：commit {{hash}}（分支 {{branch}}）。验证人：{{verifier}}。测试：{{testResult}}",
    rules: [
      { field: "resolution", required: true, error: "必须选择解决结果" },
      { field: "targetStatus", required: true, error: "必须选择目标状态" },
    ],
    requiresApproval: true,
  },
];
