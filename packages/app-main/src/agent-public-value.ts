import { redactObject } from "@jira/shared-telemetry";

/** Public projections only: logical IDs (root/skill) are not filesystem paths. */
export function agentPublicValue(value: unknown): unknown {
  const clean = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(clean);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item)
      .filter(([key]) => !/^(reasoning|chainOfThought|rawPrompt|credential|apiKey|accessToken)$/i.test(key))
      .map(([key, child]) => [key, clean(child)]));
    if (typeof item === "string") return item
      .replace(/file:\/\/[^\s"'<>]+/gi, "<host-path>")
      .replace(/\\\\[^\s"'<>]+/g, "<host-path>")
      .replace(/(^|[\s"'=(])(?:\/(?!\/)[^\s"'<>]+|[A-Z]:[\\/][^\s"'<>]+)/g,
        (_match, prefix: string) => `${prefix}<host-path>`);
    return item;
  };
  return clean(redactObject(value));
}
