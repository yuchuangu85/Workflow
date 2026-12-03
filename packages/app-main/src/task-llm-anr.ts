import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { TypedError } from "@jira/shared-ipc";

const PROTOCOL = "workflow.llm-anr.v1";
const PINNED_REVISION = "aaa3b5b8c9db036bd57dfd38a221baefdd3c2159";
const MAX_REPLY = 128 * 1024;
const MAX_REQUEST = 4 * 1024 * 1024;
const ANR_EVENT = /\bam_anr\b|\bANR in\b|Application Not Responding|Input dispatching timed out/i;
const ANR_REPORT = /\bam_anr\b|\bActivityManager(?:\(\s*\d+\s*\))?\s*:\s*ANR in\b/i;
const TIMESTAMP = /^(?:\d{4}-)?\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?: ?(?:Z|[+-]\d{2}:?\d{2}))?$/;
const ANR_TYPES = new Set(["no_focus_window", "input_dispatching_timeout", "broadcast_timeout", "service_timeout", "content_provider_timeout", "job_scheduler_timeout", "system_watchdog_swt", "unknown", "unknown_anr"]);

export const hasAnrMarker = (text: string): boolean => ANR_EVENT.test(text);
export interface AnrEvidence { id: string; text: string; sha256: string }
interface AnrObservation { kind: string; timestamp: string | null; ref: { id: string; line: number } }
interface AnrIncident { type: string; events: AnrObservation[] }
export type AnrAnalyzer = (input: { ticketKey: string; evidence: readonly AnrEvidence[]; signal: AbortSignal }) => Promise<{ incidents: AnrIncident[] }>;

function unavailable(message: string): never { throw new TypedError("E_VALIDATION", message); }
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function resources(): string {
  const runtime = process as NodeJS.Process & { resourcesPath?: string; defaultApp?: boolean };
  return runtime.resourcesPath && !runtime.defaultApp
    ? path.join(runtime.resourcesPath, "jira-agent-skills", "workflow-llm-anr")
    : path.join(__dirname, "..", "resources", "jira-agent-skills", "workflow-llm-anr");
}

function checkedEntrypoint(directory: string): string {
  try {
    const root = fs.realpathSync(directory);
    if (fs.lstatSync(directory).isSymbolicLink()) throw new Error("link");
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")) as { revision?: string; files?: unknown };
    const files = object(manifest.files);
    if (manifest.revision !== PINNED_REVISION || !files?.["anr_adapter.py"] || !files["anr_evidence/__init__.py"]) throw new Error("binding");
    const inspected = new Set<string>();
    const visit = (current: string): void => {
      for (const entry of fs.readdirSync(path.join(root, current), { withFileTypes: true })) {
        const name = (current ? current + "/" : "") + entry.name;
        if (name === "manifest.json") continue;
        if (entry.isDirectory() && (name === "docs" || /^anr_evidence(?:\/[a-z_]+)*$/.test(name))) visit(name);
        else if (entry.isFile() && (name === "anr_adapter.py" || name === "docs/event-log-tags-reference.md" || /^anr_evidence\/(?:[a-z_]+\/)*[a-z_]+\.py$/.test(name))) {
          const actual = createHash("sha256").update(fs.readFileSync(path.join(root, name))).digest("hex");
          if (actual !== files[name]) throw new Error("modified resource");
          inspected.add(name);
        } else throw new Error("unexpected resource");
      }
    };
    visit("");
    if (Object.keys(files).some(name => !inspected.has(name))) throw new Error("missing resource");
    return path.join(root, "anr_adapter.py");
  } catch {
    return unavailable("固定版本 llm-anr 缺失或校验失败；没有运行通用分析替代 ANR。");
  }
}

