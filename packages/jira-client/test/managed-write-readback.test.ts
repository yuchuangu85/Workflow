import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { JiraRestClient } from "../src/client";
import { adfToText, toAdf } from "../src/adf";

const baseUrl = "https://fixture.invalid";
const options = { baseUrl, deployment: "cloud" as const, tokenProvider: async () => "fixture", maxRetries: 0 };
afterEach(() => vi.unstubAllGlobals());

it("accepts only a complete unique comment listing and independently reads back the exact authored ADF", async () => {
  const client = new JiraRestClient(options);
  const text = "receipt fixture";
  const entry = { id: "42", author: { accountId: "svc" }, body: toAdf(text) };
  const edited = { ...entry, body: toAdf(text) };
  edited.body.content[0].content![0].marks = [{ type: "underline" }];
  expect(adfToText(edited.body)).toBe(text); // Display text is not write evidence.
  const lookup = () => client.confirmPostedComment("TEST-1", text, "svc");
  let page: object = {}, detail: object = {};
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    expect(init.method).toBe("GET");
    return Response.json(url.search ? page : detail);
  });
  vi.stubGlobal("fetch", fetch);
  const all = { startAt: 0, total: 1, comments: [entry] };
  for (const partial of [
    { comments: [entry] }, { ...all, startAt: 1 }, { ...all, total: 2 },
    { ...all, total: 2, comments: [entry, { ...entry, id: "43" }] }, { ...all, comments: [edited] },
  ]) {
    page = partial;
    expect(await lookup()).toBeNull();
  }
  expect(fetch).toHaveBeenCalledTimes(5); // No per-item GETs for an ambiguous listing.
  page = all;
  for (const mismatched of [edited, { ...entry, id: "43" }, { ...entry, author: { accountId: "other" } }]) {
    detail = mismatched;
    expect(await lookup()).toBeNull();
  }
  detail = entry;
  expect(await lookup()).toBe("42");
  expect(await client.confirmPostedComment("TEST-1", text, "svc", "42")).toBe("42");
});

it("G4 reconciliation requires the original completed transition, issue and preconditions, not just its operation ID", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-transition-proof-"));
  const client = new JiraRestClient({ ...options, idempotencyDir: dir });
  const key = "TEST-1", id = "6", op = "operation-123", expected = { fromStatusId: "10", toStatusId: "20" };
  let status = "10";
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === "POST") {
      status = "20";
      return new Response(null, { status: 204 });
    }
    return Response.json(url.pathname.endsWith("/transitions")
      ? { transitions: [{ id, to: { id: "20" }, fields: {} }] }
      : { key, fields: { status: { id: status } } });
  });
  vi.stubGlobal("fetch", fetch);
  try {
    expect(client.hasConfirmedTransition(op, key, id, expected)).toBe(false);
    await client.transition(key, id, {}, { idempotencyKey: op, expected });
    fetch.mockClear();
    expect(client.hasConfirmedTransition(op, key, id, expected)).toBe(true);
    expect(client.hasConfirmedTransition(op, "TEST-2", id, expected)).toBe(false);
    expect(client.hasConfirmedTransition(op, key, "7", expected)).toBe(false);
    expect(client.hasConfirmedTransition(op, key, id, { ...expected, fromStatusId: "11" })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
