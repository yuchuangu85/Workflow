// mcp-servers.json 校验（config-schema-spec Schema 4）。
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import * as schemaJson from "../schema/mcp-servers.schema.json";
import { isCredentialFieldName, parseVaultRef } from "./secrets";
import { assertMcpUrl } from "./transport/security";
import type { McpConfig } from "./types";

export interface ValidationIssue {
  path: string;
  message: string;
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validate = ajv.compile<McpConfig>(schemaJson);

function blockingSecurityIssues(config: McpConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (const [index, server] of config.servers.entries()) {
    if (seen.has(server.id)) {
      issues.push({ path: `/servers/${index}/id`, message: "服务器 id 重复: " + server.id });
    }
    seen.add(server.id);

    for (const section of ["headers", "env"] as const) {
      for (const [name, value] of Object.entries(server[section] ?? {})) {
        if (isCredentialFieldName(name) && parseVaultRef(value) === null) {
          const escapedName = name.replace(/~/g, "~0").replace(/\//g, "~1");
          issues.push({
            path: `/servers/${index}/${section}/${escapedName}`,
            message: "凭证字段必须使用有效 vault:// 引用，不能保存明文",
          });
        }
      }
    }
    if (server.auth !== undefined && parseVaultRef(server.auth) === null) {
      issues.push({
        path: `/servers/${index}/auth`,
        message: "auth 必须使用有效 vault:// 引用，不能保存明文",
      });
    }

    // Structural validation already rejects envFile. Keep this guard for typed/direct callers and
    // compatibility with configurations validated by an older schema artifact.
    if (server.envFile !== undefined) {
      issues.push({
        path: `/servers/${index}/envFile`,
        message: "envFile 不受支持，请使用 env vault 引用",
      });
    }

    if ((server.transport === "http" || server.transport === "sse") && server.url) {
      try {
        assertMcpUrl(server.url);
      } catch (error) {
        issues.push({
          path: `/servers/${index}/url`,
          message: error instanceof Error ? error.message : "MCP URL 不安全",
        });
      }
    }
  }
  return issues;
}

export function validateMcpConfig(data: unknown): ValidationIssue[] {
  if (!validate(data)) {
    return (validate.errors ?? []).map((error) => ({
      path: error.instancePath || "(root)",
      message: error.message ?? "unknown",
    }));
  }
  return blockingSecurityIssues(data);
}

/**
 * Compatibility export for older ConfigStore callers. All current semantic checks are blocking and
 * already included in validateMcpConfig, so returning them again would duplicate warnings/errors.
 */
export function semanticIssues(config: McpConfig): ValidationIssue[] {
  void config;
  return [];
}
