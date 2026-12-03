import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditWriter, TaskSessionRow } from "@jira/core-storage";
import { TaskJiraRepair, type TaskRepairApproval, type TaskRepairView } from "../src/task-jira-repair";

const roots: string[] = [];
const services: TaskJiraRepair[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8",
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-task-repair-")));
  roots.push(root);
  const repository = path.join(root, "source"), workRoot = path.join(root, "isolated");
  const file = "src/input.mjs";
  fs.mkdirSync(path.join(repository, "src"), { recursive: true });
  fs.writeFileSync(path.join(repository, file), "export const value = 1;\n");
  git(repository, "init", "--quiet", "--template=");
  git(repository, "add", ".");
  git(repository, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const baseHead = git(repository, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repository, file), "// user-owned working-tree changes\n");
  let row: TaskSessionRow = { id: "task-xyz", ticket_key: "TEST-7", phase: "DONE", queue_state: "RUNNING",
    workspace: null, source_repos: "[]", branch: null, pending_json: null, created_at: "2026-11-25", updated_at: "2026-11-25",
    output_json: JSON.stringify({ analysisWorkflow: { version: 1, status: "completed", result: { report: "Crash evidence [log-1:1-3]" } } }) };
  const invoke = vi.fn(async () => ({ summary: "Change only the stale constant",
    replacements: [{ path: file, before: "value = 1", after: "value = 2" }] }));
  const confirm = vi.fn<(approval: TaskRepairApproval) => Promise<boolean>>().mockResolvedValue(true);
  const stages: string[] = [];
  const options = {
    tasks: { get: (id: string) => id === row.id ? structuredClone(row) : null,
      upsert: (value: TaskSessionRow) => {
        row = structuredClone(value);
        const stage = JSON.parse(row.output_json!).repairWorkflow?.progress?.stage;
        if (stage) stages.push(stage);
      } },
    audit: { append: vi.fn<AuditWriter["append"]>() }, workRoot,
    repositories: () => [{ id: "source", path: repository }],
    commands: () => [{ command: process.execPath, args: ["--check", file] }],
    model: () => ({ profile: { id: "test", revision: 1, configHash: "fixed" }, displayLabel: "fixture model", invoke }), confirm,
  };
  const service = new TaskJiraRepair(options);
  services.push(service);
  const view = () => (JSON.parse(row.output_json!).repairWorkflow ?? undefined) as TaskRepairView | undefined;
  const plan = (commandId = "make-1") => service.plan({ taskId: row.id, repositoryId: "source", paths: [file], commandId });
  const apply = (planId: string, commandId = "apply-1") => service.apply({ taskId: row.id, planId, commandId });
  const waitFor = (status: TaskRepairView["status"]) => vi.waitFor(() => {
    expect(view()?.status, view()?.reason ?? "").toBe(status);
  }, { timeout: 18000 });
  return { root, repository, workRoot, file, baseHead, invoke, confirm, service, options, view, stages,
    row: () => row, setRow: (value: TaskSessionRow) => { row = value; }, plan, apply, waitFor };
}

