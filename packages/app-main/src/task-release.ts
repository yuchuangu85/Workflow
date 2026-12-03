import { createPublicKey, verify } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { JiraRestClient, ManagedReleaseIssue } from "@jira/jira-client";
import type { TaskDeliveryReceipt, TaskReleaseObservation } from "@jira/shared-ipc";
import {
  hashText,
  readTaskDeliveryPrivateFile,
  refuse,
  taskDeliveryPrivateDirectory,
  type BoundPolicy,
} from "./jira-fix-write-policy";

export interface TaskReleasePolicy {
  version: 1;
  exclusiveOwner: true;
  ticketKey: string;
  site: string;
  writeAccountId: string;
  repository: string;
  releasePublicKey: string;
  issueTypeId: string;
  issueType: string;
  transitionId: string;
  fromStatusId: string;
  toStatusId: string;
  toStatusName: string;
  syncFieldId: string;
  syncYesOptionId: string;
  testIssue?: string;
  testStatusId?: string;
}

export interface TaskReleaseInput {
  phase4Policy: BoundPolicy;
  taskId: string;
  planId: string;
  ticketKey: string;
  repositoryId: string;
  commitSha: string;
  recordId: string;
  recordSha256: string;
  commentId: string;
  bodySha256: string;
  operationId: string;
  verifyComment: () => Promise<boolean>;
}

/** Persisted in the host's send ledger. No credentials or mutable release-file references. */
export interface TaskReleaseContext {
  readonly version: 1;
  readonly inputBinding: string;
  readonly phase4Binding: string;
  readonly policyBinding: string;
  readonly factBinding: string;
  readonly site: string;
  readonly writeAccountId: string;
  readonly releaseId: string;
  readonly issueId: string;
  readonly issueTypeId: string;
  readonly issueType: string;
  readonly transitionId: string;
  readonly fromStatusId: string;
  readonly fromStatusName: string;
  readonly toStatusId: string;
  readonly toStatusName: string;
  readonly assigneeAccountId: string | null;
  readonly labels: readonly string[];
  readonly syncFieldId: string;
  readonly syncYesOptionId: string;
  readonly testIssue?: string;
  readonly testStatusId?: string;
}

type ReleaseJira = Pick<
  JiraRestClient,
  | "getManagedReleaseIssue"
  | "getIssue"
  | "getTransitions"
  | "issueWritePermission"
  | "currentAccountId"
  | "transition"
>;

const ticket = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const jiraId = /^[1-9]\d{0,15}$/;
const account = /^[A-Za-z0-9:_-]{1,128}$/;
const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
function expectedTarget(issueType: string): string | undefined {
  switch (issueType) {
    case "Defect_new":
      return "ready to release";
    case "Defect":
    case "Bug":
      return "verified_sw";
  }
}
const matches = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return refuse("Invalid managed release JSON object");
  return value as Record<string, unknown>;
}

