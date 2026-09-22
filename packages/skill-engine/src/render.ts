// Skill 渲染引擎（主设计 §12.4 + skill-variable-catalog P0-5）：
// 变量注入 → 模板渲染（$ticket.key 与 {{ticket.key}} 等价）→ rules 确定性校验。
import { isKnownVariable } from "./catalog";
import { assertValidManifest } from "./validate";
import type { SkillManifest, SkillRule } from "./types";

export type RenderContext = Record<string, unknown>;

export interface RenderResult {
  text: string;
  warnings: string[];
}

export interface RuleError {
  ruleIndex: number;
  field: string;
  message: string;
}

export interface RuleCheckResult {
  ok: boolean;
  errors: RuleError[];
}

export interface RenderAndValidateResult {
  ok: boolean;
  attempts: number;
  output: string;
  warnings: string[];
  errors: RuleError[];
}

export interface RenderOptions {
  /** 生产入口启用，拒绝未通过 bindTo scope 语义校验的 Manifest。 */
  enforceScope?: boolean;
}

/** 深度取值：ctx.ticket.key。 */
function getPath(ctx: RenderContext, path: string): unknown {
  let cur: unknown = ctx;
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function formatValue(v: unknown, path: string, warnings: string[]): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => String(x)).join(", ");
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  // 对象不可直接渲染（必须取子字段，契约 §1）。
  warnings.push("对象不可直接渲染：" + path + "（必须取子字段）");
  return "";
}

/**
 * 模板渲染：$ticket.key 与 {{ticket.key}} 两种写法等价（同一目录）。
 * 未知变量（目录外）→ 空 + 告警；缺失变量（目录内但上下文无值）→ 空 + 告警。
 * aliasPaths：别名 → 目录路径（缺失告警用目录路径定位，契约示例「变量缺失：commit.hash」）。
 */
export function renderTemplate(
  template: string,
  ctx: RenderContext,
  aliasPaths?: Record<string, string>,
): RenderResult {
  const warnings: string[] = [];
  // 先处理 {{name}}（commentTemplate 写法），再处理 $name（prompt 写法）。
  let text = template.replace(/\{\{([A-Za-z][A-Za-z0-9.]*)\}\}/g, (_m, name: string) => {
    return renderVariable(name, ctx, warnings, aliasPaths);
  });
  text = text.replace(/\$([A-Za-z][A-Za-z0-9.]*)/g, (_m, name: string) => {
    return renderVariable(name, ctx, warnings, aliasPaths);
  });
  return { text, warnings };
}

function renderVariable(
  name: string,
  ctx: RenderContext,
  warnings: string[],
  aliasPaths?: Record<string, string>,
): string {
  // 别名绑定表优先：variables 注入的别名（如 {{hash}}）直接取值，不查目录。
  if (Object.prototype.hasOwnProperty.call(ctx, name)) {
    const v = ctx[name];
    if (v === undefined || v === null) {
      const path = aliasPaths?.[name];
      warnings.push(
        path
          ? "变量缺失：" + path + "（当前上下文尚无该值）"
          : "变量缺失：" + name + "（当前上下文尚无该值）",
      );
      return "";
    }
    return formatValue(v, name, warnings);
  }
  if (!isKnownVariable(name)) {
    warnings.push("未知变量：" + name + "（目录外变量渲染为空）");
    return "";
  }
  const v = getPath(ctx, name);
  if (v === undefined || v === null) {
    warnings.push("变量缺失：" + name + "（当前上下文尚无该值）");
    return "";
  }
  return formatValue(v, name, warnings);
}

/** 渲染变量绑定别名表：别名 → 目录路径（$ 前缀可省略）。 */
export function buildAliases(manifest: SkillManifest, ctx: RenderContext): RenderContext {
  const aliases: RenderContext = { ...ctx };
  for (const [alias, path] of Object.entries(manifest.variables ?? {})) {
    const clean = path.startsWith("$") ? path.slice(1) : path;
    aliases[alias] = getPath(ctx, clean);
  }
  return aliases;
}

/** rules 确定性校验（契约：field 引用缺失 → required 校验失败并提示）。 */
export function runRules(rules: SkillRule[] | undefined, ctx: RenderContext): RuleCheckResult {
  const errors: RuleError[] = [];
  (rules ?? []).forEach((rule, i) => {
    const value = getPath(ctx, rule.field);
    const missing = value === undefined || value === null || value === "";
    if (rule.required && missing) {
      errors.push({
        ruleIndex: i,
        field: rule.field,
        message: rule.error ?? "必填字段缺失：" + rule.field,
      });
      return;
    }
    if (missing) return; // 非必填且缺失：跳过
    const str = formatValue(value, rule.field, []);
    if (rule.pattern && !new RegExp(rule.pattern).test(str)) {
      errors.push({
        ruleIndex: i,
        field: rule.field,
        message: rule.error ?? "格式不匹配：" + rule.field + "（" + rule.pattern + "）",
      });
    }
    if (rule.in && !rule.in.includes(str)) {
      errors.push({
        ruleIndex: i,
        field: rule.field,
        message: rule.error ?? rule.field + " 不在允许列表：" + rule.in.join(","),
      });
    }
    if (rule.maxLen && str.length > rule.maxLen) {
      errors.push({
        ruleIndex: i,
        field: rule.field,
        message: rule.error ?? rule.field + " 超长（" + str.length + " > " + rule.maxLen + "）",
      });
    }
  });
  return { ok: errors.length === 0, errors };
}

/**
 * 渲染 + 校验。output/subject/body 是渲染结果字段，其余字段来自输入上下文。
 * 本函数是确定性模板渲染，不重复执行相同重试；LLM 重试应由上层生成链路负责。
 */
export function renderAndValidate(
  manifest: SkillManifest,
  ctx: RenderContext,
  options: RenderOptions = {},
): RenderAndValidateResult {
  if (options.enforceScope) assertValidManifest(manifest);
  const aliases = buildAliases(manifest, ctx);
  const rendered = renderTemplate(manifest.prompt ?? "", aliases, cleanAliasPaths(manifest));
  const lines = rendered.text.split(/\r?\n/);
  const ruleContext: RenderContext = {
    ...manifest.defaults,
    ...aliases,
    output: rendered.text,
    subject: lines[0] ?? "",
    body: lines.slice(1).join("\n").trim(),
  };
  const check = runRules(manifest.rules, ruleContext);
  return {
    ok: check.ok,
    attempts: 1,
    output: rendered.text,
    warnings: rendered.warnings,
    errors: check.errors,
  };
}

function cleanAliasPaths(manifest: SkillManifest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [alias, path] of Object.entries(manifest.variables ?? {})) {
    out[alias] = path.startsWith("$") ? path.slice(1) : path;
  }
  return out;
}

/** 走单评论模板渲染（commentTemplate，{{}} 写法）。 */
export function renderCommentTemplate(
  manifest: SkillManifest,
  ctx: RenderContext,
  options: RenderOptions = {},
): RenderResult {
  if (options.enforceScope) assertValidManifest(manifest);
  const aliases = buildAliases(manifest, ctx);
  return renderTemplate(manifest.commentTemplate ?? "", aliases, cleanAliasPaths(manifest));
}
