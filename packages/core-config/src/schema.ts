// ajv 校验（draft 2020-12，契约 config-schema-spec §1：additionalProperties 严格拒绝）。
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import * as schemaJson from "../schema/config.schema.json";
import type { AppConfig } from "./types";

export interface ValidationIssue {
  path: string;
  message: string;
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validate = ajv.compile<AppConfig>(schemaJson);

export function validateConfig(data: unknown): ValidationIssue[] {
  if (validate(data)) return [];
  return (validate.errors ?? []).map((e) => ({
    path: e.instancePath || "(root)",
    message: e.message ?? "unknown",
  }));
}
