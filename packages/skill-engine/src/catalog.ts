import type { SkillBindTo } from "./types";

// 变量目录（skill-variable-catalog.md P0-5 契约 v1）：Skill 模板可引用的全部上下文变量。
// config-schema 语义校验（variables 值）以本目录为唯一依据。

export type VariableType = "string" | "string[]" | "number" | "boolean";
export type VariableScope = "all" | "commit" | "transition";

export interface CatalogEntry {
  type: VariableType;
  scope: VariableScope;
  description: string;
}

const S = "string";
const SA = "string[]";
const N = "number";
const B = "boolean";

export const VARIABLE_CATALOG: Record<string, CatalogEntry> = {
  // §2 $ticket
  "ticket.key": { type: S, scope: "all", description: "单号" },
  "ticket.title": { type: S, scope: "all", description: "标题" },
  "ticket.type": { type: S, scope: "all", description: "类型" },
  "ticket.status": { type: S, scope: "all", description: "Jira 状态" },
  "ticket.priority": { type: S, scope: "all", description: "优先级" },
  "ticket.assignee": { type: S, scope: "all", description: "指派人" },
  "ticket.reporter": { type: S, scope: "all", description: "报告人" },
  "ticket.project": { type: S, scope: "all", description: "项目 key" },
  "ticket.components": { type: SA, scope: "all", description: "组件" },
  "ticket.labels": { type: SA, scope: "all", description: "标签" },
  "ticket.fixVersions": { type: SA, scope: "all", description: "修复版本" },
  "ticket.affectsVersions": { type: SA, scope: "all", description: "影响版本" },
  "ticket.descriptionMd": { type: S, scope: "all", description: "描述（Markdown）" },
  "ticket.environment": { type: S, scope: "all", description: "环境字段" },
  "ticket.url": { type: S, scope: "all", description: "工单链接" },
  // §3 $task
  "task.id": { type: S, scope: "all", description: "任务 ID" },
  "task.traceId": { type: S, scope: "all", description: "追踪 ID" },
  "task.node": { type: S, scope: "all", description: "当前节点" },
  "task.startedAt": { type: S, scope: "all", description: "开始时间 ISO" },
  "task.finishedAt": { type: S, scope: "all", description: "完成时间 ISO" },
  "task.durationMs": { type: N, scope: "all", description: "总耗时" },
  // §4 $analysis（commit/transition）
  "analysis.category": { type: S, scope: "commit", description: "故障分类" },
  "analysis.confidence": { type: N, scope: "commit", description: "置信度 0~1" },
  "analysis.primaryAgent": { type: S, scope: "commit", description: "主分析 Agent" },
  "analysis.topHypothesis": { type: S, scope: "commit", description: "首要根因假设" },
  "analysis.hypothesesCount": { type: N, scope: "commit", description: "假设条数" },
  "analysis.suspectsCount": { type: N, scope: "commit", description: "嫌疑点数" },
  "analysis.topSuspect": { type: S, scope: "commit", description: "首要嫌疑点" },
  // §5 $evidence
  "evidence.summary": { type: S, scope: "commit", description: "证据摘要" },
  "evidence.refs": { type: SA, scope: "commit", description: "证据引用 ID 列表" },
  "evidence.refsCount": { type: N, scope: "commit", description: "引用数" },
  // §6 $plan
  "plan.strategy": { type: S, scope: "commit", description: "方案标识" },
  "plan.summary": { type: S, scope: "commit", description: "方案摘要" },
  "plan.rootCause": { type: S, scope: "commit", description: "根因结论" },
  "plan.files": { type: SA, scope: "commit", description: "改动文件" },
  "plan.filesCount": { type: N, scope: "commit", description: "改动文件数" },
  "plan.risk": { type: S, scope: "commit", description: "影响面评估" },
  "plan.testPlan": { type: S, scope: "commit", description: "测试建议" },
  "plan.diffStat": { type: S, scope: "commit", description: "变更统计" },
  // §7 $commit（仅 transition）
  "commit.hash": { type: S, scope: "transition", description: "完整 hash" },
  "commit.shortHash": { type: S, scope: "transition", description: "短 hash" },
  "commit.subject": { type: S, scope: "transition", description: "提交标题" },
  "commit.message": { type: S, scope: "transition", description: "完整 message" },
  "commit.branch": { type: S, scope: "transition", description: "分支" },
  "commit.repoId": { type: S, scope: "transition", description: "仓库 id" },
  "commit.author": { type: S, scope: "transition", description: "提交人" },
  "commit.pushedAt": { type: S, scope: "transition", description: "推送时间 ISO" },
  // §8 $verify（仅 transition）
  "verify.verifier": { type: S, scope: "transition", description: "验证人" },
  "verify.passed": { type: B, scope: "transition", description: "是否通过" },
  "verify.finishedAt": { type: S, scope: "transition", description: "验证完成时间 ISO" },
  "verify.buildResult": { type: S, scope: "transition", description: "构建结果" },
  "verify.testResult": { type: S, scope: "transition", description: "测试结果" },
  "verify.diffReviewed": { type: B, scope: "transition", description: "diff 复核完成" },
  "verify.checklistText": { type: S, scope: "transition", description: "验证清单预格式化文本" },
  // §9 $transitions（仅 transition）
  "transitions.available": { type: SA, scope: "transition", description: "可达 transition id" },
  "transitions.availableNames": {
    type: SA,
    scope: "transition",
    description: "可达 transition 名称",
  },
  "transitions.requiredFields": { type: SA, scope: "transition", description: "必填字段" },
  // §10 $runtime
  "runtime.now": { type: S, scope: "all", description: "渲染时刻 ISO" },
  "runtime.user": { type: S, scope: "all", description: "当前用户" },
  "runtime.clientVersion": { type: S, scope: "all", description: "客户端版本" },
};

export function isKnownVariable(path: string): boolean {
  return Object.prototype.hasOwnProperty.call(VARIABLE_CATALOG, path);
}

export function catalogGroupCount(): number {
  return Object.keys(VARIABLE_CATALOG).length;
}

/** 将 Skill 绑定节点映射到变量目录的收口 scope。 */
export function variableScopeForBindTo(bindTo: SkillBindTo): "commit" | "transition" | undefined {
  if (bindTo === "n12.commit") return "commit";
  if (bindTo === "n16.transition") return "transition";
  return undefined;
}

/** 变量是否可用于指定节点（scope=all 或匹配节点）。 */
export function isVariableAvailable(path: string, node: "commit" | "transition"): boolean {
  const entry = VARIABLE_CATALOG[path];
  if (!entry) return false;
  return entry.scope === "all" || entry.scope === node;
}

/**
 * 变量是否可用于指定 Skill Manifest。
 * 未绑定 commit/transition 的节点只能使用 scope=all 变量；未知变量由模板层继续按
 * “空字符串 + 告警”处理，但不能绕过已知变量的节点边界。
 */
export function isVariableAvailableForBindTo(path: string, bindTo: SkillBindTo): boolean {
  const entry = VARIABLE_CATALOG[path];
  if (!entry) return false;
  const node = variableScopeForBindTo(bindTo);
  return entry.scope === "all" || entry.scope === node;
}