describe("Jira task Phase 3 isolated repair", () => {
  it("loads jira-bugfix for an approved bounded proposal, applies after a second approval, and runs real Node validation without a commit", async () => {
    const f = fixture();
    f.plan();
    f.plan();
    await f.waitFor("planned");
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.invoke).toHaveBeenCalledWith(expect.objectContaining({ instructions: expect.stringContaining("TclLauncher"),
      input: expect.objectContaining({ baseHead: f.baseHead, files: [{ path: f.file, text: "export const value = 1;\n" }] }) }));
    const plan = f.view()!.plan!;
    expect(plan.patch).toContain("+export const value = 2;");
    expect(f.confirm.mock.calls[0]![0]).toMatchObject({ kind: "proposal", baseHead: f.baseHead, paths: [f.file] });
    expect(fs.existsSync(f.workRoot)).toBe(false);
    f.apply(plan.id);
    f.apply(plan.id);
    await f.waitFor("verified");
    const verified = f.view()!.verification!;
    expect(f.stages).toEqual(["captureBase", "awaitSourceApproval", "recheckBase", "generatePatch", "reviewPatch", "awaitApply",
      "reviewPatch", "awaitPatchApproval", "preparePatch", "applyPatch", "validatePatch", "verified"]);
    expect(f.view()?.progress).toEqual({ stage: "verified", previousStage: "validatePatch" });
    expect(verified).toMatchObject({ passed: true, checks: [{ label: expect.stringContaining("--check"), passed: true }] });
    expect(fs.readFileSync(path.join(f.workRoot, verified.workspaceId!, "checkout", f.file), "utf8")).toBe("export const value = 2;\n");
    expect(git(path.join(f.workRoot, verified.workspaceId!, "repo.git"), "rev-parse", "HEAD")).toBe(f.baseHead);
    expect(git(f.repository, "rev-parse", "HEAD")).toBe(f.baseHead);
    expect(fs.readFileSync(path.join(f.repository, f.file), "utf8")).toBe("// user-owned working-tree changes\n");
    expect(f.confirm.mock.calls.map(([value]) => value.kind)).toEqual(["proposal", "apply"]);
    expect(f.confirm.mock.calls[1]![0]).toMatchObject({ patch: plan.patch, digest: plan.patchSha256, paths: plan.paths });
    expect(f.row().phase).toBe("DONE");
  }, 30000);

  it("preserves an unapproved plan, and rejects a stale baseline before native apply confirmation", async () => {
    const f = fixture();
    f.plan();
    await f.waitFor("planned");
    f.confirm.mockImplementation(async v => v.kind !== "apply");
    f.apply(f.view()!.plan!.id);
    await f.waitFor("planned");
    expect(f.view()?.reason).toContain("未批准");
    expect(fs.existsSync(f.workRoot)).toBe(false);
    git(f.repository, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "changed base");
    f.apply(f.view()!.plan!.id, "apply-2");
    await f.waitFor("failed");
    expect(f.view()?.reason).toContain("HEAD changed");
    expect(f.confirm.mock.calls.map(([value]) => value.kind)).toEqual(["proposal", "apply"]);
    expect(fs.existsSync(f.workRoot)).toBe(false);
  }, 30000);

  it("records actual validation failure, then removes the old verification when a new patch is planned", async () => {
    const f = fixture();
    f.invoke.mockResolvedValueOnce({ summary: "Invalid proposed source",
      replacements: [{ path: f.file, before: "value = 1", after: "value = )" }] });
    f.plan();
    await f.waitFor("planned");
    const old = f.view()!.plan!;
    f.apply(old.id);
    await f.waitFor("failed");
    expect(f.view()?.verification).toMatchObject({ passed: false, checks: [{ label: expect.stringContaining("--check"), passed: false }] });
    expect(f.view()?.progress).toEqual({ stage: "failed", previousStage: "validatePatch" });
    f.plan("make-2");
    await f.waitFor("planned");
    expect(f.view()?.verification).toBeUndefined();
    expect(f.view()!.plan!.patchSha256).not.toBe(old.patchSha256);
    expect(() => f.apply(old.id, "apply-older")).toThrow("失效");
    expect(git(f.repository, "rev-parse", "HEAD")).toBe(f.baseHead);
  }, 30000);

  it("does not call the model without approval and never replays unsettled work on a new service", async () => {
    const f = fixture();
    f.confirm.mockResolvedValue(false);
    f.plan();
    await f.waitFor("failed");
    expect(f.invoke).not.toHaveBeenCalled();
    expect(fs.existsSync(f.workRoot)).toBe(false);
    let finish!: (allow: boolean) => void;
    f.confirm.mockImplementation(async approval => new Promise<boolean>(resolve => { finish = resolve; approval.signal.addEventListener("abort", () => resolve(false), { once: true }); }));
    f.plan("make-2");
    await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledTimes(2), { timeout: 8000 });
    const restarted = new TaskJiraRepair(f.options);
    services.push(restarted);
    expect(restarted.view(f.row().id, f.view())?.status).toBe("interrupted");
    expect(f.invoke).not.toHaveBeenCalled();
    finish(false);
    await f.waitFor("failed");
  }, 30000);

  it("rejects an out-of-scope replacement and never opens an apply stage", async () => {
    const f = fixture();
    f.invoke.mockResolvedValueOnce({ summary: "Out of scope", replacements: [{ path: "src/other.mjs", before: "a", after: "b" }] });
    f.plan();
    await f.waitFor("failed");
    expect(f.view()?.plan).toBeUndefined();
    expect(f.confirm.mock.calls[0]![0].kind).toBe("proposal");
    expect(fs.existsSync(f.workRoot)).toBe(false);
  }, 30000);
});
