// skillManifest 校验（config-schema-spec §6 Schema 5）：ajv2020 严格模式 + 语义校验。
import Ajv2020 from "ajv/dist/2020";
import { TypedError } from "@mx/shared-ipc";
import { isKnownVariable } from "./catalog";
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
    bindTo: { enum: ["n3.log-analysis", "n8.code-fix", "n12.commit", "n16.transition"] },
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

const LEGACY_APPLICATION_SKILL_FIELDS = new Set([
  "scripts",
  "python",
  "runtime",
  "tools",
  "entry",
  "entrypoint",
  "capabilities",
  "requirements",
]);

function legacyApplicationSkillIssues(data: unknown): ValidationIssue[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  for (const field of LEGACY_APPLICATION_SKILL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      return [{
        path: `/${field}`,
        message:
          `Legacy Application Skill field "${field}" is unsupported in Node Skill manifests; ` +
          "migrate executable behavior to a configured Application Skill Root and declared Tool.",
      }];
    }
  }
  return [];
}

/** Schema 校验（additionalProperties 严格拒绝，逐字段定位）。 */
export function validateManifest(data: unknown): ValidationIssue[] {
  const legacyIssues = legacyApplicationSkillIssues(data);
  if (legacyIssues.length > 0) return legacyIssues;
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
    }
  }
  const provider = manifest.model?.provider;
  if (provider && opts.providerIds && !opts.providerIds.includes(provider)) {
    issues.push({
      path: "/model/provider",
      message: "provider 不在 llm.providers 注册表: " + provider,
    });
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
