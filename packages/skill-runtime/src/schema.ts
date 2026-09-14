import Ajv2020 from "ajv/dist/2020";
import type { ApplicationSkillJsonSchema } from "@jira/shared-ipc";

function schemaValue(value: unknown): value is ApplicationSkillJsonSchema {
  return typeof value === "boolean" || (typeof value === "object" && value !== null && !Array.isArray(value));
}

function errorMessages(errors: readonly { instancePath: string; message?: string }[] | null | undefined): string[] {
  return (errors ?? []).map((error) => `${error.instancePath || "(root)"} ${error.message ?? "invalid"}`);
}

/** Compile declarations in strict Draft 2020-12 mode; remote refs and unknown keywords fail closed. */
export function applicationSkillSchemaError(schema: unknown): string | undefined {
  if (!schemaValue(schema)) return "Schema 必须是 JSON Schema 对象或布尔值";
  try {
    new Ajv2020({ allErrors: true, strict: true }).compile(schema);
    return undefined;
  } catch {
    return "Schema 不符合受支持的 JSON Schema Draft 2020-12 约束";
  }
}

/** Runtime validation never treats a schema compilation error as a passing value. */
export function validateApplicationSkillValue(schema: ApplicationSkillJsonSchema, value: unknown): string[] {
  try {
    const validator = new Ajv2020({ allErrors: true, strict: true }).compile(schema);
    return validator(value) ? [] : errorMessages(validator.errors);
  } catch {
    return ["Schema 不符合受支持的 JSON Schema Draft 2020-12 约束"];
  }
}
