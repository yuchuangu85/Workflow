// mcp-servers.json 校验（config-schema-spec Schema 4）。
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import * as schemaJson from "../schema/mcp-servers.schema.json";
import type { McpConfig } from "./types";

export interface ValidationIssue {
  path: string;
  message: string;
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validate = ajv.compile<McpConfig>(schemaJson);

export function validateMcpConfig(data: unknown): ValidationIssue[] {
  if (validate(data)) return [];
  return (validate.errors ?? []).map((e) => ({
    path: e.instancePath || "(root)",
    message: e.message ?? "unknown",
  }));
}

export function semanticIssues(config: McpConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (const s of config.servers) {
    if (seen.has(s.id)) issues.push({ path: "/servers", message: "服务器 id 重复: " + s.id });
    seen.add(s.id);
    if ((s.transport === "http" || s.transport === "sse") && s.url?.startsWith("http://")) {
      const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(s.url);
      if (!isLocal)
        issues.push({ path: "/servers/" + s.id, message: "http 明文仅允许 localhost（安全默认）" });
    }
  }
  return issues;
}