/** Only expose exact references into the verified snapshot; no child text or local paths cross IPC. */
export function verifyAnrReply(reply: unknown, evidence: readonly AnrEvidence[]): { incidents: AnrIncident[] } {
  const body = object(reply);
  if (!body || body.protocol !== PROTOCOL || !Array.isArray(body.incidents) || !body.incidents.length || body.incidents.length > 8) {
    return unavailable("llm-anr 未返回可核验的 ANR 事件组和原始日志坐标。");
  }
  const lines = new Map(evidence.map(item => [item.id, item.text.split(/\r?\n/)]));
  const usedAnchors = new Set<string>();
  const incidents = body.incidents.map((raw: unknown) => {
    const incident = object(raw);
    if (!incident || typeof incident.type !== "string" || !ANR_TYPES.has(incident.type) || !Array.isArray(incident.events) || !incident.events.length || incident.events.length > 24) {
      return unavailable("llm-anr 事件组格式无效或超出公开报告限额。");
    }
    let anchor: string | undefined;
    const seen = new Set<string>();
    const events = incident.events.map((rawEvent: unknown): AnrObservation => {
      const event = object(rawEvent), ref = object(event?.ref);
      const timestamp = event?.timestamp;
      if (!event || typeof event.kind !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(event.kind) ||
        !(timestamp === null || typeof timestamp === "string" && TIMESTAMP.test(timestamp)) || typeof ref?.id !== "string" || !Number.isSafeInteger(ref.line)) {
        return unavailable("llm-anr 事件缺少有效的原始日志引用。");
      }
      const line = ref.line as number;
      const rawLine = lines.get(ref.id)?.[line - 1];
      if (!rawLine?.trim() || line < 1 || (timestamp !== null && !rawLine.includes(timestamp))) {
        return unavailable("llm-anr 引用或时间不匹配已核验的原始日志。");
      }
      const coordinate = `${ref.id}:${line}`;
      if (seen.has(coordinate)) return unavailable("llm-anr 返回了重复的事件引用。");
      seen.add(coordinate);
      if (event.kind === "anr_reported") {
        if (!timestamp || !ANR_REPORT.test(rawLine) || anchor || usedAnchors.has(coordinate)) {
          return unavailable("llm-anr 的 ANR 上报不唯一或不匹配原始记录。");
        }
        anchor = coordinate;
        usedAnchors.add(coordinate);
      }
      return { kind: event.kind, timestamp, ref: { id: ref.id, line } };
    });
    if (!anchor) return unavailable("llm-anr 没有可核验且带时间的 ANR 原始上报。");
    return { type: incident.type, events };
  });
  return { incidents };
}

export function createTaskAnrAnalyzer(options: { directory?: string; python?: string; timeoutMs?: number } = {}): AnrAnalyzer {
  return async ({ ticketKey, evidence, signal }) => {
    signal.throwIfAborted();
    const script = checkedEntrypoint(options.directory ?? resources());
    const request = JSON.stringify({ protocol: PROTOCOL, ticketKey, evidence });
    if (Buffer.byteLength(request) > MAX_REQUEST) unavailable("ANR 证据输入超过适配器预算。");
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LD_LIBRARY_PATH"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const payload = await new Promise<string>((resolve, reject) => {
      const child = spawn(options.python ?? (process.platform === "win32" ? "python" : "python3"),
        ["-I", "-B", "-X", "utf8", script], { cwd: path.dirname(script), env, signal,
          timeout: options.timeoutMs ?? 20_000, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdin.on("error", () => {});
      child.stderr.resume();
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_REPLY) child.kill();
        else chunks.push(chunk);
      });
      child.once("error", () => reject(new TypedError("E_VALIDATION", "无法启动 llm-anr；请检查 Python 3.12 或更新版本。")));
      child.once("close", (code) => {
        if (code !== 0 || size > MAX_REPLY) reject(new TypedError("E_VALIDATION", "llm-anr 未完成核验；证据可能不完整、超限或分析超时。"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
      child.stdin.end(request, "utf8");
    });
    signal.throwIfAborted();
    let reply: unknown;
    try { reply = JSON.parse(payload); } catch { return unavailable("llm-anr 未返回有效的 JSON 回执。"); }
    return verifyAnrReply(reply, evidence);
  };
}

export function summarizeAnr(result: Awaited<ReturnType<AnrAnalyzer>>): { summary: string; report: string } {
  const summary = `llm-anr 核验了 ${result.incidents.length} 组 ANR 原始事件；未据此确认业务根因。`;
  return { summary, report: ["## ANR · llm-anr 证据重建", summary,
    "以下引用为原始日志的 1-based 行号。时间顺序不等于因果，线程快照不代表持续阻塞；未执行设备复现。",
    ...result.incidents.flatMap((incident, index) => [`### ANR ${index + 1}：${incident.type}`,
      ...incident.events.map(event => `- ${event.timestamp ?? "时间未知"} · ${event.kind} [${event.ref.id}:${event.ref.line}]`),
      ...(incident.events.length === 1 ? ["- 证据缺口：目前仅核验到 ANR 上报，未得到匹配的上下文时间线。"] : []),
      ...(!incident.events.some(event => event.kind === "trace_snapshot" && !event.timestamp)
        ? ["- 证据缺口：没有唯一匹配的线程栈帧，不能判断主线程具体阻塞在哪里。"] : []),
    ]),
  ].join("\n") };
}
