import { TypedError } from "@jira/shared-ipc";

/** Match the loopback hosts accepted by host-created provider profiles. */
export function assertLoopbackBearerEndpoint(endpoint: string | URL): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypedError("E_VALIDATION", "LLM endpoint URL invalid");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw new TypedError(
      "E_VALIDATION",
      "LLM endpoint must be HTTP(S) without embedded credentials",
    );
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw new TypedError(
      "E_PERMISSION",
      "Anthropic bearer credentials require a loopback endpoint",
    );
}

export function assertResolvedBearerToken(token: unknown): asserts token is string {
  // Treat the token as opaque; reject whitespace and non-header characters rather than normalizing it.
  if (typeof token !== "string" || !token || /[^!-~]/.test(token))
    throw new TypedError("E_AUTH", "LLM credential unavailable");
}
