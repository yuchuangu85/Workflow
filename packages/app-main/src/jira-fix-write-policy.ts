// Owner-only provisioning. Neither the policy path nor any file contents are accepted over IPC.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, createPublicKey, verify } from "node:crypto";
import { TypedError, type FixSnapshot, type FixWriteStage } from "@jira/shared-ipc";
import { windowsPrivate } from "./jira-fix-write-git";

export const hashText = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export class FixPolicyDenial extends TypedError {}
export function refuse(message: string): never {
  throw new FixPolicyDenial("E_PERMISSION", message);
}
export interface WritePolicy {
  version: 1;
  ticketKey: string;
  site: string;
  exclusiveOwner: true;
  repository: string;
  stages: FixWriteStage[];
  allowedFiles: string[];
  writeAccountId?: string;
  verification: { command: string; args: string[]; timeoutMs?: number }[];
  author: { name: string; email: string };
  transition?: {
    id: string;
    fromStatusId: string;
    toStatusId: string;
    releasePublicKey: string;
    testIssue?: string;
    testStatusId?: string;
  };
}
const key = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
export function privateJson(file: string, limit = 128 * 1024): unknown {
  // On platforms without these ownership/mode semantics this rollout stays closed.
  if (!path.isAbsolute(file) || process.getuid === undefined)
    refuse("写策略需要受支持的本机私有目录");
  const dir = path.dirname(file);
  const d = fs.statSync(dir);
  if (
    fs.realpathSync.native(dir) !== dir ||
    !d.isDirectory() ||
    d.uid !== process.getuid() ||
    d.mode & 0o077
  )
    refuse("写入配置必须位于 owner 专属的物理目录");
  const fd = fs.openSync(
    file,
    fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
  );
  try {
    const st = fs.fstatSync(fd);
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.mode & 0o077 ||
      st.uid !== process.getuid() ||
      st.size > limit
    )
      refuse("私有输入不是可信、限长的普通文件");
    const buf = Buffer.alloc(limit + 1);
    let n = 0;
    while (n < buf.length) {
      const got = fs.readSync(fd, buf, n, buf.length - n, null);
      if (!got) break;
      n += got;
    }
    if (n > limit) refuse("私有输入超出限额");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n)));
  } finally {
    fs.closeSync(fd);
  }
}
export function taskDeliveryPrivateDirectory(dir: string, create = false): void {
  if (!path.isAbsolute(dir) || (process.platform !== "win32" && process.getuid === undefined))
    refuse("交付需要受支持的本机私有目录");
  const canonical = (file: string) => fs.realpathSync.native(file) === path.normalize(file);
  if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
    if (!canonical(path.dirname(dir))) refuse("交付目录的上级必须是物理目录");
    if (process.platform === "win32") windowsPrivate(dir, true);
    else fs.mkdirSync(dir, { mode: 0o700 });
  }
  const d = fs.lstatSync(dir);
  if (!d.isDirectory() || !canonical(dir)) refuse("交付目录必须是物理目录");
  if (process.platform === "win32") windowsPrivate(dir);
  else if (d.uid !== process.getuid?.() || (d.mode & 0o077) !== 0)
    refuse("交付目录必须仅由当前所有者访问");
}

