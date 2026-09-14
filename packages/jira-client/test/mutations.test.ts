import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { JiraMutationJournal } from "../src/mutations";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const childRunner = path.join(packageRoot, "node_modules", ".bin", "tsx");
const mutationsModuleUrl = pathToFileURL(path.join(packageRoot, "src", "mutations.ts")).href;
const childSource = String.raw`
import * as fs from "node:fs";

void (async () => {
  const { JiraMutationJournal } = await import(process.env.JOURNAL_MODULE_URL);
  const journal = new JiraMutationJournal(process.env.JOURNAL_NAMESPACE, process.env.JOURNAL_ROOT);
  try {
    const result = await journal.run(
      process.env.JOURNAL_KEY,
      JSON.parse(process.env.JOURNAL_INTENT),
      async () => {
        fs.appendFileSync(process.env.JOURNAL_EFFECT_FILE, "operation\n");
        if (process.env.JOURNAL_MODE === "fail") throw new Error("simulated uncertain response");
        return JSON.parse(process.env.JOURNAL_RESULT);
      },
    );
    process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, result }));
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        pid: process.pid,
        code: error && typeof error === "object" && "code" in error ? error.code : undefined,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
})();
`;

interface ChildResult {
  ok: boolean;
  pid: number;
  result?: unknown;
  code?: string;
  message?: string;
}

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-mutation-journal-"));
  tempRoots.push(root);
  return root;
}

function runChild(
  root: string,
  effectFile: string,
  options: {
    namespace?: string;
    key?: string;
    intent?: unknown;
    result?: unknown;
    mode?: "complete" | "fail";
  } = {},
): ChildResult {
  const child = spawnSync(childRunner, ["--eval", childSource], {
    cwd: packageRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      JOURNAL_MODULE_URL: mutationsModuleUrl,
      JOURNAL_NAMESPACE: options.namespace ?? "https://jira.example",
      JOURNAL_ROOT: root,
      JOURNAL_KEY: options.key ?? "mutation-1",
      JOURNAL_INTENT: JSON.stringify(options.intent ?? { action: "comment", key: "MX-1" }),
      JOURNAL_RESULT: JSON.stringify(options.result ?? { id: "10001", body: "saved" }),
      JOURNAL_MODE: options.mode ?? "complete",
      JOURNAL_EFFECT_FILE: effectFile,
    },
  });

  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr).toBe("");
  return JSON.parse(child.stdout) as ChildResult;
}

function operationCount(effectFile: string): number {
  if (!fs.existsSync(effectFile)) return 0;
  return fs.readFileSync(effectFile, "utf8").split("\n").filter(Boolean).length;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("JiraMutationJournal", () => {
  it("coalesces concurrent writes for the same persistent key across client instances", async () => {
    const root = tempRoot();
    const firstClient = new JiraMutationJournal("https://jira.example", root);
    const secondClient = new JiraMutationJournal("https://jira.example", root);
    let operations = 0;
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = firstClient.run("same-key", { action: "comment", body: "hello" }, async () => {
      operations += 1;
      await blocked;
      return { id: "10001", nested: { saved: true } };
    });
    const second = secondClient.run("same-key", { body: "hello", action: "comment" }, async () => {
      operations += 1;
      return { id: "should-not-run" };
    });

    release?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(operations).toBe(1);
    expect(firstResult).toEqual({ id: "10001", nested: { saved: true } });
    expect(secondResult).toEqual(firstResult);
    expect(secondResult).not.toBe(firstResult);
  });

  it("rejects reuse of a completed key for a mismatched intent", async () => {
    const root = tempRoot();
    await new JiraMutationJournal("https://jira.example", root).run(
      "same-key",
      { action: "comment", body: "first" },
      async () => ({ id: "10001" }),
    );
    let replayed = false;

    await expect(
      new JiraMutationJournal("https://jira.example", root).run(
        "same-key",
        { action: "comment", body: "different" },
        async () => {
          replayed = true;
          return { id: "10002" };
        },
      ),
    ).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(replayed).toBe(false);
  });

  it("returns a completed receipt after an actual child-process restart without replay", () => {
    const root = tempRoot();
    const effectFile = path.join(root, "effects.log");
    const first = runChild(root, effectFile, { result: { id: "10001", body: "original" } });
    const restarted = runChild(root, effectFile, { result: { id: "replayed", body: "wrong" } });

    expect(first).toMatchObject({ ok: true, result: { id: "10001", body: "original" } });
    expect(restarted).toMatchObject({ ok: true, result: { id: "10001", body: "original" } });
    expect(restarted.pid).not.toBe(first.pid);
    expect(operationCount(effectFile)).toBe(1);
  });

  it("does not replay an uncertain failed operation after an actual child-process restart", () => {
    const root = tempRoot();
    const effectFile = path.join(root, "effects.log");
    const failed = runChild(root, effectFile, { mode: "fail" });
    const restarted = runChild(root, effectFile);

    expect(failed).toMatchObject({ ok: false, message: "simulated uncertain response" });
    expect(restarted).toMatchObject({ ok: false, code: "E_CONFLICT" });
    expect(restarted.message).toContain("远端结果未知");
    expect(restarted.pid).not.toBe(failed.pid);
    expect(operationCount(effectFile)).toBe(1);
  });

  it("rejects a corrupt persistent receipt without invoking the operation", () => {
    const root = tempRoot();
    const effectFile = path.join(root, "effects.log");
    const completed = runChild(root, effectFile);
    const receipts = fs.readdirSync(root).filter((name) => name.endsWith(".json"));
    expect(receipts).toHaveLength(1);
    fs.writeFileSync(path.join(root, receipts[0] as string), "{not-json", "utf8");

    const restarted = runChild(root, effectFile);

    expect(completed.ok).toBe(true);
    expect(restarted).toMatchObject({ ok: false, code: "E_CONFLICT" });
    expect(restarted.message).toContain("回执损坏");
    expect(restarted.pid).not.toBe(completed.pid);
    expect(operationCount(effectFile)).toBe(1);
  });
});