function json(bytes: Buffer): Record<string, unknown> {
  return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

function within(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readPolicy(input: TaskReleaseInput, injected?: () => TaskReleasePolicy) {
  try {
    const filename = process.env.MX_AGENT_TASK_RELEASE_POLICY;
    if (!filename || !path.isAbsolute(filename)) refuse("Managed task release is not enabled");
    const dir = path.dirname(path.normalize(filename));
    taskDeliveryPrivateDirectory(dir);
    const config = path.join(dir, path.basename(filename));
    if (config !== filename) refuse("Managed release policy path must be canonical");
    const raw = injected
      ? Buffer.from(JSON.stringify(injected()), "utf8")
      : readTaskDeliveryPrivateFile(config, 128 * 1024);
    const policy = json(raw) as unknown as TaskReleasePolicy;
    const phase4 = input.phase4Policy.p;
    const target = expectedTarget(policy.issueType);
    const fields = [
      "version",
      "exclusiveOwner",
      "ticketKey",
      "site",
      "writeAccountId",
      "repository",
      "releasePublicKey",
      "issueTypeId",
      "issueType",
      "transitionId",
      "fromStatusId",
      "toStatusId",
      "toStatusName",
      "syncFieldId",
      "syncYesOptionId",
      "testIssue",
      "testStatusId",
    ];
    if (
      Object.keys(policy).some((name) => !fields.includes(name)) ||
      policy.version !== 1 ||
      policy.exclusiveOwner !== true ||
      phase4.exclusiveOwner !== true ||
      !matches(policy.ticketKey, ticket) ||
      policy.ticketKey !== input.ticketKey ||
      policy.ticketKey !== phase4.ticketKey ||
      policy.site !== phase4.site ||
      !matches(policy.writeAccountId, account) ||
      policy.writeAccountId !== phase4.writeAccountId ||
      typeof policy.repository !== "string" ||
      !path.isAbsolute(policy.repository) ||
      ![
        policy.issueTypeId,
        policy.transitionId,
        policy.fromStatusId,
        policy.toStatusId,
        policy.syncYesOptionId,
      ].every((value) => matches(value, jiraId)) ||
      !target ||
      typeof policy.toStatusName !== "string" ||
      policy.toStatusName.toLowerCase() !== target ||
      policy.fromStatusId === policy.toStatusId ||
      !matches(policy.syncFieldId, /^customfield_[1-9]\d{0,15}$/)
    )
      refuse(
        "Managed release policy must pin the Phase 4 identity and an exact single-step transition",
      );
    const repository = realpathSync.native(policy.repository);
    if (
      repository !== policy.repository ||
      repository !== realpathSync.native(phase4.repository) ||
      within(repository, dir) ||
      within(dir, repository)
    )
      refuse(
        "Managed release control directory must be physically separate from the pinned repository",
      );
    if (
      !policy.ticketKey.startsWith("LAUNCHER-") ||
      policy.testIssue !== undefined ||
      policy.testStatusId !== undefined
    ) {
      if (
        !matches(policy.testIssue, ticket) ||
        policy.testIssue === policy.ticketKey ||
        !matches(policy.testStatusId, jiraId)
      )
        refuse("Managed release requires a distinct test issue and an exact test status");
    }
    if (
      typeof policy.releasePublicKey !== "string" ||
      !policy.releasePublicKey.startsWith("-----BEGIN PUBLIC KEY-----")
    )
      refuse("Managed release requires a pinned Ed25519 public key");
    const key = createPublicKey(policy.releasePublicKey);
    if (key.asymmetricKeyType !== "ed25519")
      refuse("Managed release requires a pinned Ed25519 public key");
    return { policy, key, dir, binding: hashText(JSON.stringify([config, hashText(raw)])) };
  } catch {
    return refuse(
      "Managed task release is disabled or its private policy is not valid for this Phase 4 delivery",
    );
  }
}

function deliveryIdentity(input: TaskReleaseInput) {
  const {
    taskId,
    planId,
    ticketKey,
    repositoryId,
    commitSha,
    recordId,
    recordSha256,
    commentId,
    bodySha256,
  } = input;
  if (
    !matches(taskId, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(taskId) ||
    ![planId, repositoryId, recordId, commentId, input.operationId].every(
      (value) =>
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 256 &&
        ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
    ) ||
    !matches(ticketKey, ticket) ||
    !matches(commitSha, /^[a-f0-9]{40}$/) ||
    ![recordSha256, bodySha256].every((value) => matches(value, /^[a-f0-9]{64}$/))
  )
    refuse("Managed release delivery identity is invalid");
  return {
    taskId,
    planId,
    ticketKey,
    repositoryId,
    commitSha,
    recordId,
    recordSha256,
    commentId,
    bodySha256,
  };
}

function base64(value: unknown): Buffer {
  if (typeof value !== "string" || !value.length) return refuse("Invalid delivery proof encoding");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) return refuse("Invalid delivery proof encoding");
  return bytes;
}

function validExpiry(expiresAt: string, now: () => number): boolean {
  const expires = Date.parse(expiresAt);
  const normalized = expiresAt.includes(".") ? expiresAt : `${expiresAt.slice(0, -1)}.000Z`;
  return expires > now() && new Date(expires).toISOString() === normalized;
}

function readFact(
  input: ReturnType<typeof deliveryIdentity>,
  control: ReturnType<typeof readPolicy>,
  now: () => number,
) {
  try {
    const { policy, key, dir } = control;
    const envelope = json(
      readTaskDeliveryPrivateFile(path.join(dir, `${input.taskId}.task-release.json`), 16 * 1024),
    );
    const bytes = base64(envelope.payload);
    const signature = base64(envelope.signature);
    if (
      Object.keys(envelope).length !== 2 ||
      signature.length !== 64 ||
      !verify(null, bytes, key, signature)
    )
      refuse("Invalid managed delivery signature");
    const fact = json(bytes);
    const expected = {
      version: 1,
      deliveryVerified: true,
      ...input,
      site: policy.site,
      testIssue: policy.testIssue ?? "",
      fromStatusId: policy.fromStatusId,
      toStatusId: policy.toStatusId,
      transitionId: policy.transitionId,
    };
    const expiresAt = fact.expiresAt;
    if (
      Object.keys(fact).length !== Object.keys(expected).length + 2 ||
      Object.entries(expected).some(([name, value]) => fact[name] !== value) ||
      !matches(fact.releaseId, safeId) ||
      !matches(expiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/) ||
      !validExpiry(expiresAt, now)
    )
      return refuse("Managed delivery proof does not match the exact delivery or has expired");
    return { releaseId: fact.releaseId, binding: hashText(bytes) };
  } catch {
    return refuse("Managed delivery proof is missing, invalid, changed, or expired");
  }
}

const labelSet = (labels: readonly string[]) => [...new Set(labels)].sort();
const sameLabels = (labels: readonly string[], before: readonly string[]) =>
  JSON.stringify(labelSet(labels)) === JSON.stringify(before);

async function confirmsTest(jira: ReleaseJira, testIssue?: string, testStatusId?: string) {
  if (!testIssue) return true;
  const issue = await jira.getIssue(testIssue);
  return issue.key === testIssue && issue.statusId === testStatusId;
}

function sameIssue(issue: ManagedReleaseIssue, context: TaskReleaseContext, key: string) {
  return (
    issue.key === key &&
    issue.issueId === context.issueId &&
    issue.issueType === context.issueType &&
    issue.issueTypeId === context.issueTypeId
  );
}

export function createTaskReleaseRuntime(options: {
  policy?: () => TaskReleasePolicy;
  now?: () => number;
  checkSite: (b: BoundPolicy) => void;
  jira: (b: BoundPolicy) => ReleaseJira;
}) {
  const now = options.now ?? Date.now;
  const inputBinding = (input: TaskReleaseInput, identity: ReturnType<typeof deliveryIdentity>) =>
    hashText(JSON.stringify([input.phase4Policy.binding, input.operationId, identity]));

  return {
    async prepare(input: TaskReleaseInput): Promise<{
      context: TaskReleaseContext;
      reviewText: string;
      guard: () => void;
      send: (permit: () => void, onAccepted: () => void) => Promise<void>;
    }> {
      const identity = deliveryIdentity(input);
      const phase4 = input.phase4Policy;
      const binding = inputBinding(input, identity);
      const control = readPolicy(input, options.policy);
      const { policy } = control;
      const fact = readFact(identity, control, now);
      options.checkSite(phase4);
      const jira = options.jira(phase4);
      const guard = () => {
        if (inputBinding(input, deliveryIdentity(input)) !== binding)
          refuse("Managed release delivery identity changed after preparation");
        options.checkSite(phase4);
        const current = readPolicy(input, options.policy);
        if (
          current.binding !== control.binding ||
          readFact(identity, current, now).binding !== fact.binding
        )
          refuse("Managed release policy or signed delivery proof changed after preparation");
      };
      const liveBaseline = async () => {
        if ((await input.verifyComment()) !== true)
          refuse("The exact Phase 4 Jira comment no longer verifies");
        const [accountId, canTransition, testVerified, transitions] = await Promise.all([
          jira.currentAccountId(),
          jira.issueWritePermission(identity.ticketKey, "TRANSITION_ISSUES"),
          confirmsTest(jira, policy.testIssue, policy.testStatusId),
          jira.getTransitions(identity.ticketKey, { requireFieldsMetadata: true }),
        ]);
        const offered = transitions.filter((item) => item.id === policy.transitionId);
        if (
          accountId !== policy.writeAccountId ||
          canTransition !== true ||
          !testVerified ||
          offered.length !== 1 ||
          offered[0].to?.id !== policy.toStatusId ||
          offered[0].to.name !== policy.toStatusName ||
          offered[0].requiredFields.length !== 0
        )
          refuse(
            "Pinned one-step Jira release, write account, permission or test status did not verify",
          );
        const issue = await jira.getManagedReleaseIssue(identity.ticketKey, policy.syncFieldId);
        if (
          issue.key !== identity.ticketKey ||
          !issue.issueId ||
          issue.issueTypeId !== policy.issueTypeId ||
          issue.issueType !== policy.issueType ||
          issue.statusId !== policy.fromStatusId ||
          !issue.labels.includes("Launcher") ||
          issue.syncOptionId !== policy.syncYesOptionId
        )
          refuse(
            "Jira release requires the exact starting issue, Launcher label, and configured Sync to Main=Yes",
          );
        return issue;
      };
      const before = await liveBaseline();
      guard();
      const context: TaskReleaseContext = Object.freeze({
        version: 1,
        inputBinding: binding,
        phase4Binding: phase4.binding,
        policyBinding: control.binding,
        factBinding: fact.binding,
        site: policy.site,
        writeAccountId: policy.writeAccountId,
        releaseId: fact.releaseId,
        issueId: before.issueId,
        issueTypeId: before.issueTypeId,
        issueType: before.issueType,
        transitionId: policy.transitionId,
        fromStatusId: before.statusId,
        fromStatusName: before.statusName,
        toStatusId: policy.toStatusId,
        toStatusName: policy.toStatusName,
        assigneeAccountId: before.assigneeAccountId,
        labels: Object.freeze(labelSet(before.labels)),
        syncFieldId: policy.syncFieldId,
        syncYesOptionId: policy.syncYesOptionId,
        ...(policy.testIssue
          ? { testIssue: policy.testIssue, testStatusId: policy.testStatusId }
          : {}),
      });
      let used = false;
      return {
        context,
        reviewText:
          `\n\nJira 走单 (${context.site}): ${identity.ticketKey} (${context.issueType})\n` +
          `${context.fromStatusName} (${context.fromStatusId}) → ${context.toStatusName} (${context.toStatusId})；transition ${context.transitionId}\n` +
          `写入账号: ${context.writeAccountId}；交付回执: ${context.releaseId}；评论: ${identity.commentId}；提测单: ${context.testIssue ?? "无"}\n` +
          `回读必须保留原标签集合 ${JSON.stringify(context.labels)}、原处理人 ${context.assigneeAccountId === null ? "未分配" : JSON.stringify(context.assigneeAccountId)}，` +
          `并确认 Sync to Main=Yes（${context.syncFieldId} / ${context.syncYesOptionId}）。\n` +
          "仅发送一次空字段流转；不编辑 Jira 字段或本地项目记录。",
        guard,
        async send(permit, onAccepted) {
          if (used) refuse("Managed release send cannot be replayed");
          used = true;
          permit();
          guard();
          let wirePermitUsed = false;
          await jira.transition(
            identity.ticketKey,
            context.transitionId,
            {},
            {
              expected: { fromStatusId: context.fromStatusId, toStatusId: context.toStatusId },
              beforeTransitionPost: async () => {
                const issue = await liveBaseline();
                if (
                  !sameIssue(issue, context, identity.ticketKey) ||
                  issue.statusName !== context.fromStatusName ||
                  !sameLabels(issue.labels, context.labels) ||
                  issue.assigneeAccountId !== context.assigneeAccountId
                )
                  refuse("Jira release baseline changed before POST");
              },
              beforeWrite: () => {
                if (wirePermitUsed) refuse("Managed release wire permit cannot be replayed");
                wirePermitUsed = true;
                permit();
                guard();
              },
              onTransitionAccepted: onAccepted,
            },
          );
        },
      };
    },
    async observe(
      input: TaskReleaseInput,
      savedContext: TaskReleaseContext,
      acknowledged: boolean,
    ): Promise<{
      observation: TaskReleaseObservation;
      receipt?: TaskDeliveryReceipt;
    }> {
      const identity = deliveryIdentity(input);
      const phase4 = input.phase4Policy;
      const context = structuredClone(savedContext);
      if (
        context.version !== 1 ||
        context.inputBinding !== inputBinding(input, identity) ||
        context.phase4Binding !== phase4.binding ||
        context.site !== phase4.p.site ||
        context.writeAccountId !== phase4.p.writeAccountId ||
        identity.ticketKey !== phase4.p.ticketKey
      )
        refuse("Managed release ledger context does not match the original Phase 4 delivery");
      options.checkSite(phase4);
      const jira = options.jira(phase4);
      const [issueRead, commentRead, testRead, accountRead] = await Promise.allSettled([
        jira.getManagedReleaseIssue(identity.ticketKey, context.syncFieldId),
        input.verifyComment(),
        confirmsTest(jira, context.testIssue, context.testStatusId),
        jira.currentAccountId(),
      ]);
      const issue = issueRead.status === "fulfilled" ? issueRead.value : undefined;
      const original = issue && sameIssue(issue, context, identity.ticketKey) ? issue : undefined;
      const observation: TaskReleaseObservation = {
        statusId: issue?.statusId ?? "",
        statusName: issue?.statusName ?? "",
        targetReached:
          original?.statusId === context.toStatusId && original.statusName === context.toStatusName,
        jiraAcknowledged: acknowledged === true,
        launcherLabel: original?.labels.includes("Launcher") === true,
        labelsPreserved: !!original && sameLabels(original.labels, context.labels),
        syncToMain: original?.syncOptionId === context.syncYesOptionId,
        assigneePreserved: !!original && original.assigneeAccountId === context.assigneeAccountId,
        commentVerified:
          commentRead.status === "fulfilled" &&
          commentRead.value === true &&
          accountRead.status === "fulfilled" &&
          accountRead.value === context.writeAccountId,
        testIssueVerified: testRead.status === "fulfilled" && testRead.value === true,
      };
      if (
        !observation.jiraAcknowledged ||
        !observation.targetReached ||
        !observation.launcherLabel ||
        !observation.labelsPreserved ||
        !observation.syncToMain ||
        !observation.assigneePreserved ||
        !observation.commentVerified ||
        !observation.testIssueVerified
      )
        return { observation };
      return {
        observation,
        receipt: {
          commitSha: identity.commitSha,
          releaseId: context.releaseId,
          issueId: context.issueId,
          previousStatusId: context.fromStatusId,
          statusId: observation.statusId,
          statusName: observation.statusName,
          ...(context.testIssue ? { testIssue: context.testIssue } : {}),
        },
      };
    },
  };
}
