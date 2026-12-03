// Owner-side write adapters. The caller owns the approved intent and durable no-retry ledger.
import * as fs from "node:fs";
import * as path from "node:path";
import type { JiraRestClient } from "@jira/jira-client";
import {
  hashText,
  readTaskDeliveryPrivateFile,
  refuse,
  taskDeliveryPrivateDirectory,
  type BoundPolicy,
} from "./jira-fix-write-policy";

export { loadTaskDeliveryPolicy } from "./jira-fix-write-policy";

interface DeliverySource {
  ticketKey: string;
  repositoryPath: string;
  paths: string[];
}
interface DeliveryInput {
  taskId: string;
  ticketKey: string;
  operationId: string;
  commitSha: string;
  summary: string;
  tree: string;
}
type DeliveryEffect = "commit" | "record" | "comment";
type DeliveryJira = Pick<
  JiraRestClient,
  "getIssue" | "issueWritePermission" | "currentAccountId" | "addComment" | "confirmPostedComment"
>;
interface DeliveryOptions {
  home: string;
  policy: () => BoundPolicy;
  jira: (p: BoundPolicy) => DeliveryJira;
  checkSite: (p: BoundPolicy) => void;
}

const ticket = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const identifier = /^[\w.:-]{1,200}$/;
const gitSha = /^[a-f0-9]{40}$/;
const commentId = /^[0-9]{1,64}$/;
const sourcePath = /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/;
const publicControls = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u; // eslint-disable-line no-control-regex
const credentials =
  /-----BEGIN [^\n]*PRIVATE KEY-----|(?:password|passwd|api[-_]?key|access[-_]?token|authorization|secret)\s*[:=]\s*["']?\S/i;
const noRelease = "仅限本地验证；未声明远端推送、发布、设备验收或 Jira 状态流转。";
const testSuggestion = "建议按原缺陷步骤回归并核对受影响场景；此处不声明回归已执行。";
const unknownCause = "交付回执未包含独立根因证据。";

function deliveryText(input: DeliveryInput) {
  const { ticketKey, taskId, operationId, commitSha, tree, summary } = input;
  const line = typeof summary === "string" ? summary.replace(/\r\n?|\n/g, " ").trim() : "";
  if (
    !ticket.test(ticketKey) ||
    !identifier.test(taskId) ||
    !identifier.test(operationId) ||
    !gitSha.test(commitSha) ||
    !gitSha.test(tree) ||
    typeof summary !== "string" ||
    !line ||
    Buffer.byteLength(summary) > 4096 ||
    publicControls.test(summary.replace(/\r|\n/g, "")) ||
    Buffer.from(summary).toString("utf8") !== summary ||
    credentials.test(line)
  )
    refuse("任务交付回执身份或公开摘要无效");
  return {
    summary: line,
    proof: `工单 ${ticketKey}；任务 ${taskId}；交付操作 ${operationId}。`,
    report: `受控修复配置的本地验证通过，验证范围为 Git tree ${tree}。${noRelease}`,
  };
}

function within(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function createTaskDeliveryAdapters(options: DeliveryOptions) {
  const records = () => {
    if (!path.isAbsolute(options.home)) refuse("修复记录需要绝对的宿主目录");
    return path.join(fs.realpathSync.native(options.home), "task-delivery-records");
  };

  function policy(source: DeliverySource, effect: DeliveryEffect): BoundPolicy {
    const b = options.policy();
    if (effect !== "commit" && effect !== "record" && effect !== "comment")
      refuse("任务交付仅支持本地提交、记录和评论");
    if (
      b.p.exclusiveOwner !== true ||
      !b.p.stages.includes("deliver") ||
      !ticket.test(source.ticketKey) ||
      source.ticketKey !== b.p.ticketKey ||
      !path.isAbsolute(source.repositoryPath) ||
      !path.isAbsolute(b.p.repository)
    )
      refuse("工单或仓库未获得显式任务交付授权");
    const repository = fs.realpathSync.native(b.p.repository);
    if (
      repository !== fs.realpathSync.native(source.repositoryPath) ||
      !fs.statSync(repository).isDirectory()
    )
      refuse("实际仓库与任务交付策略不匹配");
    const paths = new Set(source.paths);
    if (
      !paths.size ||
      paths.size !== source.paths.length ||
      [...paths].some(
        (file) =>
          typeof file !== "string" || !sourcePath.test(file) || !b.p.allowedFiles.includes(file),
      )
    )
      refuse("任务交付文件超出明确允许的范围");
    if (effect === "record" && within(repository, records())) refuse("修复记录不能写入源码仓库");
    if (effect === "comment") options.checkSite(b);
    return b;
  }

  function record(input: DeliveryInput) {
    const { summary, proof, report } = deliveryText(input);
    const { taskId, ticketKey, operationId, commitSha } = input;
    // One explicit record per operation, never the target project's shared bugfix.md.
    const recordId = `record-${hashText(JSON.stringify([taskId, ticketKey, operationId]))}`;
    // Keep the bugfix-record columns. Date and test-issue are not asserted by this receipt.
    const cell = (text: string) => text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
    const row = ["", ticketKey, "", commitSha, summary, "", `本地修复：${summary}`, testSuggestion]
      .map(cell)
      .join(" | ");
    const body = [
      "# Bug Fix 问题记录单",
      "",
      proof,
      report,
      "",
      "| 走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion |",
      "|----------|----------|--------|------------|----------|------------|----------|-----------------|",
      `| ${row} |`,
      "",
    ].join("\n");
    const bytes = Buffer.from(body, "utf8");
    const hash = hashText(bytes);
    const location = records();
    const filename = path.join(location, recordId + ".md");
    function probe() {
      try {
        taskDeliveryPrivateDirectory(location);
        if (readTaskDeliveryPrivateFile(filename, bytes.length).equals(bytes))
          return { recordId, recordSha256: hash };
      } catch {
        // Missing, inaccessible or non-exact bytes prove nothing. Never repair them here.
      }
    }
    return {
      body,
      recordId,
      hash,
      probe,
      send(guard: () => void) {
        guard();
        taskDeliveryPrivateDirectory(location, true);
        let fd: number;
        try {
          fd = fs.openSync(filename, "wx", 0o600);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
          throw error;
        }
        try {
          fs.writeFileSync(fd, bytes);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        // Windows cannot fsync a directory through Node; the file itself was flushed above.
        if (process.platform !== "win32") {
          for (const directory of [location, path.dirname(location)]) {
            const dir = fs.openSync(directory, "r");
            try {
              fs.fsyncSync(dir);
            } finally {
              fs.closeSync(dir);
            }
          }
        }
        return probe();
      },
    };
  }

  function commentMaterial(input: DeliveryInput, b: BoundPolicy) {
    const { proof, report } = deliveryText(input);
    const { ticketKey, commitSha } = input;
    const account = b.p.writeAccountId;
    if (
      b.p.exclusiveOwner !== true ||
      !b.p.stages.includes("deliver") ||
      b.p.ticketKey !== ticketKey ||
      !account ||
      !/^[A-Za-z0-9:_-]{1,128}$/.test(account)
    )
      refuse("任务交付评论未绑定工单或写账号");
    // Current-project template. The approved repair summary is not independent root-cause evidence.
    const body =
      [
        `[Root Cause]:\n${unknownCause}`,
        `[Solution]:\n已在隔离工作区提交经审阅的修复补丁，本地提交 ${commitSha}。${proof}`,
        `[Test Suggestion]:\n${testSuggestion}`,
        `[Test Report]:\n${report}`,
      ].join("\n\n\n\n") + "\n";
    return { body, hash: hashText(body), account };
  }

  async function verifyStoredComment(
    input: DeliveryInput,
    b: BoundPolicy,
    id: string,
    bodySha256: string,
  ) {
    const { body, hash, account } = commentMaterial(input, b);
    if (!commentId.test(id) || hash !== bodySha256) return false;
    options.checkSite(b);
    return (await options.jira(b).confirmPostedComment(input.ticketKey, body, account, id)) === id;
  }

  async function comment(input: DeliveryInput, b: BoundPolicy, readonly = false) {
    const { body, hash, account } = commentMaterial(input, b);
    const { ticketKey } = input;
    options.checkSite(b);
    const jira = options.jira(b);
    if (
      (await jira.currentAccountId()) !== account ||
      (await jira.getIssue(ticketKey)).key !== ticketKey
    )
      refuse("Jira 评论主体或实际工单与策略不匹配");
    if (!readonly && !(await jira.issueWritePermission(ticketKey, "ADD_COMMENTS")))
      refuse("当前 Jira 写账号不能评论此工单");

    async function confirmed(knownId?: string) {
      options.checkSite(b);
      const id = await jira.confirmPostedComment(ticketKey, body, account!, knownId);
      return id && commentId.test(id) && (knownId === undefined || knownId === id)
        ? { commentId: id, bodySha256: hash }
        : undefined;
    }
    return {
      body,
      hash,
      probe: (knownId?: string) => confirmed(knownId),
      async send(guard: () => void) {
        if (readonly) refuse("只读评论预检不能发送");
        options.checkSite(b);
        // This adapter is called only after TaskJiraDelivery's FULL SQLite transaction.
        // `guard` checks that permit at the transport boundary. A second JSON journal is not
        // the authority here (directory fsync is unavailable on Windows).
        const { commentId: id } = await jira.addComment(ticketKey, body, {
          beforeWrite: () => {
            options.checkSite(b);
            guard();
          },
        });
        return typeof id === "string" && commentId.test(id) ? confirmed(id) : undefined;
      },
    };
  }

  return { policy, record, comment, verifyStoredComment };
}
