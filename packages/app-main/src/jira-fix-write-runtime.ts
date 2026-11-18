// Only constructed by the single application owner. The transport exposes no filesystem, argv,
// arbitrary Jira mutation or delivery-evidence parameters.
import * as fs from "node:fs";
import * as path from "node:path";
import type { JiraRestClient } from "@jira/jira-client";
import type { FixSnapshot } from "@jira/shared-ipc";
import {
  createJiraFixGit,
  FixGitVerificationError,
  type FixGitVerified,
} from "./jira-fix-write-git";
import type {
  FixWriteContext,
  FixStepIntent,
  FixWritePrepared,
  FixWriteSend,
  FixWriteProbe,
  JiraFixWritePort,
} from "./jira-fix-write-port";
import {
  hashText,
  refuse,
  FixPolicyDenial,
  loadWritePolicy,
  fixProposal,
  deliveryFact,
  type BoundPolicy,
} from "./jira-fix-write-policy";
import { RepositoryWriteLocks } from "./repository-write-lock";

type JiraWriteClient = Pick<
  JiraRestClient,
  | "getIssue"
  | "getTransitions"
  | "transition"
  | "issueWritePermission"
  | "addComment"
  | "confirmPostedComment"
  | "hasConfirmedTransition"
  | "currentAccountId"
>;
export interface WriteRuntimeOptions {
  home: string;
  policy?: () => BoundPolicy;
  // Must enforce the configured, pinned Jira origin; never resolve the MCP/default provider silently.
  jira: (policy: BoundPolicy) => JiraWriteClient;
  checkSite: (policy: BoundPolicy) => void;
}
const digest = (...parts: unknown[]) => hashText(JSON.stringify(parts));
const prior = (ctx: FixWriteContext, effect: FixStepIntent["effect"]) =>
  ctx.previous.find((x) => x.effect === effect);
