import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { FIX_WRITE_STAGES, type FixWriteStage, type FixWriteStatus, type ConversationView, type FixWritePlan } from "@jira/shared-ipc";
import { renderConversation, selectConversation } from "./conversation-cli-view";
import { createFixFollower, transportDown, type AttachKeys } from "./fix-follow";
import type { ExternalMcpTool } from "./external-mcp";
import { EXTERNAL_OPERATIONS } from "./external-operations";

interface ExternalCliClient {
  list(): Promise<ExternalMcpTool[]>;
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  status(): Promise<unknown>;
  stop(): Promise<unknown>;
}

export interface ExternalCliOptions {
  home: string;
  print: (text: string) => void;
  readInput?: (file: string) => string;
  attachKeys?: AttachKeys;
  client?: ExternalCliClient;
  signal?: AbortSignal;
}

export const EXTERNAL_CLI_HELP = `External host commands (JSON output by default):
  operations [--json]
  call <operation> [--input <file|-> | --params '<json-object>'] [--json]
  host status|stop [--json]
  chat create <task-id> [--mode evidence|local-model] [--command-id ID] [--json]
  chat list <task-id> [--before N] [--limit 1..20] [--json]
  chat select <task-id>                       (read-only terminal selector)
  chat show <conversation-id> [--before N] [--limit 1..20] [--text | --json]
  chat send <conversation-id> --question TEXT --revision N [--use-history] [--command-id ID] [--json]
  chat archive <conversation-id> --revision N [--command-id ID] [--json]
  fix start <key> [--review] [--command-id <id>] [--json]
  fix list [--ticket <key>] [--json]
  fix show <id> [--json]
  fix write-plan <id> --stage repair|deliver|transition [--text | --json]
  fix write-execute <id> --stage repair|deliver|transition --revision N --intent SHA256 --command-id ID [--json]
  fix write-status <id> [--follow [--interval-ms N] [--timeout-ms N]] [--json]
  fix attach <id> [--after N] [--interval-ms N] [--timeout-ms N] [--json]
  fix answer|permit <id> --revision N --request ID --request-revision N --intent HASH
       --decision yes|no [--command-id ID] [--json]
  fix cancel <id> --revision N [--command-id ID] [--json]
  fix watch <id> [--after N] [--interval-ms 1..60000] [--timeout-ms 1..86400000] [--json]
  task create <key> [--execution <policy-file|->] [--json]
  task list [--group active|human|done|failed|all] [--ticket <key>] [--json]
  task get|pause|resume|retry|take-over <id> [--json]
  task timeline <id> [--after-id N] [--limit 1..500] [--json]
  task abort <id> [--reason <text>] [--json]
  task override-route <id> <agent-id...> [--json]
  task override-route <id> --agents <id,id,...> [--json]
  task approve <id> --approval <id> --decision approve|reject
       [--input <file|->] [--note <text>] [--json]
  task queue <key...> [--json]
  task watch <id> [--interval-ms 1..60000] [--timeout-ms 1..86400000] [--json]
  queue status|pause|resume [--json]
  queue front|remove|pause-task <id> [--json]
  ticket get <key> [--json]
  ticket search [query] [--local|--jira] [--project <name>] [--jql <query>] [--json]
  ticket pull <project> OR ticket pull --project <name>
       [--jql <query> | --filter <id>]
       [--cursor N] [--page-size 1..50] [--reset] [--json]
  ticket import <key...> [--json]
  application-skill import <dir> [--name <name>] [--json]
  application-skill list [--json]
  application-skill providers [--json]
  application-skill provider-save (--input <file|-> | --params '<json-object>') [--json]
  application-skill invoke <id> (--input <file|-> | --params '<json>')
       [--command-id <id>] [--profile <id>] [--json]
  application-skill run-tool <id> <tool> (--input <file|-> | --params '<json>')
       [--command-id <id>] [--json]
  application-skill runs [--json]
  application-skill get|cancel <run> [--json]
  application-skill events <run> [--after-sequence N] [--json]
  application-skill artifact <run> <handle> [--offset N] [--length 1..1048576] [--json]

--input - reads JSON from stdin. --params is inline JSON; --json takes no value.
Task creation defaults to manual execution. --execution supplies an explicit policy.
Watch emits one JSON object per timeline page: { taskId, task, timeline }.
Fix start is analysis-only: reads UTF-8 .log/.txt ticket attachments; no repair or Jira comments.
Chat send returns an acceptance receipt, not an answer; use chat show to read the turn.
Follow-ups need --use-history (new context, not native thread resume). Chat cannot approve or dispatch business writes.
For safe retries, supply the same --command-id from the first request.
Fix --review waits for an input decision before fetching. Attach is observational unless you issue
a displayed, revision-bound command. Native-only permission decisions require an eligible owner.
Fix watch emits NDJSON: { taskId, snapshot, events }. Detaching does not cancel the analysis.
Write-plan and write-status are read-only. Write-execute requests a separate native owner confirmation.
Deliver combines local commit, repair record and Jira comment; no push or ticket transition.
Write-status --follow emits changed status snapshots, without replay or retry of any effect.
Watch defaults: interval 1000 ms, timeout 300000 ms. Other operations use call.`;

