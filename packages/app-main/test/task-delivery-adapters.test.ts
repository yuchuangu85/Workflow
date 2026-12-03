import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskDeliveryAdapters, loadTaskDeliveryPolicy } from "../src/task-delivery-adapters";
import {
  hashText,
  loadWritePolicy,
  taskDeliveryPrivateDirectory,
  type BoundPolicy,
} from "../src/jira-fix-write-policy";

const input = {
  taskId: "task-1",
  ticketKey: "TEST-1",
  operationId: "operation-1",
  commitSha: "a".repeat(40),
  summary: "修复过滤逻辑 | 保留其他分支",
  tree: "b".repeat(40),
};
let tmp: string;
let repo: string;
let home: string;
let bound: BoundPolicy;

beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "task-delivery-")));
  repo = fs.mkdirSync(path.join(tmp, "repo"), { recursive: true })!;
  home = fs.mkdirSync(path.join(tmp, "home"), { recursive: true })!;
  bound = {
    dir: tmp,
    binding: "policy-binding",
    p: {
      version: 1,
      ticketKey: "TEST-1",
      site: "https://jira.example.test",
      exclusiveOwner: true,
      repository: repo,
      stages: ["deliver"],
      allowedFiles: ["src/file.js"],
      writeAccountId: "comment:owner",
      verification: [{ command: "node", args: ["--check", "src/file.js"] }],
      author: { name: "Owner", email: "owner@example.test" },
    },
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true });
});

function runtime(appHome = home) {
  type Client = ReturnType<Parameters<typeof createTaskDeliveryAdapters>[0]["jira"]>;
  const jira = {
    currentAccountId: vi.fn<Client["currentAccountId"]>().mockResolvedValue("comment:owner"),
    getIssue: vi
      .fn<Client["getIssue"]>()
      .mockResolvedValue({ key: "TEST-1" } as Awaited<ReturnType<Client["getIssue"]>>),
    issueWritePermission: vi.fn<Client["issueWritePermission"]>().mockResolvedValue(true),
    addComment: vi.fn<Client["addComment"]>().mockImplementation(async (_key, _body, opts) => {
      opts?.beforeWrite?.();
      return { commentId: "42" };
    }),
    confirmPostedComment: vi.fn<Client["confirmPostedComment"]>().mockResolvedValue("42"),
  };
  const checkSite = vi.fn();
  const adapters = createTaskDeliveryAdapters({
    home: appHome,
    policy: () => bound,
    jira: () => jira,
    checkSite,
  });
  return { adapters, jira, checkSite };
}

const source = (changes = {}) => ({
  ticketKey: "TEST-1",
  repositoryPath: repo,
  paths: ["src/file.js"],
  ...changes,
});

describe("controlled task delivery policy", () => {
  it("requires the dedicated explicit policy, without changing legacy lookup", () => {
    const dir = path.join(tmp, "policy");
    taskDeliveryPrivateDirectory(dir, true);
    const filename = path.join(dir, "delivery.json");
    fs.writeFileSync(filename, JSON.stringify(bound.p), { mode: 0o600 });
    vi.stubEnv("MX_AGENT_FIX_WRITE_POLICY", filename);
    vi.stubEnv("MX_AGENT_TASK_DELIVERY_POLICY", "");
    expect(() => loadTaskDeliveryPolicy()).toThrow(/任务交付策略/);
    vi.stubEnv("MX_AGENT_TASK_DELIVERY_POLICY", filename);
    expect(loadTaskDeliveryPolicy()).toMatchObject({ p: bound.p, dir });
    if (process.platform === "win32") expect(() => loadWritePolicy()).toThrow(/私有目录/);
    else expect(loadWritePolicy()).toEqual(loadTaskDeliveryPolicy());
    const linked = path.join(dir, "delivery-link.json");
    fs.linkSync(filename, linked);
    expect(() => loadTaskDeliveryPolicy()).toThrow(/普通文件/);
  }, 30_000);

  it("allows only the bound ticket, repository and files; pins Jira only for comment", () => {
    const { adapters, checkSite } = runtime();
    expect(adapters.policy(source(), "commit")).toBe(bound);
    expect(adapters.policy(source(), "record")).toBe(bound);
    expect(checkSite).not.toHaveBeenCalled();
    expect(adapters.policy(source(), "comment")).toBe(bound);
    expect(checkSite).toHaveBeenCalledWith(bound);
    expect(() => adapters.policy(source({ repositoryPath: home }), "commit")).toThrow();
    expect(() => adapters.policy(source({ ticketKey: "TEST-2" }), "commit")).toThrow();
    expect(() =>
      adapters.policy(source({ paths: ["src/file.js", "src/other.js"] }), "commit"),
    ).toThrow();
    expect(() =>
      adapters.policy(source({ paths: ["src/file.js", "src/file.js"] }), "record"),
    ).toThrow();
    expect(() => adapters.policy(source(), "transition" as never)).toThrow();
    expect(() => runtime(repo).adapters.policy(source(), "record")).toThrow(/源码仓库/);
    bound.p.stages = ["repair"];
    expect(() => adapters.policy(source(), "commit")).toThrow();
  });
});

