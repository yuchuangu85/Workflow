import * as fs from "node:fs";
import * as path from "node:path";
import type { TaskDao, TaskEffectRow } from "@jira/core-storage";
import { TypedError } from "@jira/shared-ipc";
import type { JiraRestClient } from "@jira/jira-client";
import type { JiraWorkflowService } from "@jira/task-core";
import type { JiraTicketSource } from "./jira-mcp-source";
import type { PreparedRepairWorkspace, RepairCommit, RepairPush, RepairWorkspace } from "./repair-runtime";

export interface RecoveryCheckpoint {
  taskId: string;
  ticketKey: string;
  phase: string;
  nodeIndex: number;
  output: Record<string, unknown>;
}

export interface TaskRecoveryValidator {
  verify(checkpoint: RecoveryCheckpoint): Promise<void>;
}

interface RecoveryDeps {
  tasks: TaskDao;
  ticketSource?: Pick<JiraRestClient, "getIssue"> | Pick<JiraTicketSource, "getIssue">;
  repairWorkspace?: RepairWorkspace;
  workflow?: JiraWorkflowService;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function workspaceOf(output: Record<string, unknown>): PreparedRepairWorkspace | null {
  const value = object(output.repairWorkspace);
  const repositoryId = value && text(value.repositoryId);
  const sourcePath = value && text(value.sourcePath);
  const workspace = value && text(value.workspace);
  const branch = value && text(value.branch);
  const baseHead = value && text(value.baseHead);
  const remote = value && text(value.remote);
  const remoteUrl = value && text(value.remoteUrl);
  return repositoryId && sourcePath && workspace && branch && baseHead && remote
    ? { repositoryId, sourcePath, workspace, branch, baseHead, remote, ...(remoteUrl ? { remoteUrl } : {}) }
    : null;
}

function commitOf(output: Record<string, unknown>): RepairCommit | null {
  const value = object(output.commit);
  const hash = value && text(value.hash);
  const shortHash = value && text(value.shortHash);
  const subject = value && text(value.subject);
  const message = value && text(value.message);
  const branch = value && text(value.branch);
  return hash && shortHash && subject && message && branch ? { hash, shortHash, subject, message, branch } : null;
}

function pushOf(output: Record<string, unknown>): RepairPush | null {
  const value = object(output.push);
  const remote = value && text(value.remote);
  const branch = value && text(value.branch);
  const commitHash = value && text(value.commitHash);
  const pushedAt = value && text(value.pushedAt);
  return remote && branch && commitHash && pushedAt ? { remote, branch, commitHash, pushedAt } : null;
}

function patchShaOf(output: Record<string, unknown>): string | undefined {
  const patch = object(output.patch);
  return patch ? text(patch.sha256) ?? undefined : undefined;
}

function validateSourceRepository(output: Record<string, unknown>, nodeIndex: number): void {
  if (nodeIndex < 5) return;
  const repository = object(output.sourceRepository);
  if (!repository) return;
  const repositoryPath = text(repository.path);
  if (!repositoryPath) throw new TypedError("E_TASK_STATE", "恢复检查点的源码仓库路径无效，需人工处理");
  let canonical: string;
  try {
    canonical = fs.realpathSync.native(repositoryPath);
  } catch {
    throw new TypedError("E_TASK_STATE", "恢复检查点的源码仓库已不存在，需人工处理");
  }
  if (!fs.statSync(canonical).isDirectory() || !fs.existsSync(path.join(canonical, ".git"))) {
    throw new TypedError("E_TASK_STATE", "恢复检查点的源码路径不再是 Git 仓库，需人工处理");
  }
  repository.path = canonical;
}

function effectByKind(effects: readonly TaskEffectRow[], kind: string): TaskEffectRow | undefined {
  return effects.find((effect) => effect.kind === kind);
}

function requireEffectRequest(effect: TaskEffectRow): Record<string, unknown> {
  try {
    const parsed = object(JSON.parse(effect.request_json));
    if (!parsed) throw new Error("not object");
    return parsed;
  } catch {
    throw new TypedError("E_TASK_STATE", `恢复许可 ${effect.kind} 的请求记录损坏，需人工处理`);
  }
}

function uncertain(kind: string): never {
  throw new TypedError("E_TASK_STATE", `${kind} 的远端结果无法在恢复前确认，已转人工处理以禁止重发`);
}

/**
 * Read-only preflight for durable checkpoint recovery. It never invokes an external write.
 * TaskEffects remains the sole sender and provides the write-before-call permit.
 */
export class RuntimeTaskRecoveryValidator implements TaskRecoveryValidator {
  constructor(private readonly deps: RecoveryDeps) {}

