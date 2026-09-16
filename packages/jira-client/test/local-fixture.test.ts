import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitFixture, type GitFixture } from "../../../test-fixtures/git";
import { createJiraFixture, type JiraFixture } from "../../../test-fixtures/jira";
import { JiraTransport } from "../src/transport";

const jiraFixtures: JiraFixture[] = [];
const gitFixtures: GitFixture[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(jiraFixtures.splice(0).map((fixture) => fixture.close()));
  for (const fixture of gitFixtures.splice(0)) fixture.cleanup();
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function transport(baseUrl: string): JiraTransport {
  return new JiraTransport({
    baseUrl,
    tokenProvider: async () => "fixture-token",
    requestTimeoutMs: 2_000,
    maxRetries: 2,
    maxRetryDelayMs: 20,
  });
}

describe("local Jira fixture", () => {
  it("queues a 429 response before a successful retry", async () => {
    const fixture = createJiraFixture({
      routes: [
        {
          path: "/jira/rest/api/3/issue/MX-1",
          responses: [
            { status: 429, headers: { "retry-after": "0" }, json: { errorMessages: ["rate limited"] } },
            { json: { key: "MX-1", fields: { summary: "fixture issue" } } },
          ],
        },
      ],
    });
    jiraFixtures.push(fixture);
    await fixture.start();

    await expect(transport(fixture.baseUrl).request("GET", "/rest/api/3/issue/MX-1")).resolves.toMatchObject({
      key: "MX-1",
    });
    expect(fixture.count("GET", "/jira/rest/api/3/issue/MX-1")).toBe(2);
  });

  it("serves malformed JSON and configurable partial responses", async () => {
    const fixture = createJiraFixture({
      routes: [
        { path: "/jira/malformed", responses: { malformedJson: "{broken" } },
        {
          path: "/jira/partial",
          responses: {
            status: 206,
            headers: { "content-type": "application/octet-stream" },
            chunks: [{ body: "part-" }, { body: "two", delayMs: 10 }],
          },
        },
      ],
    });
    jiraFixtures.push(fixture);
    await fixture.start();

    await expect(transport(fixture.baseUrl).request("GET", "/malformed")).rejects.toMatchObject({ code: "E_SERVER" });
    await expect(transport(fixture.baseUrl).stream("/partial")).rejects.toMatchObject({
      code: "E_SERVER",
      status: 206,
    });
  });

  it("keeps scenario state across a same-port server restart", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-jira-state-"));
    tempRoots.push(root);
    const fixture = createJiraFixture({
      statePath: path.join(root, "state.json"),
      routes: [
        {
          path: "/jira/scenario",
          responses: [{ json: { step: 1 } }, { json: { step: 2 } }],
        },
      ],
    });
    jiraFixtures.push(fixture);
    await fixture.start();
    const origin = fixture.origin;

    await expect(fetch(`${fixture.baseUrl}/scenario`).then((response) => response.json())).resolves.toEqual({ step: 1 });
    await fixture.restart();
    await expect(fetch(`${fixture.baseUrl}/scenario`).then((response) => response.json())).resolves.toEqual({ step: 2 });

    expect(fixture.origin).toBe(origin);
    expect(fixture.state().starts).toBe(2);
  });
});

describe("local Git fixture", () => {
  it("creates an isolated repository, remote, clone, and enforceable hook", () => {
    const fixture = createGitFixture({ initialFiles: { "src/value.txt": "one\n" } });
    gitFixtures.push(fixture);

    expect(fixture.run(["status", "--porcelain"])).toBe("");
    expect(fixture.run(["show", "HEAD:src/value.txt"])).toBe("one");
    const clonePath = fixture.clone();
    expect(fixture.run(["show", "HEAD:src/value.txt"], clonePath)).toBe("one");

    fixture.installHook("pre-receive", 'echo "fixture push rejected" >&2\nexit 1\n', "remote");
    fixture.write("src/value.txt", "two\n");
    fixture.commit("fixture: update value");
    expect(() => fixture.run(["push", "origin", "main"])).toThrow(/fixture push rejected/);
  });
});