describe("controlled record", () => {
  it("previews without writing, binds the bytes and operation, and never overwrites", () => {
    const { adapters } = runtime();
    adapters.policy(source(), "record");
    const record = adapters.record(input);
    const again = adapters.record(input);
    expect(again).toMatchObject({
      body: record.body,
      recordId: record.recordId,
      hash: record.hash,
    });
    expect(record.body).toContain("| 走单日期 | DefectID | 提测单 | 修复commit |");
    expect(record.body).toContain("\\|");
    expect(record.hash).toEqual(hashText(record.body));
    expect(record.probe()).toBeUndefined();
    expect(() =>
      record.send(() => {
        throw new Error("guard refused");
      }),
    ).toThrow("guard refused");
    expect(fs.readdirSync(home)).toEqual([]);
    const receipt = { recordId: record.recordId, recordSha256: record.hash };
    expect(record.send(() => {})).toEqual(receipt);
    expect(again.probe()).toEqual(receipt);
    expect(again.send(() => {})).toBeUndefined();
    expect(adapters.record({ ...input, operationId: "operation-other" }).probe()).toBeUndefined();
    expect(adapters.record({ ...input, summary: "不同修复" }).probe()).toBeUndefined();
    expect(fs.readdirSync(repo)).toEqual([]);
    const file = path.join(home, "task-delivery-records", record.recordId + ".md");
    fs.writeFileSync(file, "different bytes");
    expect(record.probe()).toBeUndefined();
    expect(record.send(() => {})).toBeUndefined();
    expect(fs.readFileSync(file, "utf8")).toBe("different bytes");
  }, 45_000);

  it("does not follow an alias for the record directory", () => {
    const { adapters } = runtime();
    const record = adapters.record(input);
    const target = path.join(tmp, "target");
    taskDeliveryPrivateDirectory(target, true);
    fs.symlinkSync(
      target,
      path.join(home, "task-delivery-records"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(record.probe()).toBeUndefined();
    expect(() => record.send(() => {})).toThrow();
    expect(fs.readdirSync(target)).toEqual([]);
  });
});

describe("controlled Jira comment", () => {
  it("uses the current-project template and performs no POST or permission check in read-only mode", async () => {
    const { adapters, jira } = runtime();
    const plan = await adapters.comment(input, bound, true);
    expect(plan.body).toMatch(
      /^\[Root Cause\]:[\s\S]+\[Solution\]:[\s\S]+\[Test Suggestion\]:[\s\S]+\[Test Report\]:/,
    );
    expect(plan.body).toContain(input.operationId);
    expect(plan.body).toContain("未声明远端推送、发布、设备验收或 Jira 状态流转");
    expect(plan.hash).toBe(hashText(plan.body));
    expect(await plan.probe()).toEqual({ commentId: "42", bodySha256: plan.hash });
    expect(jira.confirmPostedComment).toHaveBeenCalledWith(
      input.ticketKey,
      plan.body,
      "comment:owner",
      undefined,
    );
    await expect(plan.send(vi.fn())).rejects.toThrow(/只读/);
    expect(jira.addComment).not.toHaveBeenCalled();
    expect(jira.issueWritePermission).not.toHaveBeenCalled();
  });

  it("checks permission and only returns an exact independently read-back ID", async () => {
    const { adapters, jira } = runtime();
    const plan = await adapters.comment(input, bound);
    expect(jira.issueWritePermission).toHaveBeenCalledWith(input.ticketKey, "ADD_COMMENTS");
    expect(jira.addComment).not.toHaveBeenCalled();
    const guard = vi.fn();
    expect(await plan.send(guard)).toEqual({ commentId: "42", bodySha256: plan.hash });
    expect(guard).toHaveBeenCalledOnce();
    expect(jira.addComment).toHaveBeenCalledWith(
      input.ticketKey,
      plan.body,
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    );
    expect(jira.confirmPostedComment).toHaveBeenCalledWith(
      input.ticketKey,
      plan.body,
      "comment:owner",
      "42",
    );
    jira.confirmPostedComment.mockResolvedValue("43");
    const mismatch = await adapters.comment({ ...input, operationId: "another-operation" }, bound);
    expect(await mismatch.send(guard)).toBeUndefined();
    expect(mismatch.hash).not.toEqual(plan.hash);
  });

  it("refuses an unexpected account, denied permission, and credential-like content", async () => {
    const { adapters, jira } = runtime();
    jira.currentAccountId.mockResolvedValueOnce("different:owner");
    await expect(adapters.comment(input, bound)).rejects.toThrow(/评论主体/);
    jira.issueWritePermission.mockResolvedValueOnce(false);
    await expect(adapters.comment(input, bound)).rejects.toThrow(/不能评论/);
    await expect(
      adapters.comment({ ...input, summary: "api_key: suspicious" }, bound),
    ).rejects.toThrow(/公开摘要/);
    expect(jira.addComment).not.toHaveBeenCalled();
  });
});