function textProof(v: unknown, re: RegExp): string {
  if (typeof v !== "string" || !re.test(v)) refuse("前置写回执无效");
  return v;
}
const sha = /^[a-f0-9]{40}$/;
function recordText(
  s: FixSnapshot,
  cause: string,
  tree: string,
  commit: string,
  operation: string,
) {
  return `# ${s.ticketKey} 本地修复记录\n\n任务：${s.taskId}\n确认原因：${cause}\n已验证的 Git tree：${tree}\n本地提交：${commit}\n记录回执：${operation}\n不代表已推送、发布或走单。\n`;
}
function commentText(s: FixSnapshot, commit: string, operation: string) {
  return `本地修复已验证并记录；未声明已发布。工单 ${s.ticketKey}，本地提交 ${commit}；任务 ${s.taskId}；回执 ${operation}。`;
}
function requirePublicReview(text: string) {
  if (
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text) || // eslint-disable-line no-control-regex
    /-----BEGIN [^\n]*PRIVATE KEY-----|(?:password|passwd|api[-_]?key|access[-_]?token|authorization|secret)\s*[:=]\s*["']?\S/i.test(
      text,
    )
  )
    refuse("审阅内容含凭证样式或控制字符；未向客户端公开");
}
export function createJiraFixWriteRuntime(options: WriteRuntimeOptions): JiraFixWritePort {
  const locks = new RepositoryWriteLocks(path.join(options.home, "repository-locks"));
  const records = path.join(options.home, "jira-fix-records");
  function policy(s: FixSnapshot) {
    if (!s.writePolicyHash) refuse("此任务创建时未启用受控写；不能升级旧分析");
    const b = (options.policy ?? loadWritePolicy)();
    if (b.binding !== s.writePolicyHash || b.p.ticketKey !== s.ticketKey)
      refuse("创建时绑定的工单写策略已变化或撤销");
    options.checkSite(b);
    return b;
  }
  async function material(ctx: FixWriteContext) {
    const b = policy(ctx.snapshot),
      p = b.p;
    if (!p.stages.includes(ctx.stage)) refuse("当前阶段未获得宿主策略授权");
    const proposal = fixProposal(b, ctx.snapshot);
    const proposalDigest = digest(proposal);
    const git = createJiraFixGit({
      repository: p.repository,
      workRoot: path.join(options.home, "jira-fix-workspaces"),
      allowedFiles: p.allowedFiles,
      verification: p.verification,
      author: p.author,
    });
    const review = await git.review({
      taskId: ctx.snapshot.taskId,
      ticketKey: p.ticketKey,
      rootCause: proposal.rootCause,
      expectedBase: proposal.baseHead,
      patch: proposal.patch,
      replacements: proposal.replacements,
    });
    requirePublicReview(review.rootCause + "\n" + review.patch);
    function guard() {
      const current = policy(ctx.snapshot);
      if (
        !current.p.stages.includes(ctx.stage) ||
        digest(fixProposal(current, ctx.snapshot)) !== proposalDigest
      )
        refuse("修复输入或写授权已变化");
    }
    return { b, git, review, guard, jira: undefined as JiraWriteClient | undefined };
  }
  function recordPath(taskId: string, create: boolean) {
    if (!/^fix-[a-f0-9]{64}$/.test(taskId)) refuse("记录标识无效");
    if (create) fs.mkdirSync(records, { mode: 0o700, recursive: true });
    const d = fs.lstatSync(records);
    if (
      !d.isDirectory() ||
      fs.realpathSync.native(records) !== records ||
      d.uid !== process.getuid?.() ||
      d.mode & 0o077
    )
      refuse("修复记录目录不安全");
    return path.join(records, taskId + ".md");
  }
  function recordMatches(taskId: string, content: string) {
    try {
      const fd = fs.openSync(
        recordPath(taskId, false),
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      try {
        const st = fs.fstatSync(fd);
        if (
          !st.isFile() ||
          st.nlink !== 1 ||
          st.size !== Buffer.byteLength(content) ||
          st.uid !== process.getuid?.() ||
          st.mode & 0o077
        )
          return false;
        const buf = Buffer.alloc(st.size + 1);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, n).equals(Buffer.from(content));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }
  }
  async function localCommit(
    ctx: FixWriteContext,
    m: Awaited<ReturnType<typeof material>>,
    verified: FixGitVerified,
  ) {
    const c = prior(ctx, "commit");
    if (!c) refuse("缺少本任务本地提交回执");
    const actual = await m.git.reconcileCommit(m.review, verified, c.operationId);
    if (!actual || actual.commitSha !== c.proof.commitSha || actual.tree !== verified.tree)
      refuse("本地提交、父提交或已验证 tree 已变化");
    return textProof(actual.commitSha, sha);
  }
  function recordProof(taskId: string, content: string, commitSha: string) {
    return { recordId: taskId, sha256: hashText(content), commitSha };
  }
  async function plan(ctx: FixWriteContext, checkingProbe = false): Promise<FixWritePrepared> {
    const m = await material(ctx);
    const { b, review } = m,
      { snapshot: s } = ctx;
    const patch = { sha256: review.patchSha256, files: review.files, diff: review.patch };
    const scope = [
      b.p.site,
      s.ticketKey,
      "repository:" + review.repositoryId,
      "base:" + review.baseHead,
      "确认原因：" + review.rootCause,
    ];
    const prep: FixWritePrepared = {
      repoKey: review.repositoryId,
      siteKey: b.p.site,
      scope,
      patch,
      steps: [],
      material: m,
    };
    const add = (effect: FixStepIntent["effect"], display: string, ...binding: unknown[]) =>
      prep.steps.push({
        effect,
        display,
        digest: digest(
          "managed-write.v1",
          b.binding,
          s.taskId,
          s.agentRunId,
          s.revision,
          review.binding,
          effect,
          display,
          ...binding,
        ),
      });
    if (ctx.stage === "repair") {
      const checks = b.p.verification
        .map((v) => [path.basename(v.command), ...v.args].join(" "))
        .join("; ");
      add(
        "repair",
        `G1 仅在任务隔离副本应用所示 diff，并运行受限验证：${checks}；不提交、不访问 Jira 写接口。`,
        b.p.verification,
      );
      return prep;
    }
    const r = prior(ctx, "repair");
    const verified = r?.proof.verified as FixGitVerified | undefined;
    if (
      !verified ||
      verified.binding !== review.binding ||
      verified.patchSha256 !== review.patchSha256
    )
      refuse("修复提案与已验证回执不一致");
    if (prior(ctx, "commit")) await localCommit(ctx, m, verified);
    else if (!checkingProbe) {
      const actual = await m.git.reconcileRepair(review, r!.operationId);
      if (!actual || actual.tree !== verified.tree || actual.binding !== verified.binding)
        refuse("隔离副本不再匹配验证回执");
    }
    const jira = (m.jira = options.jira(b)),
      account = b.p.writeAccountId;
    if (!account || (await jira.currentAccountId()) !== account) refuse("Jira 写身份与策略不匹配");
    const issue = await jira.getIssue(s.ticketKey);
    if (issue.key !== s.ticketKey) refuse("工单身份不匹配");
    if (ctx.stage === "deliver") {
      if (!(await jira.issueWritePermission(s.ticketKey, "ADD_COMMENTS")))
        refuse("当前 Jira 写账号不能评论此工单");
      // Do not knowingly admit a local commit whose required record cannot be created.
      // After a crash a recorded/unknown write is checked by exact bytes below, never overwritten.
      if (!checkingProbe && fs.lstatSync(records, { throwIfNoEntry: false })) {
        const file = recordPath(s.taskId, false);
        if (!prior(ctx, "record") && fs.lstatSync(file, { throwIfNoEntry: false }))
          refuse("修复记录位置已被占用；组合交付未放行");
        if (!prior(ctx, "record")) fs.accessSync(records, fs.constants.W_OK);
      }
      // The concrete SHA is produced only by the preceding approved commit. The templates and
      // substitution rules, verification tree, identity and site are immutable across all three sends.
      scope.push("verified tree:" + verified.tree, "Jira account:" + account);
      add(
        "commit",
        `G2 在本任务隔离副本提交已验证 tree ${verified.tree}，父提交 ${review.baseHead}；不 push。`,
        verified,
      );
      add(
        "record",
        `写入 owner 记录 ${s.taskId}.md（仅新建）：\n${recordText(s, review.rootCause, verified.tree, "<本次提交 SHA>", "<本次记录操作 ID>")}`,
        verified.tree,
      );
      add(
        "comment",
        `在 ${b.p.site}/browse/${s.ticketKey} 添加且读回一条评论：\n${commentText(s, "<本次提交 SHA>", "<本次发送 ID>")}\n不推送、不走单。`,
        verified.tree,
        account,
      );
    } else {
      const commit = await localCommit(ctx, m, verified),
        t = b.p.transition!;
      const record = recordText(
        s,
        review.rootCause,
        verified.tree,
        commit,
        prior(ctx, "record")!.operationId,
      );
      if (
        !recordMatches(s.taskId, record) ||
        prior(ctx, "record")?.proof.sha256 !== hashText(record)
      )
        refuse("修复记录不匹配");
      const c = prior(ctx, "comment");
      if (!c) refuse("缺少评论回执");
      const body = commentText(s, commit, c.operationId);
      const id = textProof(c.proof.commentId, /^\d{1,64}$/);
      if (hashText(body) !== c.proof.bodySha256 ||
          (await jira.confirmPostedComment(s.ticketKey, body, account, id)) !== id)
        refuse("提交评论读回不匹配");
      const f = deliveryFact(b, s, review.repositoryId, commit);
      if (t.testIssue) {
        const test = await jira.getIssue(t.testIssue);
        if (test.key !== t.testIssue || test.statusId !== t.testStatusId)
          refuse("提测单未达到策略指定状态");
      }
      if (!checkingProbe) {
        const transitions = await jira.getTransitions(s.ticketKey, { requireFieldsMetadata: true });
        if (
          issue.statusId !== t.fromStatusId ||
          !transitions.some(
            (x) => x.id === t.id && x.to?.id === t.toStatusId && !x.requiredFields.length,
          ) ||
          !(await jira.issueWritePermission(s.ticketKey, "TRANSITION_ISSUES"))
        )
          refuse("当前账号或工作流不支持已批准的单步无附加字段走单");
      }
      prep.transitionId = t.id;
      add(
        "transition",
        `G4 仅在 ${b.p.site}/browse/${s.ticketKey} 运行 transition ${t.id}：${t.fromStatusId} → ${t.toStatusId}，并读回；发布凭证 ${f.releaseId}，提交 ${commit}，提测单 ${f.testIssue || "不要求"}。`,
        f,
        account,
      );
    }
    return prep;
  }
  function publicBlock(e: unknown): string {
    if (e instanceof FixPolicyDenial) return e.message;
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT")
      return "缺少本任务的私有修复提案、受限验证器或已签名发布回执";
    return "无法核验策略、提案、Git 验证或 Jira 前置条件；未发送写入";
  }
  async function send(req: FixWriteSend | FixWriteProbe, probe: boolean) {
    // Rebuild every destination from owner material, not from a client preview or a stored path.
    const prep = await plan(req, probe);
    const step = "prepared" in req ? req.step.effect : req.step;
    const expected = "prepared" in req ? req.step.digest : req.digest;
    if (
      prep.steps.find((x) => x.effect === step)?.digest !== expected ||
      ("repoKey" in req && (prep.repoKey !== req.repoKey || prep.siteKey !== req.siteKey))
    )
      refuse("精确发送意图已变化");
    const m = prep.material as Awaited<ReturnType<typeof material>>,
      { snapshot: s, operationId } = req;
    m.guard();
    if (step === "repair") {
      const verified = probe
        ? await m.git.reconcileRepair(m.review, operationId)
        : await m.git.applyAndVerify(m.review, m.guard, operationId);
      return verified ? { binding: m.review.binding, verified } : undefined;
    }
    const v = prior(req, "repair")!.proof.verified as FixGitVerified;
    if (step === "commit") {
      const result = probe
        ? await m.git.reconcileCommit(m.review, v, operationId)
        : await m.git.commit(m.review, v, operationId, m.guard);
      return result ? { ...result } : undefined;
    }
    const commitSha = await localCommit(req, m, v);
    const record = recordText(
        s,
        m.review.rootCause,
        v.tree,
        commitSha,
        step === "record" ? operationId : prior(req, "record")!.operationId,
      ),
      proof = recordProof(s.taskId, record, commitSha);
    if (step === "record") {
      if ("bindPayload" in req) req.bindPayload(proof.sha256);
      else if (req.boundPayloadSha256 !== proof.sha256) return;
      if (!probe) {
        m.guard();
        const file = recordPath(s.taskId, true);
        const fd = fs.openSync(file, "wx", 0o600);
        try {
          fs.writeFileSync(fd, record);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        const dir = fs.openSync(records, "r");
        try {
          fs.fsyncSync(dir);
        } finally {
          fs.closeSync(dir);
        }
      }
      return recordMatches(s.taskId, record) ? proof : undefined;
    }
    if (!recordMatches(s.taskId, record) || prior(req, "record")?.proof.sha256 !== proof.sha256)
      refuse("实际修复记录已变化");
    const jira = m.jira!;
    if (step === "comment") {
      const body = commentText(s, commitSha, operationId),
        acct = m.b.p.writeAccountId!;
      if ("bindPayload" in req) req.bindPayload(hashText(body));
      else if (req.boundPayloadSha256 !== hashText(body)) return;
      let id: string | undefined;
      if (!probe)
        id = textProof(
          (
            await jira.addComment(s.ticketKey, body, {
              idempotencyKey: operationId,
              beforeWrite: m.guard,
            })
          ).commentId,
          /^\d+$/,
        );
      const confirmed = await jira.confirmPostedComment(s.ticketKey, body, acct, id);
      return confirmed ? { commentId: confirmed, commitSha, bodySha256: hashText(body) } : undefined;
    }
    const t = m.b.p.transition!,
      f = deliveryFact(m.b, s, m.review.repositoryId, commitSha);
    if (probe) {
      // Status alone cannot prove this task caused the change.
      if (!jira.hasConfirmedTransition(operationId, s.ticketKey, t.id, {
        fromStatusId: t.fromStatusId, toStatusId: t.toStatusId,
      })) return;
      const now = await jira.getIssue(s.ticketKey);
      if (now.key !== s.ticketKey || now.statusId !== t.toStatusId) return;
    } else {
      const out = await jira.transition(
        s.ticketKey,
        t.id,
        {},
        {
          idempotencyKey: operationId,
          expected: { fromStatusId: t.fromStatusId, toStatusId: t.toStatusId },
          beforeWrite: () => {
            m.guard();
            if (digest(deliveryFact(m.b, s, m.review.repositoryId, commitSha)) !== digest(f))
              refuse("交付凭证已变化");
          },
        },
      );
      if (
        !out.confirmed ||
        out.previousStatusId !== t.fromStatusId ||
        out.statusId !== t.toStatusId
      )
        return;
    }
    return {
      previousStatusId: t.fromStatusId,
      statusId: t.toStatusId,
      commitSha,
      releaseId: f.releaseId,
    };
  }
  return {
    async prepare(ctx) {
      try {
        return await plan(ctx);
      } catch (e) {
        return { repoKey: "", siteKey: "", steps: [], blockers: [publicBlock(e)] };
      }
    },
    async send(req) {
      const lock = locks.tryAcquire(policy(req.snapshot).p.repository, req.snapshot.taskId);
      if (!lock) return { status: "failed", reason: "仓库繁忙，本步未发送" };
      try {
        const proof = await send(req, false);
        return proof ? { status: "completed", proof } : { status: "outcome_unknown" };
      } catch (e) {
        if (req.step.effect === "repair" && e instanceof FixGitVerificationError)
          return { status: "failed", reason: "隔离副本未通过验证，不能提交" };
        throw e;
      } finally {
        lock.release();
      }
    },
    async probe(req) {
      try {
        const proof = await send(req, true);
        return proof ? { proof } : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