// The enclosing directory must already have passed the owner-only check above.
export function readTaskDeliveryPrivateFile(file: string, limit: number): Buffer {
  const before = fs.lstatSync(file);
  const check = (st: fs.Stats) => {
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.size > limit ||
      (process.platform !== "win32" && (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0))
    )
      refuse("交付输入必须是限长的所有者私有普通文件");
  };
  check(before);
  if (fs.realpathSync.native(file) !== path.normalize(file)) refuse("交付输入不能通过链接访问");
  if (process.platform === "win32") windowsPrivate(file);
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY |
      (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK),
  );
  try {
    const st = fs.fstatSync(fd);
    check(st);
    if (before.dev !== st.dev || before.ino !== st.ino) refuse("交付输入已变化");
    const buf = Buffer.alloc(limit + 1);
    let n = 0;
    while (n < buf.length) {
      const got = fs.readSync(fd, buf, n, buf.length - n, null);
      if (!got) break;
      n += got;
    }
    if (n > limit || n !== st.size) refuse("交付输入超出限额或已变化");
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function loadWritePolicy(filename = process.env.MX_AGENT_FIX_WRITE_POLICY) {
  if (!filename) refuse("未配置本机受控写策略");
  return bindWritePolicy(filename, privateJson(filename));
}

export function loadTaskDeliveryPolicy(
  filename = process.env.MX_AGENT_TASK_DELIVERY_POLICY,
): BoundPolicy {
  if (!filename || !path.isAbsolute(filename)) refuse("未配置本机受控任务交付策略");
  const physical = path.join(
    fs.realpathSync.native(path.dirname(filename)),
    path.basename(filename),
  );
  // Do not turn a policy directory alias into a trusted path.
  if (physical !== path.normalize(filename)) refuse("任务交付策略必须位于物理目录");
  taskDeliveryPrivateDirectory(path.dirname(physical));
  const raw = readTaskDeliveryPrivateFile(physical, 128 * 1024);
  return bindWritePolicy(
    physical,
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
  );
}

function bindWritePolicy(filename: string, policy: unknown) {
  const p = policy as WritePolicy;
  const url = new URL(p.site);
  if (
    url.origin !== p.site ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
    p.version !== 1 ||
    p.exclusiveOwner !== true ||
    !key.test(p.ticketKey) ||
    !path.isAbsolute(p.repository) ||
    !Array.isArray(p.stages) ||
    !p.stages.length ||
    p.stages.some((s) => !["repair", "deliver", "transition"].includes(s)) ||
    !Array.isArray(p.allowedFiles) ||
    !p.allowedFiles.length ||
    !Array.isArray(p.verification) ||
    !p.verification.length ||
    !p.author?.email ||
    !p.author.name
  )
    refuse("不完整的工单、站点、独占或仓库写策略");
  const repo = fs.realpathSync.native(p.repository),
    dir = path.dirname(filename);
  const within = (a: string, b: string) => {
    const relative = path.relative(a, b);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  if (within(repo, dir) || within(dir, repo))
    refuse("写策略、提案和发布回执目录必须与源码仓库分离");
  if (
    p.stages.some((s) => s !== "repair") &&
    (typeof p.writeAccountId !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(p.writeAccountId))
  )
    refuse("交付及走单需要固定 Jira 写账号");
  if (p.stages.includes("transition")) {
    const t = p.transition;
    if (
      !t ||
      ![t.id, t.fromStatusId, t.toStatusId].every(
        (v) => typeof v === "string" && /^[1-9]\d{0,15}$/.test(v),
      ) ||
      t.fromStatusId === t.toStatusId ||
      createPublicKey(t.releasePublicKey).asymmetricKeyType !== "ed25519" ||
      (t.testIssue && (!key.test(t.testIssue) || t.testIssue === p.ticketKey)) ||
      ((!p.ticketKey.startsWith("LAUNCHER-") || !!t.testIssue) && (!t.testIssue || !t.testStatusId))
    )
      refuse("走单策略缺少精确状态、发布公钥或提测单");
  }
  return { p, dir: path.dirname(filename), binding: hashText(JSON.stringify([filename, p])) };
}
export type BoundPolicy = ReturnType<typeof loadWritePolicy>;
export function fixProposal(policy: BoundPolicy, snapshot: FixSnapshot) {
  if (!/^fix-[a-f0-9]{64}$/.test(snapshot.taskId)) refuse("任务标识无效");
  const x = privateJson(path.join(policy.dir, snapshot.taskId + ".repair.json")) as {
    version: number;
    taskId: string;
    ticketKey: string;
    reportSha256: string;
    analysisRevision: number;
    baseHead: string;
    rootCause: string;
    patch?: string;
    replacements?: { path: string; before: string; after: string }[];
  };
  if (
    x.version !== 1 ||
    snapshot.phase !== "analyzed" ||
    !snapshot.report ||
    x.taskId !== snapshot.taskId ||
    x.ticketKey !== snapshot.ticketKey ||
    x.reportSha256 !== hashText(snapshot.report) ||
    x.analysisRevision !== snapshot.revision ||
    !/^[0-9a-f]{40}$/.test(x.baseHead) ||
    typeof x.rootCause !== "string" ||
    !x.rootCause.trim() ||
    /[\r\n]/.test(x.rootCause) ||
    x.rootCause.length > 1024
  )
    refuse("修复提案未绑定本次已完成分析、确认原因和源码基线");
  return x;
}
export interface DeliveryFact {
  version: 1;
  taskId: string;
  ticketKey: string;
  site: string;
  repositoryId: string;
  commitSha: string;
  releaseId: string;
  testIssue: string;
  fromStatusId: string;
  toStatusId: string;
  transitionId: string;
  expiresAt: string;
}
// Signature covers the exact UTF-8 payload (base64), not implementation-dependent key ordering.
export function deliveryFact(
  policy: BoundPolicy,
  snap: FixSnapshot,
  repositoryId: string,
  commitSha: string,
): DeliveryFact {
  const t = policy.p.transition;
  if (!t || !/^fix-[a-f0-9]{64}$/.test(snap.taskId)) refuse("无交付证明策略");
  const signed = privateJson(path.join(policy.dir, snap.taskId + ".release.json"), 16384) as {
    payload: string;
    signature: string;
  };
  const bytes = Buffer.from(signed.payload, "base64");
  if (
    !verify(
      null,
      bytes,
      createPublicKey(t.releasePublicKey),
      Buffer.from(signed.signature, "base64"),
    )
  )
    refuse("发布系统签名无效");
  const f = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as DeliveryFact;
  if (
    f.version !== 1 ||
    f.taskId !== snap.taskId ||
    f.ticketKey !== snap.ticketKey ||
    f.site !== policy.p.site ||
    f.repositoryId !== repositoryId ||
    f.commitSha !== commitSha ||
    f.testIssue !== (t.testIssue ?? "") ||
    f.fromStatusId !== t.fromStatusId ||
    f.toStatusId !== t.toStatusId ||
    f.transitionId !== t.id ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(f.releaseId) ||
    !(Date.parse(f.expiresAt) > Date.now())
  )
    refuse("发布回执已过期或不属于本次提交、工单及目标状态");
  return f;
}