type Flags = Record<string, string | true>;
type Command =
  | { kind: "operations" }
  | { kind: "chat-select"; taskId: string }
  | { kind: "host"; action: "status" | "stop" }
  | { kind: "call"; name: string; payload: Record<string, unknown>; format?: "write-plan-text" | "chat-text" }
  | {
      kind: "watch";
      domain: "task" | "fix" | "write-status";
      text: boolean;
      taskId: string;
      after: number;
      intervalMs: number;
      timeoutMs: number;
    };

function parse(
  args: string[],
  values: readonly string[] = [],
  switches: readonly string[] = [],
): { positionals: string[]; flags: Flags } {
  const positionals: string[] = [];
  const flags: Flags = {};
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const flag = equals < 0 ? token : token.slice(0, equals);
    if (Object.hasOwn(flags, flag)) throw new Error(`Duplicate option: ${flag}`);
    if (flag === "--json" || switches.includes(flag)) {
      if (equals >= 0) throw new Error(`${flag} does not take a value`);
      flags[flag] = true;
    } else if (values.includes(flag)) {
      const value = equals < 0 ? args[++index] : token.slice(equals + 1);
      if (value === undefined || value === "" || value.startsWith("--")) {
        throw new Error(`Missing value for ${flag}`);
      }
      flags[flag] = value;
    } else {
      throw new Error(`Unknown option: ${flag}`);
    }
  }
  return { positionals, flags };
}