  async verify(checkpoint: RecoveryCheckpoint): Promise<void> {
    validateSourceRepository(checkpoint.output, checkpoint.nodeIndex);
    const effects = this.deps.tasks.effects(checkpoint.taskId, this.effectAttempt(checkpoint.output));
    const pending = effects.find((effect) => effect.status === "pending");
    if (pending?.kind === "repair-patch") {
      // Applying a patch has no trustworthy server-side receipt; never infer success from a worktree.
      uncertain("补丁应用");
    }

    // N8 starts at index 7. Validate the worktree even when a crash occurs before its effect permit is claimed.
    const inRepairInterval = checkpoint.nodeIndex >= 7 && checkpoint.nodeIndex <= 14;
    const workspace = workspaceOf(checkpoint.output);
    const outputCommit = commitOf(checkpoint.output);
    const outputPush = pushOf(checkpoint.output);
    const commitEffect = effectByKind(effects, "commit");
    const pushEffect = effectByKind(effects, "push");
    const requiresWorkspace = inRepairInterval || outputCommit !== null || outputPush !== null || commitEffect !== undefined || pushEffect !== undefined;
    const repair = this.deps.repairWorkspace;
    if (requiresWorkspace) {
      if (!workspace || !repair?.validateRecovery) {
        throw new TypedError("E_TASK_STATE", "恢复检查点缺少可验证的隔离工作区，需人工处理");
      }
      // Establish the persisted workspace identity before trusting any mutable HEAD/diff state.
      await repair.validateRecovery({ workspace });
    }

    let expectedCommitHash = outputCommit?.hash;
    if (commitEffect) {
      if (!workspace || !repair?.reconcileCommit) {
        throw new TypedError("E_TASK_STATE", "无法回查恢复中的 commit，需人工处理");
      }
      const reconciled = await repair.reconcileCommit({
        workspace,
        operationKey: commitEffect.operation_key,
      });
      if (!reconciled || (outputCommit && reconciled.hash !== outputCommit.hash)) uncertain("Git commit");
      expectedCommitHash = reconciled.hash;
    }

    let pushRequest: { remote: string; branch: string; commitHash: string } | null = null;
    if (pushEffect) {
      const request = requireEffectRequest(pushEffect);
      const remote = text(request.remote);
      const branch = text(request.branch);
      const commitHash = text(request.commitHash);
      if (!remote || !branch || !commitHash) uncertain("Git push");
      pushRequest = { remote, branch, commitHash };
      if (expectedCommitHash && expectedCommitHash !== commitHash) uncertain("Git push");
      if (outputPush && (
        outputPush.remote !== remote
        || outputPush.branch !== branch
        || outputPush.commitHash !== commitHash
      )) uncertain("Git push");
      if (!expectedCommitHash) expectedCommitHash = commitHash;
    }

    if (requiresWorkspace) {
      const requiresRemoteIdentity = checkpoint.nodeIndex >= 11 || outputPush !== null || pushEffect !== undefined;
      if (requiresRemoteIdentity && !workspace!.remoteUrl) {
        throw new TypedError("E_TASK_STATE", "恢复检查点缺少持久化 remote URL，需人工处理");
      }
      const expectedPatchSha256 = expectedCommitHash ? undefined : patchShaOf(checkpoint.output);
      if (expectedCommitHash || expectedPatchSha256 || requiresRemoteIdentity) {
        await repair!.validateRecovery!({
          workspace: workspace!,
          ...(expectedCommitHash ? { expectedCommitHash } : { expectedPatchSha256 }),
          ...(requiresRemoteIdentity ? { expectedRemoteUrl: workspace!.remoteUrl! } : {}),
        });
      }
    }

    if (pushEffect) {
      if (!workspace || !repair?.reconcilePush || !pushRequest) {
        throw new TypedError("E_TASK_STATE", "无法回查恢复中的 push，需人工处理");
      }
      const reconciled = await repair.reconcilePush({ workspace, ...pushRequest });
      if (!reconciled || (
        reconciled.remote !== pushRequest.remote
        || reconciled.branch !== pushRequest.branch
        || reconciled.commitHash !== pushRequest.commitHash
      )) uncertain("Git push");
    }

    const jiraEffect = effectByKind(effects, "jira-transition");
    if (checkpoint.nodeIndex >= 14 || jiraEffect) {
      if (!this.deps.ticketSource) {
        throw new TypedError("E_TASK_STATE", "无法读取 Jira 当前状态，需人工处理");
      }
      await this.deps.ticketSource.getIssue(checkpoint.ticketKey);
    }
    if (jiraEffect?.status === "pending") {
      const request = requireEffectRequest(jiraEffect);
      const key = text(request.key);
      const transitionId = text(request.transitionId);
      if (!key || !transitionId || !this.deps.workflow) uncertain("Jira 流转");
      const reconciled = await this.deps.workflow.reconcileTransition({
        taskId: checkpoint.taskId,
        key,
        transitionId,
        ...(text(request.resolution) ? { resolution: text(request.resolution)! } : {}),
        ...(text(request.comment) ? { comment: text(request.comment)! } : {}),
        ...(Array.isArray(request.fixVersions) ? { fixVersions: request.fixVersions.filter((v): v is string => typeof v === "string") } : {}),
      });
      if (!reconciled) uncertain("Jira 流转");
    }
  }

  private effectAttempt(output: Record<string, unknown>): number {
    return Number.isInteger(output.effectAttempt) && (output.effectAttempt as number) >= 0
      ? output.effectAttempt as number
      : 0;
  }
}
