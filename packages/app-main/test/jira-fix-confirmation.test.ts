import type { AgentInteraction } from "@jira/shared-ipc";
import { afterEach, expect, it, vi } from "vitest";
import { confirmFixDecision } from "../src/jira-fix-confirmation";

const pending = (): AgentInteraction => ({
  id: "request-1",
  agentRunId: "run-1",
  revision: 1,
  kind: "permission",
  prompt: "MX-42: send verified logs to the local model?",
  schema: { type: "boolean" },
  intentHash: "7".repeat(64),
  humanOnly: true,
  state: "pending",
  expiresAt: new Date(Date.now() + 90_000).toISOString(),
});
afterEach(() => vi.useRealTimers());

it.each([true, false])("attests only the explicit native decision (allow=%s)", async (allow) => {
  const request = pending();
  const show = vi
    .fn()
    .mockResolvedValueOnce({ response: 0 })
    .mockResolvedValueOnce({ response: 1 });
  expect(await confirmFixDecision(request, allow, show)).toBe(false);
  expect(await confirmFixDecision(request, allow, show)).toBe(true);
  const [box] = show.mock.calls[0];
  expect(box).toMatchObject({
    defaultId: 0,
    cancelId: 0,
    buttons: ["返回，暂不决定", allow ? "允许本次分析" : "拒绝本次分析"],
  });
  for (const exact of [
    request.prompt,
    request.id,
    request.agentRunId,
    request.intentHash,
    request.expiresAt,
  ])
    expect(box.detail).toContain(exact);
});

it("never attests stale decisions, even if the native window outlives the request", async () => {
  vi.useFakeTimers();
  const request = pending();
  const show = vi.fn(async () => {
    vi.setSystemTime(Date.parse(request.expiresAt));
    return { response: 1 };
  });
  expect(await confirmFixDecision(request, true, show)).toBe(false);
  expect(await confirmFixDecision(request, true, show)).toBe(false);
  expect(show).toHaveBeenCalledTimes(1);
});