function text(flags: Flags, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function requireText(value: string | undefined, label: string): string {
  if (value === undefined || !value.trim()) throw new Error(`Missing ${label}`);
  return value;
}

function id(value: string | undefined, label: string, maxLength = 256): string {
  const result = requireText(value, label);
  if (result.length > maxLength)
    throw new Error(`${label} must be at most ${maxLength} characters`);
  return result;
}

function arity(positionals: string[], min: number, max: number, usage: string): void {
  if (positionals.length < min || positionals.length > max) {
    throw new Error(`Expected ${usage}`);
  }
}

function integer(
  value: string | undefined,
  flag: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function json(content: string, label: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}`, { cause: error });
  }
}

function input(file: string, options: ExternalCliOptions): unknown {
  let content: string;
  try {
    content = options.readInput
      ? options.readInput(file)
      : readFileSync(file === "-" ? 0 : file, "utf8");
  } catch (error) {
    throw new Error(`Cannot read JSON input from ${file === "-" ? "stdin" : file}`, {
      cause: error,
    });
  }
  return json(content, file === "-" ? "stdin" : file);
}

function call(name: string, payload: Record<string, unknown> = {}): Command {
  return { kind: "call", name, payload };
}

function keys(positionals: string[], usage: string): string[] {
  arity(positionals, 1, 100, `${usage} (1 to 100 keys)`);
  return positionals.map((key) => id(key, "ticket key"));
}

function watchCommand(domain: "fix" | "task", args: string[], attach = false): Command {
  const { positionals, flags } = parse(args, [
    "--interval-ms",
    "--timeout-ms",
    ...(domain === "fix" ? ["--after"] : []),
  ]);
  arity(positionals, 1, 1, `${domain} ${attach ? "attach" : "watch"} <id>`);
  return {
    kind: "watch",
    domain,
    text: attach && !flags["--json"],
    taskId: id(positionals[0], "task id"),
    after: integer(text(flags, "--after"), "--after", 0, Number.MAX_SAFE_INTEGER) ?? 0,
    intervalMs: integer(text(flags, "--interval-ms"), "--interval-ms", 1, 60_000) ?? 1_000,
    timeoutMs: integer(text(flags, "--timeout-ms"), "--timeout-ms", 1, 86_400_000) ?? 300_000,
  };
}

function writeCommand(action: string, args: string[]): Command {
  if (action === "write-status") {
    const { positionals, flags } = parse(args, ["--interval-ms", "--timeout-ms"], ["--follow"]);
    arity(positionals, 1, 1, "fix write-status <id> [--follow]");
    const taskId = id(positionals[0], "task id");
    if (flags["--follow"])
      return {
        kind: "watch",
        domain: "write-status",
        text: false,
        taskId,
        after: 0,
        intervalMs: integer(text(flags, "--interval-ms"), "--interval-ms", 1, 60000) ?? 1000,
        timeoutMs: integer(text(flags, "--timeout-ms"), "--timeout-ms", 1, 86400000) ?? 300000,
      };
    if (flags["--interval-ms"] || flags["--timeout-ms"])
      throw new Error("Watch timing options require --follow");
    return call("fix.writeStatus", { taskId });
  }
  const execute = action === "write-execute";
  const { positionals, flags } = parse(
    args,
    execute ? ["--stage", "--command-id", "--intent", "--revision"] : ["--stage"],
    execute ? [] : ["--text"],
  );
  if(flags["--text"] && flags["--json"]) throw new Error("--text and --json are mutually exclusive");
  arity(positionals, 1, 1, "fix " + action + " <id> --stage repair|deliver|transition");
  const taskId = id(positionals[0], "task id"),
    stage = text(flags, "--stage") as FixWriteStage;
  if (!FIX_WRITE_STAGES.includes(stage))
    throw new Error("--stage must be repair, deliver, or transition");
  if (!execute) return {kind:"call",name:"fix.writePlan",payload:{taskId,stage},...(flags["--text"] ? {format:"write-plan-text" as const} : {})};
  const intentHash = requireText(text(flags, "--intent"), "--intent SHA256");
  if (!/^[a-f0-9]{64}$/.test(intentHash))
    throw new Error("--intent must be the SHA-256 of the reviewed plan");
  return call("fix.writeExecute", {
    taskId,
    stage,
    intentHash,
    commandId: id(text(flags, "--command-id"), "--command-id"),
    expectedRevision: integer(
      requireText(text(flags, "--revision"), "--revision"),
      "--revision",
      1,
      Number.MAX_SAFE_INTEGER,
    ),
  });
}

function chatCommand(action: string, args: string[]): Command {
  if (!["create", "list", "select", "show", "send", "archive"].includes(action))
    throw new Error("Unknown chat subcommand: " + action);
  const mutates = ["create", "send", "archive"].includes(action);
  const page = ["list", "show"].includes(action);
  const { positionals, flags } = parse(args, [
    ...(page ? ["--before", "--limit"] : []), ...(mutates ? ["--command-id"] : []),
    ...(action === "create" ? ["--mode"] : []), ...(action === "send" ? ["--question"] : []),
    ...(action === "archive" || action === "send" ? ["--revision"] : []),
  ], action === "send" ? ["--use-history"] : action === "show" ? ["--text"] : []);
  arity(positionals, 1, 1, "chat " + action + " <id>");
  const key = id(positionals[0], "id");
  if (action === "select") {
    if (flags["--json"]) throw new Error("Use chat list for non-interactive JSON");
    return { kind: "chat-select", taskId: key };
  }
  const payload: Record<string, unknown> =
    action === "create" || action === "list" ? { taskId: key } : { conversationId: key };
  if (mutates) payload.commandId = id(text(flags, "--command-id") ?? randomUUID(), "--command-id");
  if (action === "create" && flags["--mode"]) {
    const mode = text(flags, "--mode");
    if (mode !== "evidence" && mode !== "local-model") throw new Error("Unknown conversation mode");
    payload.mode = mode;
  }
  if (page) {
    if (flags["--before"]) payload.before = integer(text(flags, "--before"), "--before", 1, Number.MAX_SAFE_INTEGER);
    if (flags["--limit"]) payload.limit = integer(text(flags, "--limit"), "--limit", 1, 20);
  }
  if (action === "archive" || action === "send")
    payload.expectedRevision = integer(requireText(text(flags, "--revision"), "--revision"), "--revision", 1, Number.MAX_SAFE_INTEGER);
  if (action === "send") {
    payload.question = id(text(flags, "--question"), "--question", 2048);
    if (flags["--use-history"]) payload.useHistory = true;
  }
  if (flags["--text"] && flags["--json"]) throw new Error("--text and --json are mutually exclusive");
  return { kind: "call", name: "conversation." + (action === "show" ? "get" : action), payload,
    ...(flags["--text"] ? {format:"chat-text" as const} : {}) };
}

function fixCommand(action: string, args: string[]): Command {
  if (["write-plan", "write-execute", "write-status"].includes(action))
    return writeCommand(action, args);
  if (action === "watch" || action === "attach")
    return watchCommand("fix", args, action === "attach");
  if (action === "answer" || action === "permit" || action === "cancel") {
    const decision = action !== "cancel";
    const { positionals, flags } = parse(args, [
      "--revision",
      "--command-id",
      ...(decision ? ["--request", "--request-revision", "--decision", "--intent"] : []),
    ]);
    arity(positionals, 1, 1, `fix ${action} <id> --revision N`);
    const required = (flag: string) => requireText(text(flags, flag), flag);
    const payload: Record<string, unknown> = {
      taskId: id(positionals[0], "task id"),
      expectedRevision: integer(required("--revision"), "--revision", 1, Number.MAX_SAFE_INTEGER),
      commandId: id(text(flags, "--command-id") ?? randomUUID(), "--command-id"),
    };
    if (decision) {
      const selected = required("--decision");
      if (selected !== "yes" && selected !== "no") throw new Error("--decision must be yes or no");
      Object.assign(payload, {
        requestId: id(required("--request"), "--request"),
        requestRevision: integer(
          required("--request-revision"),
          "--request-revision",
          1,
          Number.MAX_SAFE_INTEGER,
        ),
        intentHash: id(required("--intent"), "--intent"),
        decision: selected === "yes",
      });
    }
    return call("fix." + action, payload);
  }
  if (action === "list") {
    const { positionals, flags } = parse(args, ["--ticket"]);
    arity(positionals, 0, 0, "fix list [--ticket <key>]");
    const ticketKey = text(flags, "--ticket");
    return call(
      "fix.list",
      ticketKey === undefined ? {} : { ticketKey: id(ticketKey, "ticket key") },
    );
  }
  if (action === "start") {
    const { positionals, flags } = parse(args, ["--command-id"], ["--review"]);
    arity(positionals, 1, 1, "fix start <key> [--review] [--command-id <id>]");
    return call("fix.start", {
      ticketKey: id(positionals[0], "ticket key"),
      ...(flags["--review"] ? { reviewBeforeFetch: true } : {}),
      commandId: id(text(flags, "--command-id") ?? randomUUID(), "--command-id <id>"),
    });
  }
  if (action === "show") {
    const { positionals } = parse(args);
    arity(positionals, 1, 1, "fix show <id>");
    return call("fix.snapshot", { taskId: id(positionals[0], "task id") });
  }
  throw new Error(`Unknown fix subcommand: ${action}`);
}

function taskCommand(
  action: string,
  args: string[],
  options: ExternalCliOptions,
): Command | undefined {
  const simple: Record<string, string> = {
    get: "task.get",
    pause: "task.pause",
    resume: "task.resume",
    retry: "task.retry",
    "take-over": "task.takeOver",
  };
  if (Object.hasOwn(simple, action)) {
    const { positionals } = parse(args);
    arity(positionals, 1, 1, `task ${action} <id>`);
    return call(simple[action], { taskId: id(positionals[0], "task id") });
  }
  if (action === "create") {
    const { positionals, flags } = parse(args, ["--execution"]);
    arity(positionals, 1, 1, "task create <key>");
    const key = id(positionals[0], "ticket key");
    const file = text(flags, "--execution");
    const execution =
      file === undefined ? { mode: "manual" } : object(input(file, options), "Execution policy");
    if (execution.mode !== "manual" && execution.mode !== "automatic") {
      throw new Error("Execution policy mode must be manual or automatic");
    }
    return call("task.create", { key, execution });
  }
  if (action === "list") {
    const { positionals, flags } = parse(args, ["--group", "--ticket"]);
    arity(positionals, 0, 0, "task list [--group <group>] [--ticket <key>]");
    const group = text(flags, "--group");
    if (group !== undefined && !["active", "human", "done", "failed", "all"].includes(group)) {
      throw new Error("--group must be active, human, done, failed, or all");
    }
    const ticket = text(flags, "--ticket");
    const filter: Record<string, unknown> = {};
    if (group !== undefined) filter.group = group;
    if (ticket !== undefined) filter.ticketKey = id(ticket, "ticket key");
    return call("task.list", Object.keys(filter).length ? { filter } : {});
  }
  if (action === "queue") {
    const { positionals } = parse(args);
    return call("task.queue", { keys: keys(positionals, "task queue <key...>") });
  }
  if (action === "timeline") {
    const { positionals, flags } = parse(args, ["--after-id", "--limit"]);
    arity(positionals, 1, 1, "task timeline <id>");
    const payload: Record<string, unknown> = { taskId: id(positionals[0], "task id") };
    const afterId = integer(text(flags, "--after-id"), "--after-id", 0, Number.MAX_SAFE_INTEGER);
    const limit = integer(text(flags, "--limit"), "--limit", 1, 500);
    if (afterId !== undefined) payload.afterId = afterId;
    if (limit !== undefined) payload.limit = limit;
    return call("task.timeline.get", payload);
  }
  if (action === "watch") return watchCommand("task", args);
  if (action === "abort") {
    const { positionals, flags } = parse(args, ["--reason"]);
    arity(positionals, 1, 1, `task ${action} <id>`);
    const payload: Record<string, unknown> = { taskId: id(positionals[0], "task id") };
    const value = text(flags, "--reason");
    if (value !== undefined) payload.reason = requireText(value, "--reason");
    return call(`task.${action}`, payload);
  }
  if (action === "override-route") {
    const { positionals, flags } = parse(args, ["--agents"]);
    const agents = text(flags, "--agents");
    arity(
      positionals,
      agents === undefined ? 2 : 1,
      agents === undefined ? 101 : 1,
      "task override-route <id> <agent-id...> OR <id> --agents <id,id,...>",
    );
    const agentIds = (agents === undefined ? positionals.slice(1) : agents.split(",")).map(
      (agent) => id(agent.trim(), "agent id"),
    );
    if (agentIds.length > 100) throw new Error("--agents must contain 1 to 100 agent ids");
    return call("task.overrideRoute", { taskId: id(positionals[0], "task id"), agentIds });
  }
  if (action === "approve") {
    const { positionals, flags } = parse(args, ["--approval", "--decision", "--input", "--note"]);
    arity(positionals, 1, 1, "task approve <id> --approval <id> --decision approve|reject");
    const taskId = id(positionals[0], "task id");
    const approvalId = id(text(flags, "--approval"), "--approval <id>");
    const decision = text(flags, "--decision");
    if (decision !== "approve" && decision !== "reject")
      throw new Error("--decision must be approve or reject");
    const payload: Record<string, unknown> = { taskId, approvalId, decision };
    const file = text(flags, "--input");
    const note = text(flags, "--note");
    if (file !== undefined) payload.payload = input(file, options);
    if (note !== undefined) payload.note = note;
    return call("task.approve", payload);
  }
  return undefined;
}

function queueCommand(action: string, args: string[]): Command | undefined {
  const operations: Record<string, string> = {
    status: "task.queueSnapshot",
    pause: "task.pauseQueue",
    resume: "task.resumeQueue",
    front: "task.moveToFront",
    remove: "task.removeFromQueue",
    "pause-task": "task.pauseInQueue",
  };
  if (!Object.hasOwn(operations, action)) return undefined;
  const { positionals } = parse(args);
  const count = ["status", "pause", "resume"].includes(action) ? 0 : 1;
  arity(positionals, count, count, `queue ${action}${count ? " <id>" : ""}`);
  return call(operations[action], count ? { taskId: id(positionals[0], "task id") } : {});
}

function ticketCommand(action: string, args: string[]): Command | undefined {
  if (action === "get" || action === "import") {
    const { positionals } = parse(args);
    if (action === "import")
      return call("ticket.import", { keys: keys(positionals, "ticket import <key...>") });
    arity(positionals, 1, 1, "ticket get <key>");
    return call("ticket.get", { key: id(positionals[0], "ticket key") });
  }
  if (action === "search") {
    const { positionals, flags } = parse(args, ["--jql", "--project"], ["--local", "--jira"]);
    arity(positionals, 0, 1, "ticket search [query]");
    const jql = text(flags, "--jql");
    const project = text(flags, "--project");
    if (flags["--local"] && (flags["--jira"] || jql !== undefined || project !== undefined)) {
      throw new Error("--local cannot be combined with --jira, --jql, or --project");
    }
    if (jql !== undefined && positionals.length)
      throw new Error("Use a search query OR --jql, not both");
    const remote = Boolean(flags["--jira"]) || jql !== undefined;
    if (!remote && project !== undefined) throw new Error("--project requires --jira or --jql");
    const query = positionals[0] ?? "";
    if (!remote) return call("ticket.searchLocal", { query });
    return call("ticket.searchJira", {
      ...(jql === undefined
        ? { mode: "simple", conditions: { text: query } }
        : { mode: "jql", jql: requireText(jql, "--jql") }),
      ...(project === undefined ? {} : { projectName: requireText(project, "--project") }),
    });
  }
  if (action === "pull") {
    const { positionals, flags } = parse(
      args,
      ["--project", "--jql", "--filter", "--cursor", "--page-size"],
      ["--reset"],
    );
    arity(positionals, 0, 1, "ticket pull <project> OR ticket pull --project <project>");
    const project = text(flags, "--project");
    if (project !== undefined && positionals.length)
      throw new Error("Specify project once, positionally OR with --project");
    const payload: Record<string, unknown> = {
      projectName: requireText(project ?? positionals[0], "project"),
    };
    const jql = text(flags, "--jql");
    const filter = text(flags, "--filter");
    if (jql !== undefined && filter !== undefined)
      throw new Error("--jql and --filter are mutually exclusive");
    if (jql !== undefined) payload.jql = requireText(jql, "--jql");
    if (filter !== undefined) payload.filterId = id(filter, "filter id");
    const cursor = integer(text(flags, "--cursor"), "--cursor", 0, Number.MAX_SAFE_INTEGER);
    const pageSize = integer(text(flags, "--page-size"), "--page-size", 1, 50);
    if (cursor !== undefined) payload.cursor = cursor;
    if (pageSize !== undefined) payload.pageSize = pageSize;
    if (flags["--reset"]) payload.reset = true;
    return call("ticket.pull", payload);
  }
  return undefined;
}

function applicationSkillCommand(
  action: string,
  args: string[],
  options: ExternalCliOptions,
): Command {
  if (action === "import") {
    const { positionals, flags } = parse(args, ["--name"]);
    arity(positionals, 1, 1, "application-skill import <dir> [--name <name>]");
    const name = text(flags, "--name");
    return call("applicationSkill.import", {
      path: resolve(requireText(positionals[0], "Skill directory")),
      ...(name === undefined ? {} : { name: id(name, "Skill name") }),
    });
  }
  if (action === "provider-save") {
    const { positionals, flags } = parse(args, ["--input", "--params"]);
    arity(
      positionals,
      0,
      0,
      "application-skill provider-save (--input <file|-> | --params '<json-object>')",
    );
    const file = text(flags, "--input");
    const params = text(flags, "--params");
    if (file !== undefined && params !== undefined)
      throw new Error("--input and --params are mutually exclusive");
    if (file === undefined && params === undefined)
      throw new Error("Specify --input <file|-> or --params '<json-object>'");
    return call(
      "applicationSkill.saveProvider",
      object(
        file !== undefined ? input(file, options) : json(params!, "--params"),
        "Provider configuration",
      ),
    );
  }
  if (action === "invoke" || action === "run-tool") {
    const { positionals, flags } = parse(args, [
      "--input",
      "--params",
      "--command-id",
      ...(action === "invoke" ? ["--profile"] : []),
    ]);
    const count = action === "run-tool" ? 2 : 1;
    arity(
      positionals,
      count,
      count,
      `application-skill ${action} <id>${count === 2 ? " <tool>" : ""}`,
    );
    const skillId = id(positionals[0], "Skill id", 4096);
    const toolName = action === "run-tool" ? id(positionals[1], "tool name") : undefined;
    const suppliedCommandId = text(flags, "--command-id");
    const commandId =
      suppliedCommandId === undefined ? randomUUID() : id(suppliedCommandId, "command id");
    const selectedProfile = text(flags, "--profile");
    const profileId = selectedProfile === undefined ? undefined : id(selectedProfile, "profile id");
    const file = text(flags, "--input");
    const params = text(flags, "--params");
    if (file !== undefined && params !== undefined)
      throw new Error("--input and --params are mutually exclusive");
    if (file === undefined && params === undefined)
      throw new Error("Specify --input <file|-> or --params '<json>'");
    return call(action === "invoke" ? "applicationSkill.invoke" : "applicationSkill.runTool", {
      skillId,
      input: file !== undefined ? input(file, options) : json(params!, "--params"),
      commandId,
      ...(toolName === undefined ? {} : { toolName }),
      ...(profileId === undefined ? {} : { profileId }),
    });
  }
  if (action === "list" || action === "runs" || action === "providers") {
    const { positionals } = parse(args);
    arity(positionals, 0, 0, `application-skill ${action}`);
    const operations = { list: "list", runs: "listRuns", providers: "listProviders" };
    return call(`applicationSkill.${operations[action]}`);
  }
  if (action === "artifact") {
    const { positionals, flags } = parse(args, ["--offset", "--length"]);
    arity(positionals, 2, 2, "application-skill artifact <run> <handle>");
    const payload: Record<string, unknown> = {
      id: id(positionals[0], "run id"),
      handle: id(positionals[1], "artifact handle", 4096),
    };
    const offset = integer(text(flags, "--offset"), "--offset", 0, Number.MAX_SAFE_INTEGER);
    const length = integer(text(flags, "--length"), "--length", 1, 1024 * 1024);
    if (offset !== undefined) payload.offset = offset;
    if (length !== undefined) payload.length = length;
    return call("applicationSkill.readArtifact", payload);
  }
  if (action === "get" || action === "events" || action === "cancel") {
    const { positionals, flags } = parse(args, action === "events" ? ["--after-sequence"] : []);
    arity(positionals, 1, 1, `application-skill ${action} <run>`);
    const payload: Record<string, unknown> = { id: id(positionals[0], "run id") };
    if (action === "events") {
      const afterSequence = integer(
        text(flags, "--after-sequence"),
        "--after-sequence",
        0,
        Number.MAX_SAFE_INTEGER,
      );
      if (afterSequence !== undefined) payload.afterSequence = afterSequence;
    }
    const operations = { get: "getRun", events: "runEvents", cancel: "cancelRun" };
    return call(`applicationSkill.${operations[action]}`, payload);
  }
  throw new Error(`Unknown application-skill subcommand: ${action}`);
}

function command(args: string[], options: ExternalCliOptions): Command | undefined {
  const [root, action, ...rest] = args;
  if (root === "operations") {
    const { positionals } = parse(args.slice(1));
    arity(positionals, 0, 0, "operations");
    return { kind: "operations" };
  }
  if (root === "call") {
    const { positionals, flags } = parse(args.slice(1), ["--input", "--params"]);
    arity(positionals, 1, 1, "call <operation> [--input <file|-> | --params '<json-object>']");
    const name = requireText(positionals[0], "operation name");
    if (!EXTERNAL_OPERATIONS.some((operation) => operation.name === name)) {
      throw new Error(
        `Unknown external operation: ${name}; use operations to list supported names`,
      );
    }
    const file = text(flags, "--input");
    const params = text(flags, "--params");
    if (file !== undefined && params !== undefined)
      throw new Error("--input and --params are mutually exclusive");
    const payload =
      file !== undefined
        ? input(file, options)
        : params !== undefined
          ? json(params, "--params")
          : {};
    return call(name, object(payload, "Operation arguments"));
  }
  if (!["host", "task", "queue", "ticket", "application-skill", "fix", "chat"].includes(root))
    return undefined;
  if (action === undefined) throw new Error(`Missing ${root} subcommand; see EXTERNAL_CLI_HELP`);
  if (root === "application-skill") return applicationSkillCommand(action, rest, options);
  if (root === "host") {
    if (action !== "status" && action !== "stop") return undefined;
    const { positionals } = parse(rest);
    arity(positionals, 0, 0, `host ${action}`);
    return { kind: "host", action };
  }
  if (root === "chat") return chatCommand(action, rest);
  if (root === "fix") return fixCommand(action, rest);
  if (root === "task") return taskCommand(action, rest, options);
  if (root === "queue") return queueCommand(action, rest);
  return ticketCommand(action, rest);
}

function renderWritePlan(p:FixWritePlan): string {
  const lines = [`${p.ticketKey} · ${p.taskId} · ${p.stage} · revision ${p.revision}`,
    p.canExecute ? "Preview only: separate native owner confirmation required." : "Execution unavailable.",
    ...(p.intentHash ? ["Intent SHA-256: "+p.intentHash] : []), ...(p.expiresAt ? ["Expires: "+p.expiresAt] : []),
    ...(p.scope ?? []).map(x=>"Scope: "+x),
    ...p.actions.map((action,i)=>`${i+1}. ${action}`),
    ...(p.stage==="deliver" ? ["Delivery covers local commit → repair record → Jira comment. No push or transition."] : []),
    ...p.blockers.map(b=>"Blocked: "+b),
  ];
  if(p.patch) lines.push("Patch SHA-256: "+p.patch.sha256, ...p.patch.files.map(f=>"File: "+f),p.patch.diff);
  // A diff is untrusted terminal data. Preserve control codepoints visibly rather than executing or omitting them.
  return lines.join("\n").replace(/[^\S\n\t ]|[\p{Cc}\p{Cf}]/gu, c =>
    c==="\n"||c==="\t" ? c : "\\u{"+c.codePointAt(0)!.toString(16)+"}");
}

function print(value: unknown, options: ExternalCliOptions): void {
  options.print(JSON.stringify(value) ?? "null");
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Task watch aborted");
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

type WatchRead = (name: string, payload: Record<string, unknown>) => Promise<unknown>;
type WatchPoll = (
  invoke: WatchRead,
  taskId: string,
  cursor: number,
  options: ExternalCliOptions,
) => Promise<{ cursor: number; terminal: boolean }>;

const pollTask: WatchPoll = async (invoke, taskId, cursor, options) => {
  // Read state first so a terminal observation is followed by its durable timeline drain.
  const task = object(await invoke("task.get", { taskId }), "Task watch state");
  for (;;) {
    const timeline = object(
      await invoke("task.timeline.get", { taskId, afterId: cursor, limit: 500 }),
      "Task timeline",
    );
    const { items, nextCursor, highWatermark } = timeline;
    if (
      !Array.isArray(items) ||
      !Number.isSafeInteger(nextCursor) ||
      !Number.isSafeInteger(highWatermark) ||
      (nextCursor as number) < cursor ||
      (highWatermark as number) < (nextCursor as number) ||
      ((nextCursor as number) === cursor && (highWatermark as number) > cursor)
    ) {
      throw new Error(
        "Invalid task timeline response: expected a progressing durable cursor and highWatermark",
      );
    }
    print({ taskId, task, timeline }, options);
    cursor = nextCursor as number;
    if (cursor >= (highWatermark as number)) break;
  }
  const terminal = ["DONE", "FAILED", "ABORTED"];
  return {
    cursor,
    terminal:
      terminal.includes(String(task.phase)) ||
      terminal.includes(String(task.status)) ||
      task.queueState === "ABORTED",
  };
};

async function watch(
  client: ExternalCliClient,
  request: Extract<Command, { kind: "watch" }>,
  options: ExternalCliOptions,
): Promise<void> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const timeout = setTimeout(
    () => controller.abort(new Error(`Task watch timed out after ${request.timeoutMs} ms`)),
    request.timeoutMs,
  );
  const invoke = (name: string, payload: Record<string, unknown>): Promise<unknown> => {
    if (controller.signal.aborted) return Promise.reject(abortReason(controller.signal));
    return abortable(client.call(name, payload, controller.signal), controller.signal);
  };
  const detach = new Error("Detached; no task cancellation sent");
  const follower =
    request.domain === "fix"
      ? createFixFollower({
          taskId: request.taskId,
          after: request.after,
          text: request.text,
          invoke,
          print: options.print,
          keys: options.attachKeys,
          detach: () => controller.abort(detach),
        })
      : undefined;
  let failures = 0;
  let lastWriteView: string | undefined;
  let cursor = request.after;
  try {
    for (;;) {
      try {
        if (request.domain === "write-status") {
          const state = (await invoke("fix.writeStatus", {
            taskId: request.taskId,
          })) as FixWriteStatus;
          if (
            state?.taskId !== request.taskId ||
            !Array.isArray(state.receipts) ||
            !Number.isSafeInteger(state.revision)
          )
            throw new Error("Invalid write status");
          const frame = JSON.stringify(state);
          if (frame !== lastWriteView) {
            options.print(frame);
            lastWriteView = frame;
          }
        } else if (follower) {
          if (await follower.poll()) return;
        } else {
          const next = await pollTask(invoke, request.taskId, cursor, options);
          if (next.terminal) return;
          cursor = next.cursor;
        }
        failures = 0;
      } catch (error) {
        if (
          controller.signal.aborted ||
          !(
            follower?.reconnect(error) ||
            (request.domain === "write-status" &&
              lastWriteView !== undefined &&
              transportDown(error))
          )
        )
          throw error;
        failures++;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await abortable(
          new Promise<void>((resolve) => {
            timer = setTimeout(
              resolve,
              failures
                ? Math.min(5000, Math.max(100, request.intervalMs) * 2 ** Math.min(5, failures - 1))
                : request.intervalMs,
            );
          }),
          controller.signal,
        );
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (error) {
    if (error !== detach) throw error;
    options.print(detach.message);
  } finally {
    follower?.close();
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function runExternalCli(
  args: string[],
  options: ExternalCliOptions,
): Promise<boolean> {
  const request = command(args, options);
  if (request === undefined) return false;
  if (request.kind === "operations") {
    print(EXTERNAL_OPERATIONS, options);
    return true;
  }
  if (options.signal?.aborted) throw abortReason(options.signal);
  // Authority comes from the host. Payload fields never become constructor grants or source.
  const client =
    options.client ?? new (await import("./external-host")).ExternalHostClient(options.home, "cli");
  if (request.kind === "watch") await watch(client, request, options);
  else if (request.kind === "chat-select")
    await selectConversation(request.taskId, (n, p) => client.call(n, p, options.signal), options.print, options.attachKeys, options.signal);
  else if (request.kind === "host") print(await client[request.action](), options);
  else {
    try {
      const result=await (options.signal ? client.call(request.name, request.payload, options.signal)
        : client.call(request.name, request.payload));
      if(request.format==="write-plan-text") options.print(renderWritePlan(result as FixWritePlan));
      else if (request.format === "chat-text") options.print(renderConversation(result as ConversationView));
      else print(result,options);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (
        request.name === "fix.writeExecute" &&
        (code === "E_CONFLICT" || code === "E_GATE_REQUIRED")
      ) {
        // Only reconcile status. Losing the read cannot turn the rejected write into a success.
        try {
          const status = await client.call(
            "fix.writeStatus",
            { taskId: request.payload.taskId },
            options.signal,
          );
          print({ error: code, status }, options);
        } catch {
          /* Preserve the original rejection. */
        }
      }
      if (
        ["fix.answer", "fix.permit", "fix.cancel"].includes(request.name) &&
        (err as { code?: string })?.code === "E_CONFLICT"
      ) {
        // Refresh for the operator without substituting newer revisions into the rejected command.
        const snapshot = await client.call(
          "fix.snapshot",
          { taskId: request.payload.taskId },
          options.signal,
        );
        print({ error: "E_CONFLICT", snapshot }, options);
      }
      throw err;
    }
  }
  return true;
}
