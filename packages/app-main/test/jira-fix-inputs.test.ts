import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createJiraFixEvidenceLoader } from "../src/jira-fix-evidence";
import { createJiraFixLocalModel } from "../src/jira-fix-model";
import type { JiraTicket } from "@jira/jira-client";

const signal = () => new AbortController().signal;
const key = "MX-100";
const data = Buffer.from("\uFEFF单行日志\n", "utf8");
const file = {
  id: "123",
  filename: "main.log",
  mimeType: "text/plain",
  size: data.length,
  created: "",
};
function jiraFixture() {
  const issue = { key, title: "fixture", descriptionMd: "evidence" } as JiraTicket;
  return {
    getIssue: vi.fn(async () => issue),
    listAttachments: vi.fn(async () => [file]),
    downloadAttachment: vi.fn(async () => data),
  };
}
it("loads a ticket's real attachment IDs exactly once, preserving BOM and original byte digest", async () => {
  const source = jiraFixture();
  const result = await createJiraFixEvidenceLoader(() => source)(key, signal());
  expect(result.evidence).toEqual([
    { id: "123", text: data.toString(), sha256: createHash("sha256").update(data).digest("hex") },
  ]);
  expect(source.downloadAttachment.mock.calls).toHaveLength(1);
  expect(source.downloadAttachment).toHaveBeenCalledWith(
    "123",
    expect.objectContaining({ maxBytes: data.length }),
  );
  source.getIssue.mockResolvedValueOnce({ key: "OTHER-1" } as JiraTicket);
  await expect(createJiraFixEvidenceLoader(() => source)(key, signal())).rejects.toThrow(/不一致/);
  expect(source.listAttachments).toHaveBeenCalledTimes(1);
});
it("rejects unsupported/duplicate/over-budget inventories before any download and binary or truncated text before analysis", async () => {
  const source = jiraFixture(),
    load = createJiraFixEvidenceLoader(() => source);
  for (const inventory of [
    [],
    [file, file],
    [{ ...file, filename: "video.mp4" }],
    [{ ...file, id: "invalid/id" }],
    [{ ...file, size: 256 * 1024 + 1 }],
    [{ ...file, size: 0 }],
  ]) {
    source.listAttachments.mockResolvedValueOnce(inventory);
    await expect(load(key, signal())).rejects.toThrow();
  }
  await expect(
    createJiraFixEvidenceLoader(
      () => source,
      () => file.size,
    )(key, signal()),
  ).rejects.toThrow();
  expect(source.downloadAttachment).not.toHaveBeenCalled();
  for (const bytes of [
    Buffer.alloc(2),
    Buffer.alloc(data.length, 0xff),
    Buffer.alloc(data.length),
  ]) {
    source.downloadAttachment.mockResolvedValueOnce(bytes);
    await expect(load(key, signal())).rejects.toThrow();
  }
});
const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function localModelFixture() {
  const home = mkdtempSync(path.join(os.tmpdir(), "fix-local-model-"));
  homes.push(home);
  const filename = path.join(home, "config.json"),
    origin = "http://127.0.0.1:22494";
  vi.stubEnv("MX_AGENT_FIX_MODEL_ORIGIN", origin);
  vi.stubEnv("MX_AGENT_FIX_MODEL_PROVIDER", "fixture");
  function save(overrides = {}) {
    writeFileSync(
      filename,
      JSON.stringify({
        version: 1,
        llm: {
          default: "fixture",
          providers: [
            {
              id: "fixture",
              kind: "api",
              model: "test-model",
              protocol: "openai-compatible",
              apiKey: "vault://jira-fix-local-model",
              baseUrl: origin + "/v1",
              ...overrides,
            },
          ],
        },
      }),
    );
  }
  const audit = { append: vi.fn() };
  save();
  const vault = { get: vi.fn(async () => "test-local-model-key") };
  return {
    filename,
    origin,
    audit,
    vault,
    save,
    model: () => createJiraFixLocalModel(filename, audit, vault),
  };
}
const request = {
  role: "inspect" as const,
  instructions: "inspect test input",
  input: { ticket: "private-fixture" },
  schema: { type: "object" },
};
it("uses only explicitly pinned loopback inference, calls chat once with no tools, and refuses a rotated binding", async () => {
  const f = localModelFixture();
  const fetch = vi.fn(async () =>
    Response.json({ choices: [{ message: { content: '{"ok":true}' } }] }),
  );
  vi.stubGlobal("fetch", fetch);
  const selected = f.model()!;
  expect(selected.displayLabel).toBe("fixture / test-model / " + f.origin);
  await expect(selected.invoke(request)).resolves.toEqual({ ok: true });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(f.vault.get).toHaveBeenCalledExactlyOnceWith("jira-fix-local-model");
  expect(fetch).toHaveBeenCalledWith(
    f.origin + "/v1/chat/completions",
    expect.objectContaining({ redirect: "manual" }),
  );
  expect(JSON.stringify(fetch.mock.calls)).not.toContain('"tools":');
  expect(f.audit.append).toHaveBeenCalled();
  expect(JSON.stringify(f.audit.append.mock.calls)).not.toContain("private-fixture");
  f.save({ model: "changed" });
  await expect(selected.invoke(request)).rejects.toThrow();
  writeFileSync(f.filename, "{");
  expect(() => f.model()).toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("does not infer model authority from the default profile, an external URL, a secret or a CLI provider", () => {
  const f = localModelFixture();
  for (const settings of [
    { baseUrl: "http://127.0.0.1:22495/v1" },
    { baseUrl: "https://example.invalid" },
    { apiKey: "vault://fixture" },
    { kind: "cli", command: "fixture" },
  ]) {
    f.save(settings);
    expect(() => f.model()).toThrow();
  }
  vi.stubEnv("MX_AGENT_FIX_MODEL_ORIGIN", undefined);
  vi.stubEnv("MX_AGENT_FIX_MODEL_PROVIDER", undefined);
  expect(f.model()).toBeUndefined();
});
