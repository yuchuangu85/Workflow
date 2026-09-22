// skillManifest 校验（config-schema-spec §6 Schema 5）：ajv2020 严格模式 + 语义校验。
import Ajv2020 from "ajv/dist/2020";
import { TypedError } from "@jira/shared-ipc";
import { isKnownVariable, isVariableAvailableForBindTo } from "./catalog";
import type { SkillManifest } from "./types";

const SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  properties: {
    skillManifest: { const: 1 },
    id: { type: "string", pattern: "^[a-z][a-z0-9._-]*$" },
    name: { type: "string" },
    version: { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+$" },
    bindTo: {
      enum: ["n2.log-download", "n3.log-analysis", "n8.code-fix", "n12.commit", "n16.transition"],
    },
    prompt: { type: "string" },
    variables: {
      type: "object",
      additionalProperties: { type: "string", pattern: "^\\$[A-Za-z][A-Za-z0-9.]*$" },
    },
    rules: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          field: { type: "string" },
          pattern: { type: "string" },
          required: { type: "boolean", default: false },
          in: { type: "array", items: { type: "string" } },
          maxLen: { type: "integer", minimum: 1 },
          error: { type: "string" },
        },
        required: ["field"],
      },
    },
    defaults: {
      type: "object",
      additionalProperties: false,
      properties: {
        targetStatus: { type: "string" },
        resolution: { type: "string" },
        fixVersionSource: { enum: ["ticket", "fixed", "none"], default: "ticket" },
      },
    },
    commentTemplate: { type: "string" },
    model: {
      type: "object",
      additionalProperties: false,
      properties: {
        temperature: { type: "number", minimum: 0, maximum: 2 },
        maxTokens: { type: "integer", minimum: 256 },
        provider: { type: "string" },
      },
    },
    scripts: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", pattern: "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$)).+\\.py$" },
          language: { const: "python" },
          content: { type: "string", maxLength: 262144 },
          sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
          size: { type: "integer", minimum: 0, maximum: 262144 },
        },
        required: ["path", "language", "content", "sha256", "size"],
      },
    },
    requiresApproval: { type: "boolean", default: true },
  },
  required: ["skillManifest", "id", "name", "version", "bindTo"],
} as const;

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validate = ajv.compile<SkillManifest>(SCHEMA);

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Schema 校验（additionalProperties 严格拒绝，逐字段定位）。 */
export function validateManifest(data: unknown): ValidationIssue[] {
  if (validate(data)) return [];
  return (validate.errors ?? []).map((e) => {
    // 缺必填/多余字段的定位：把字段名映射进 path（契约 §6 逐字段定位）。
    const params = e.params as Record<string, unknown> | undefined;
    const field =
      typeof params?.missingProperty === "string"
        ? params.missingProperty
        : typeof params?.additionalProperty === "string"
          ? params.additionalProperty
          : null;
    return {
      path: field ? "/" + field : e.instancePath || "(root)",
      message: e.message ?? "unknown",
    };
  });
}

/**
 * 语义校验（config-schema §6 清单）：
 * ① bindTo=n16.transition 必须提供 defaults.targetStatus 与 commentTemplate；
 * ② variables 值必须存在于变量目录（skill-variable-catalog.md 为唯一依据）；
 * ③ model.provider ∈ llm.providers[].id（providers 可选传入）。
 */
export function semanticValidate(
  manifest: SkillManifest,
  opts: { providerIds?: string[] } = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (manifest.bindTo === "n16.transition") {
    if (!manifest.defaults?.targetStatus) {
      issues.push({
        path: "/defaults/targetStatus",
        message: "走单 skill 必须提供 defaults.targetStatus",
      });
    }
    if (!manifest.commentTemplate) {
      issues.push({ path: "/commentTemplate", message: "走单 skill 必须提供 commentTemplate" });
    }
  }
  for (const [alias, path] of Object.entries(manifest.variables ?? {})) {
    const clean = path.startsWith("$") ? path.slice(1) : path;
    if (!isKnownVariable(clean)) {
      issues.push({ path: "/variables/" + alias, message: "变量不在目录: " + path });
    } else if (!isVariableAvailableForBindTo(clean, manifest.bindTo)) {
      issues.push({
        path: "/variables/" + alias,
        message: "变量不适用于绑定节点 " + manifest.bindTo + ": " + path,
      });
    }
  }

  const aliases = new Set(Object.keys(manifest.variables ?? {}));
  const checkTemplateScope = (
    field: "/prompt" | "/commentTemplate",
    template: string | undefined,
  ): void => {
    if (!template) return;
    const pattern = /\{\{([A-Za-z][A-Za-z0-9.]*)\}\}|\$([A-Za-z][A-Za-z0-9.]*)/g;
    for (const match of template.matchAll(pattern)) {
      const token = match[1] ?? match[2];
      if (!token || aliases.has(token) || !isKnownVariable(token)) continue;
      if (!isVariableAvailableForBindTo(token, manifest.bindTo)) {
        issues.push({
          path: field,
          message: "变量不适用于绑定节点 " + manifest.bindTo + ": $" + token,
        });
      }
    }
  };
  checkTemplateScope("/prompt", manifest.prompt);
  checkTemplateScope("/commentTemplate", manifest.commentTemplate);

  for (const [index, rule] of (manifest.rules ?? []).entries()) {
    if (!isKnownVariable(rule.field)) continue;
    if (!isVariableAvailableForBindTo(rule.field, manifest.bindTo)) {
      issues.push({
        path: `/rules/${index}/field`,
        message: "规则变量不适用于绑定节点 " + manifest.bindTo + ": " + rule.field,
      });
    }
  }
  const provider = manifest.model?.provider;
  if (provider && opts.providerIds && !opts.providerIds.includes(provider)) {
    issues.push({
      path: "/model/provider",
      message: "provider 不在 llm.providers 注册表: " + provider,
    });
  }
  for (const [index, rule] of (manifest.rules ?? []).entries()) {
    if (!rule.pattern) continue;
    try {
      new RegExp(rule.pattern);
    } catch {
      issues.push({ path: `/rules/${index}/pattern`, message: "无效正则表达式" });
    }
  }
  return issues;
}

/** 校验入口：Schema + 语义，失败抛带定位信息的错误（编码规范 §3 分层）。 */
export function assertValidManifest(manifest: unknown, opts?: { providerIds?: string[] }): void {
  const schemaIssues = validateManifest(manifest);
  if (schemaIssues.length > 0) {
    const first = schemaIssues[0];
    throw new TypedError(
      "E_VALIDATION",
      "skillManifest 校验失败: " + first.path + " " + first.message,
    );
  }
  const semantic = semanticValidate(manifest as SkillManifest, opts);
  if (semantic.length > 0) {
    const first = semantic[0];
    throw new TypedError(
      "E_VALIDATION",
      "skillManifest 语义校验失败: " + first.path + " " + first.message,
    );
  }
}
