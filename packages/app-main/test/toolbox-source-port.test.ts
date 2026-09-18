import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RepoManager, SourceIndexService, Suspect } from "@jira/source-index";
import { createToolboxSourceAndGitPorts } from "../src/toolbox-source-port";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "toolbox-source-port-"));
const repo = path.join(root, "repo");
const sourceText = `${Array.from({ length: 240 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function context(signal = new AbortController().signal) {
  return { traceId: "trace-1", signal };
}

beforeAll(() => {
  fs.mkdirSync(repo);
  git("init", "--initial-branch=develop");
  git("config", "user.email", "toolbox@example.test");
  git("config", "user.name", "Toolbox Tester");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "sample.ts"), sourceText);
  git("add", "src/sample.ts");
  git("commit", "-m", "MX-101 initial source");
  fs.writeFileSync(path.join(repo, "src", "sample.ts"), `${sourceText}working change\n`);
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(options: {
  canReadDiff?: (input: Record<string, unknown>, ctx: ReturnType<typeof context>) => boolean;
  maxSourceContextLines?: () => number | undefined;
} = {}) {
  const locate = vi.fn(async (): Promise<Suspect[]> => []);
  const blame = vi.fn(async () => ({
    hash: git("rev-parse", "HEAD"),
    author: "Toolbox Tester",
    ts: "2026-09-14T00:00:00.000Z",
    summary: "MX-101 initial source",
    ticketRefs: ["MX-101"],
  }));
  const manager = {
    status: vi.fn(() => ({ path: repo })),
    readFile: vi.fn(async (_repoId: string, file: string) => fs.readFileSync(path.join(repo, file), "utf8")),
  } as unknown as RepoManager;
  const service = { locate, blame } as unknown as SourceIndexService;
  const allowRepository = vi.fn((repoId: string) => {
    if (repoId !== "repo-1") throw Object.assign(new Error("unknown repository"), { code: "E_NOT_FOUND" });
  });
  return {
    locate,
    manager,
    allowRepository,
    ports: createToolboxSourceAndGitPorts({
      manager,
      service,
      allowRepository,
      ...(options.canReadDiff ? { canReadDiff: options.canReadDiff } : {}),
      ...(options.maxSourceContextLines ? { maxSourceContextLines: options.maxSourceContextLines } : {}),
    }),
  };
}

describe("createToolboxSourceAndGitPorts", () => {
  it("reads a bounded source file line window after repository authorization", async () => {
    const { ports, manager, allowRepository } = fixture();
    const result = await ports.source.readFile(
      { repoId: "repo-1", path: "src/sample.ts", fromLine: 21, toLine: 24 },
      context(),
    );

    expect(result.data).toEqual({
      lines: [
        { no: 21, text: "line 21" },
        { no: 22, text: "line 22" },
        { no: 23, text: "line 23" },
        { no: 24, text: "line 24" },
      ],
      totalLines: 241,
      truncated: true,
    });
    expect(allowRepository.mock.invocationCallOrder[0]).toBeLessThan(
      (manager.readFile as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
    );
    await expect(
      ports.source.readFile({ repoId: "repo-1", path: "src/sample.ts", fromLine: 1, toLine: 201 }, context()),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("applies the host-owned sourceContextLines hard budget to read and show", async () => {
    const { ports } = fixture({ maxSourceContextLines: () => 2 });
    await expect(
      ports.source.readFile({ repoId: "repo-1", path: "src/sample.ts", fromLine: 1, toLine: 3 }, context()),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    const shown = await ports.git.show(
      { repoId: "repo-1", ref: "HEAD", path: "src/sample.ts", maxLines: 5 },
      context(),
    );
    expect(shown.data.lines).toHaveLength(2);
    expect(shown.truncated).toBe(true);
  });

  it("maps bounded locate inputs and filters symbol definitions by signature kind", async () => {
    const { ports, locate } = fixture();
    locate.mockResolvedValueOnce([
      { repoId: "repo-1", file: "src/sample.ts", line: 1, symbol: "Sample", score: 1, hitBy: "symbol", evidence: "export class Sample" },
    ]);
    const located = await ports.source.locate(
      { query: "Sample", kind: "symbol", topK: 20, repos: ["repo-1"] },
      context(),
    );
    expect(locate).toHaveBeenLastCalledWith({
      query: "Sample",
      kind: "symbol",
      topK: 20,
      repos: ["repo-1"],
    });
    expect(located.data).toMatchObject({ suspects: [{ file: "src/sample.ts", symbol: "Sample" }] });

    locate.mockResolvedValueOnce([
      { repoId: "repo-1", file: "src/sample.ts", line: 1, symbol: "Sample", score: 1, hitBy: "symbol", evidence: "export class Sample" },
      { repoId: "repo-1", file: "src/sample.ts", line: 2, symbol: "Sample", score: 1, hitBy: "symbol", evidence: "function Sample()" },
    ]);
    const symbols = await ports.source.symbols(
      { repoId: "repo-1", symbol: "Sample", kind: "method" },
      context(),
    );
    expect(symbols.data).toEqual({
      definitions: [{ file: "src/sample.ts", line: 2, signature: "function Sample()" }],
    });
  });

  it("returns safe bounded git log and historical file content", async () => {
    const { ports } = fixture();
    const log = await ports.git.log({ repoId: "repo-1", maxResults: 5 }, context());
    expect(log.data).toMatchObject({
      commits: [
        expect.objectContaining({
          author: "Toolbox Tester",
          subject: "MX-101 initial source",
          ticketRefs: ["MX-101"],
        }),
      ],
    });
    expect(JSON.stringify(log.data)).not.toContain(repo);

    const shown = await ports.git.show(
      { repoId: "repo-1", ref: "HEAD", path: "src/sample.ts", maxLines: 2 },
      context(),
    );
    expect(shown).toMatchObject({
      data: { lines: ["line 1", "line 2"], truncated: true },
      truncated: true,
    });
  });

  it("rejects unknown repositories, traversal, invalid refs, and already-aborted calls", async () => {
    const { ports, manager } = fixture();
    await expect(ports.git.log({ repoId: "missing" }, context())).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    await expect(
      ports.git.show({ repoId: "repo-1", ref: "HEAD", path: "../secret" }, context()),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(
      ports.git.show({ repoId: "repo-1", ref: "HEAD~1", path: "src/sample.ts" }, context()),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });

    const controller = new AbortController();
    controller.abort();
    await expect(ports.git.log({ repoId: "repo-1" }, context(controller.signal))).rejects.toMatchObject({
      code: "E_ABORTED",
    });
    expect(manager.status).not.toHaveBeenCalled();
  });

  it("denies git.diff by default and returns an authorized path-scoped diff", async () => {
    const denied = fixture();
    await expect(denied.ports.git.diff({ repoId: "repo-1" }, context())).rejects.toMatchObject({
      code: "E_PERMISSION",
    });

    const canReadDiff = vi.fn(() => true);
    const authorized = fixture({ canReadDiff });
    const result = await authorized.ports.git.diff(
      { repoId: "repo-1", path: "src/sample.ts" },
      context(),
    );
    expect(canReadDiff).toHaveBeenCalledWith(
      { repoId: "repo-1", path: "src/sample.ts" },
      expect.objectContaining({ traceId: "trace-1" }),
    );
    expect(result.data).toMatchObject({
      diffText: expect.stringContaining("+working change"),
      stat: { files: 1, insertions: 1, deletions: 0 },
    });
    expect(JSON.stringify(result.data)).not.toContain(repo);
  });
});
