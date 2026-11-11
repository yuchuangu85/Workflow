const string = { type: "string" };
const array = items => ({ type: "array", items });
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
export const citation = object({ path: string, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 }, quote: string });
const build = object({ id: string, packageName: string, versionName: string, versionCode: string, buildId: string, logPaths: array(string), mappingRequired: { type: "boolean" }, decodeRequired: { type: "boolean" }, evidence: array(citation) });
const analysis = object({ summary: string, hypotheses: array(object({ cause: string, confidence: { type: "number", minimum: 0, maximum: 1 }, evidence: array(citation) })), videoEvidence: array(object({ videoPath: string, framePath: string, seconds: { type: "number", minimum: 0 }, observation: string })), limitations: array(string) });
export const schemas = {
  inspect: object({ builds: array(build), categories: array({ type: "string", enum: ["crash", "anr", "general"] }), videoPaths: array(string) }),
  mapping: object({ identity: object({ packageName: string, versionName: string, versionCode: string, buildId: string }), mappingPath: string, provenance: string }),
  decode: object({ logs: array(object({ path: string, originalPath: string, method: { type: "string", enum: ["retrace", "decrypt", "unpack", "plain"] }, lineMap: array(object({ decodedStart: { type: "integer", minimum: 1 }, decodedEnd: { type: "integer", minimum: 1 }, originalStart: { type: "integer", minimum: 1 }, originalEnd: { type: "integer", minimum: 1 } })) })) }),
  crash: analysis, anr: analysis, general: analysis, video: analysis,
  reconstruct: object({ scenario: object({ timeline: array(object({ event: string, evidenceRefs: array(string) })), preconditions: array(string), steps: array(string), expected: string, actual: string }), reproduction: object({ status: { type: "string", enum: ["hypothesis", "observed"] }, model: string, steps: array(string), testPlan: array(string), limitations: array(string) }) }),
  repair: object({ patch: string, summary: string, rootCause: string, comments: array(string), tests: array(string) }),
  bugfix: object({ summary: string, commitMessage: string, verificationSummary: string, remainingRisks: array(string) }),
  commit: object({ status: { type: "string", enum: ["completed", "duplicate", "rejected"] }, commitSha: string, branch: string, files: array(string), summary: string }),
  record: object({ status: { type: "string", enum: ["completed", "duplicate", "rejected"] }, bugfixFile: string, commitSha: string, summary: string }),
  comment: object({ status: { type: "string", enum: ["completed", "duplicate", "rejected"] }, commentId: string, summary: string }),
  transition: object({ status: { type: "string", enum: ["completed", "unknown", "rejected"] }, receiptId: string, summary: string }),
};

/** Small local validator for the exact subset emitted above; no dependency or coercion. */
export function validate(value, schema, label = "result") {
  if (!schema) return;
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须为对象`);
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw new Error(`${label}.${key} 缺失`);
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw new Error(`${label}.${key} 非预期字段`);
      validate(child, schema.properties[key], `${label}.${key}`);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length > 10_000) throw new Error(`${label} 必须为有界数组`);
    value.forEach((item, index) => validate(item, schema.items, `${label}[${index}]`));
  } else if (schema.type === "integer") {
    if (!Number.isSafeInteger(value)) throw new Error(`${label} 必须为整数`);
  } else if (typeof value !== schema.type || (typeof value === "number" && !Number.isFinite(value))) throw new Error(`${label} 类型错误`);
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${label} 枚举无效`);
  if (typeof value === "number" && ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) throw new Error(`${label} 超出范围`);
}
