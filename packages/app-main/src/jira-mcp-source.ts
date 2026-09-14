import * as fs from "fs";
import * as path from "path";
import type { JiraTicket, SearchPage } from "@jira/jira-client";
import type { ToolCallRequest, ToolCallResult, ToolEntry } from "@jira/mcp-client";
import { TypedError } from "@jira/shared-ipc";
import type { IpcErrorCode } from "@jira/shared-ipc";

export interface JiraMcpConfig {
  version: 1;
  serverId: string;
}

export interface JiraTicketSource {
  search(jql: string, maxResults?: number): Promise<JiraTicket[]>;
  searchPage(jql: string, options?: { startAt?: number; maxResults?: number }): Promise<SearchPage>;
  searchNaturalLanguage(
    query: string,
    options?: { projectKey?: string; maxResults?: number },
  ): Promise<JiraTicket[]>;
  getIssue(key: string): Promise<JiraTicket>;
}

interface McpCaller {
  call(request: ToolCallRequest): Promise<ToolCallResult>;
  listTools(filter?: { serverId?: string; enabledOnly?: boolean }): ToolEntry[];
  /** 可选：真实 McpManager 用于在启动建连期间等待工具注册；测试/旧调用方可省略。 */
  listServers?(): Array<{ id: string; state: string }>;
  setToolEnabled?(qualifiedName: string, enabled: boolean): void;
}

const REQUIRED_MESSAGE = "必须先在设置 > Jira MCP 完成配置";
const MCP_TOOL_READY_TIMEOUT_MS = 5_000;
const MCP_TOOL_READY_POLL_MS = 50;
const MCP_STARTUP_STATES = new Set(["IDLE", "SPAWNING", "CONNECTING", "INITIALIZING", "RECONNECTING"]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requiredError(): TypedError {
  return new TypedError("E_VALIDATION", REQUIRED_MESSAGE);
}

function validateConfig(value: unknown): JiraMcpConfig {
  const config = value as Partial<JiraMcpConfig> | null;
  if (
    !config ||
    config.version !== 1 ||
    typeof config.serverId !== "string" ||
    !config.serverId.trim()
  ) {
    throw requiredError();
  }
  return {
    version: 1,
    serverId: config.serverId.trim(),
  };
}

export class JiraMcpConfigStore {
  constructor(private readonly file: string) {}

  load(): JiraMcpConfig | null {
    if (!fs.existsSync(this.file)) return null;
    try {
      return validateConfig(JSON.parse(fs.readFileSync(this.file, "utf8")));
    } catch {
      return null;
    }
  }

  save(config: unknown): JiraMcpConfig {
    const valid = validateConfig(config);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(valid, null, 2) + "\n", "utf8");
    fs.renameSync(temporary, this.file);
    return valid;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  if (typeof value === "string") return value;
  const item = object(value);
  for (const key of ["displayName", "name", "value", "key"]) {
    if (typeof item?.[key] === "string") return item[key] as string;
  }
  return null;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(text).filter((item): item is string => item !== null);
}

function description(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function unwrap(value: unknown): unknown {
  let current = value;
  if (typeof current === "string") {
    try {
      current = JSON.parse(current) as unknown;
    } catch {
      throw new TypedError("E_SERVER", "Jira MCP 返回的不是有效 JSON");
    }
  }
  for (const key of ["data", "result"]) {
    const record = object(current);
    if (record && record[key] !== undefined) current = record[key];
  }
  return current;
}

export function mapJiraMcpTicket(value: unknown): JiraTicket {
  const issue = object(value);
  if (!issue) throw new TypedError("E_SERVER", "Jira MCP 返回了无效工单");
  const fields = object(issue.fields) ?? issue;
  const key = text(issue.key) ?? text(fields.key);
  const title =
    text(issue.title) ?? text(issue.summary) ?? text(fields.summary) ?? text(fields.title);
  if (!key || !title) throw new TypedError("E_SERVER", "Jira MCP 工单缺少 key 或 summary");
  const project = text(fields.project) ?? text(issue.project);
  const self = text(issue.self) ?? text(issue.url) ?? "";
  return {
    key,
    title,
    type: text(fields.issuetype) ?? text(fields.type) ?? text(issue.type),
    status: text(fields.status) ?? text(issue.status),
    priority: text(fields.priority) ?? text(issue.priority),
    assignee: text(fields.assignee) ?? text(issue.assignee),
    reporter: text(fields.reporter) ?? text(issue.reporter),
    project,
    components: strings(fields.components ?? issue.components),
    labels: strings(fields.labels ?? issue.labels),
    fixVersions: strings(fields.fixVersions ?? issue.fixVersions),
    affectsVersions: strings(fields.versions ?? fields.affectsVersions ?? issue.affectsVersions),
    descriptionMd: description(fields.description ?? issue.descriptionMd ?? issue.description),
    environment: text(fields.environment) ?? text(issue.environment),
    url: self,
    createdAt: text(fields.created) ?? text(issue.createdAt),
    updatedAt: text(fields.updated) ?? text(issue.updatedAt) ?? new Date(0).toISOString(),
  };
}

function issueArray(value: unknown): unknown[] {
  const unwrapped = unwrap(value);
  if (Array.isArray(unwrapped)) return unwrapped;
  const record = object(unwrapped);
  for (const key of ["issues", "values", "results"]) {
    if (Array.isArray(record?.[key])) return record[key] as unknown[];
  }
  throw new TypedError("E_SERVER", "Jira MCP 搜索结果缺少 issues 数组");
}

type JiraToolKind = "search" | "naturalLanguageSearch" | "get";

const SEARCH_TOOL_NAMES = new Set([
  "searchjira",
  "searchissues",
  "searchjiraissues",
  "searchjiraissuesusingjql",
  "jirasearch",
  "jirasearchissues",
  "jirasearchusingjql",
]);

const NATURAL_LANGUAGE_SEARCH_TOOL_NAMES = new Set([
  "searchjiranaturallanguage",
  "searchissuesnaturallanguage",
  "searchissueswithnaturallanguage",
  "jirasearchnaturallanguage",
  "jiranaturallanguagesearch",
  "naturallanguagesearch",
  "nlsearch",
  "askjira",
]);

const GET_TOOL_NAMES = new Set([
  "getissue",
  "getjiraissue",
  "jiragetissue",
  "getissuebykey",
  "getjiraissuebykey",
]);

const SEARCH_QUERY_PROPERTIES = ["jql", "jqlQuery", "jql_query", "query"];
const NATURAL_LANGUAGE_QUERY_PROPERTIES = [
  "query",
  "naturalLanguageQuery",
  "natural_language_query",
  "prompt",
  "question",
  "text",
];
const SEARCH_START_PROPERTIES = ["startAt", "start_at", "offset"];
const SEARCH_LIMIT_PROPERTIES = ["maxResults", "max_results", "limit", "pageSize", "page_size"];
const PROJECT_KEY_PROPERTIES = ["projectKey", "project_key", "project", "projectId", "project_id"];
const ISSUE_KEY_PROPERTIES = ["issueKey", "issue_key", "key", "issueIdOrKey", "issue_id_or_key"];

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function schemaProperties(tool: ToolEntry): Record<string, unknown> | null {
  return object(object(tool.inputSchema)?.properties);
}

function propertyName(
  properties: Record<string, unknown> | null,
  candidates: string[],
): string | null {
  if (!properties) return null;
  const entries = Object.keys(properties);
  for (const candidate of candidates) {
    const match = entries.find((name) => normalized(name) === normalized(candidate));
    if (match) return match;
  }
  return null;
}

function scoreTool(tool: ToolEntry, kind: JiraToolKind): number {
  const name = normalized(tool.tool);
  const details = normalized(`${tool.tool} ${tool.description ?? ""}`);
  const properties = schemaProperties(tool);
  if (kind === "search") {
    let score = SEARCH_TOOL_NAMES.has(name) ? 1000 : 0;
    if (propertyName(properties, SEARCH_QUERY_PROPERTIES)) score += 300;
    if (details.includes("jql")) score += 160;
    if (details.includes("search") || details.includes("query") || details.includes("lookup"))
      score += 120;
    if (details.includes("jira")) score += 50;
    if (details.includes("issue")) score += 50;
    if (/create|update|delete|transition|comment|assign/.test(name)) score -= 500;
    return score;
  }
  if (kind === "naturalLanguageSearch") {
    // 必须有明确的自然语言语义证据：命中已知名单，或名称/描述里出现自然语言检索字样。
    // 只有 query/text 这类通用参数名不足以判定——否则会误选 jira_search_project_components
    // 一类结构化工具，调用时被服务端 Schema 以 project_key 必填驳回。
    const nlEvidence =
      NATURAL_LANGUAGE_SEARCH_TOOL_NAMES.has(name) ||
      details.includes("naturallanguage") ||
      details.includes("nlquery") ||
      details.includes("nlsearch") ||
      details.includes("semantic");
    if (!nlEvidence) return 0;
    let score = NATURAL_LANGUAGE_SEARCH_TOOL_NAMES.has(name) ? 1000 : 500;
    if (propertyName(properties, NATURAL_LANGUAGE_QUERY_PROPERTIES)) score += 200;
    if (details.includes("search") || details.includes("query") || details.includes("ask"))
      score += 120;
    if (details.includes("jira")) score += 50;
    if (details.includes("issue")) score += 50;
    if (details.includes("jql")) score -= 600;
    if (/create|update|delete|transition|comment|assign/.test(name)) score -= 500;
    return score;
  }
  let score = GET_TOOL_NAMES.has(name) ? 1000 : 0;
  if (propertyName(properties, ISSUE_KEY_PROPERTIES)) score += 300;
  if (details.includes("get") || details.includes("fetch") || details.includes("read"))
    score += 150;
  if (details.includes("issue")) score += 50;
  if (details.includes("jira")) score += 30;
  if (/create|update|delete|transition|comment|assign|search/.test(name)) score -= 500;
  return score;
}

function toolLabel(kind: JiraToolKind): string {
  if (kind === "search") return "工单搜索";
  if (kind === "naturalLanguageSearch") return "自然语言工单搜索";
  return "单条工单读取";
}

function findTool(tools: ToolEntry[], kind: JiraToolKind): ToolEntry | null {
  const ranked = tools
    .map((tool) => ({ tool, score: scoreTool(tool, kind) }))
    .filter((candidate) => candidate.score >= 200)
    .sort(
      (left, right) => right.score - left.score || left.tool.tool.localeCompare(right.tool.tool),
    );
  return ranked[0]?.tool ?? null;
}

function availableToolNames(tools: ToolEntry[]): string {
  return tools.length === 0
    ? "无"
    : tools
        .slice(0, 8)
        .map((tool) => tool.tool)
        .join(", ");
}

function toolNotFound(kind: JiraToolKind, tools: ToolEntry[]): TypedError {
  return new TypedError(
    "E_VALIDATION",
    `Jira MCP 服务器未提供可识别的${toolLabel(kind)}工具；请确认服务器为 READY 且已暴露 Jira 工单工具。当前工具: ${availableToolNames(tools)}`,
  );
}

function buildSearchArgs(
  tool: ToolEntry,
  jql: string,
  startAt: number,
  maxResults: number,
): Record<string, unknown> {
  const properties = schemaProperties(tool);
  if (!properties || Object.keys(properties).length === 0) return { jql, startAt, maxResults };
  const query = propertyName(properties, SEARCH_QUERY_PROPERTIES);
  if (!query) {
    throw new TypedError(
      "E_VALIDATION",
      `Jira MCP 搜索工具 ${tool.tool} 的输入 Schema 不支持 JQL/query 参数`,
    );
  }
  const args: Record<string, unknown> = { [query]: jql };
  const start = propertyName(properties, SEARCH_START_PROPERTIES);
  const limit = propertyName(properties, SEARCH_LIMIT_PROPERTIES);
  if (start) args[start] = startAt;
  if (limit) args[limit] = maxResults;
  return args;
}

function buildNaturalLanguageSearchArgs(
  tool: ToolEntry,
  query: string,
  projectKey: string | undefined,
  maxResults: number,
): Record<string, unknown> {
  const properties = schemaProperties(tool);
  if (!properties || Object.keys(properties).length === 0) {
    return { query, ...(projectKey ? { projectKey } : {}), maxResults };
  }
  const queryProperty = propertyName(properties, NATURAL_LANGUAGE_QUERY_PROPERTIES);
  if (!queryProperty) {
    throw new TypedError(
      "E_VALIDATION",
      `Jira MCP 自然语言搜索工具 ${tool.tool} 的输入 Schema 不支持 query/prompt/text 参数`,
    );
  }
  const args: Record<string, unknown> = { [queryProperty]: query };
  // 模块（项目）范围一律可选：Schema 即使把项目字段标为 required，也只在调用方提供时透传，
  // 由 Jira MCP 自行决定如何处理缺省范围，避免自然语言查询被本地校验拦截。
  const projectProperty = propertyName(properties, PROJECT_KEY_PROPERTIES);
  if (projectProperty && projectKey) {
    args[projectProperty] = projectKey;
  }
  const limit = propertyName(properties, SEARCH_LIMIT_PROPERTIES);
  if (limit) args[limit] = maxResults;
  return args;
}

/**
 * 降级路径的自然语言意图规则：把常见中文/英文说法映射为真实 JQL 子句。
 * 命中的片段会从原文里移除，剩余文本才走 text ~ 全文匹配——否则
 * "我名下未解决的单" 会被整句当关键词，检索到的不是当前用户的工单。
 */
const NL_INTENT_RULES: Array<{ pattern: RegExp; clauses: string[] }> = [
  // 负责人 / 报告人。复合说法（既指人又指状态）排在前面，先吃掉整段再落到通用词。
  {
    pattern: /等待我处理|我要处理|我的待办|我的待处理|我还没有完成|我还没完成|我未完成/gi,
    clauses: ["assignee = currentUser()", "statusCategory != Done"],
  },
  {
    pattern:
      /我名下|我(?:当前|目前|现在)?负责|分配给我|指派给我|归我|我的单|我的工单|assigned to me|my (issues|tickets)/gi,
    clauses: ["assignee = currentUser()"],
  },
  // 前瞻只吃掉"我的"，把后面的对象词留给类型规则；否则"我的 Bug"被整段吞掉，类型子句就丢了。
  {
    pattern: /我的(?=\s*(?:bug|缺陷|任务|工作|jira|问题|单|工单|story|需求))/gi,
    clauses: ["assignee = currentUser()"],
  },
  {
    pattern: /我报的|我提的|我创建的|我提交的|reported by me/gi,
    clauses: ["reporter = currentUser()"],
  },
  // 解决状态
  {
    pattern: /未解决|没解决|未修复|待解决|未关闭|没关闭|unresolved|not resolved/gi,
    clauses: ["resolution = Unresolved"],
  },
  { pattern: /已解决|已修复|已关闭|resolved|closed/gi, clauses: ["resolution != Unresolved"] },
  // 工作流状态：不硬编码具体状态名（各项目命名不同），统一用状态分类表达"未完成"。
  {
    pattern: /未完成|没完成|待办|进行中|未开始|not done|in progress|todo/gi,
    clauses: ["statusCategory != Done"],
  },
  // 迭代
  {
    pattern: /当前\s*sprint|本次迭代|这个迭代|当前迭代|本迭代|current sprint|this sprint/gi,
    clauses: ["sprint in openSprints()"],
  },
  // 优先级
  { pattern: /最高优先级|highest priority/gi, clauses: ["priority = Highest"] },
  { pattern: /高优先级|高优|high priority/gi, clauses: ["priority in (Highest, High)"] },
  { pattern: /低优先级|低优|low priority/gi, clauses: ["priority in (Low, Lowest)"] },
  // 类型：缺陷在不同 Jira 站点可能叫 Bug 或 Defect，用集合覆盖两种命名。
  { pattern: /缺陷|bug单|bugs?|defects?/gi, clauses: ["issuetype in (Bug, Defect)"] },
  { pattern: /需求单|story单|需求|stories|story/gi, clauses: ["issuetype = Story"] },
  // 时间窗（按更新时间）。具名周期排在 "最近 N 天" 之前，避免被通用规则截胡。
  { pattern: /最近一周|近一周|过去一周|last week|past week/gi, clauses: ["updated >= -7d"] },
  { pattern: /最近两周|近两周|过去两周|last two weeks/gi, clauses: ["updated >= -14d"] },
  { pattern: /最近一个月|近一个月|过去一个月|last month/gi, clauses: ["updated >= -30d"] },
  { pattern: /今天|today/gi, clauses: ["updated >= startOfDay()"] },
  { pattern: /本周|这周|this week/gi, clauses: ["updated >= startOfWeek()"] },
  { pattern: /本月|这个月|this month/gi, clauses: ["updated >= startOfMonth()"] },
  {
    pattern: /最近\s*(\d+)\s*天|过去\s*(\d+)\s*天|last\s+(\d+)\s+days/gi,
    clauses: ["updated >= -{{n}}d"],
  },
];

/** 去掉意图片段后剩下的都是这类无检索价值的填充词，不应进入 text ~ 匹配。 */
const NL_FILLER_CJK =
  /查询|查找|搜索|查看|列出|帮我|告诉我|看看|请|所有|全部|一下|哪些|有没有|任务|变化|更新|情况|进展|的|地|得|以及|和|与|及|还有|单子|单据|工单|问题|列表/g;

/**
 * 英文填充词必须带单词边界：不加 \b 会切进正常单词——"performance" 含 "for"、
 * "member" 含 "me"、"stability" 含 "list"，检索关键词会被悄悄截断。
 */
const NL_FILLER_ASCII =
  /\b(?:jira|show|find|search|list|give|please|me|all|any|some|the|my|of|to|from|for|in|on|and|that|are|is|which|everything|anything|updated|changed|related|assigned|issues?|tickets?)\b/gi;

function extractNaturalLanguageIntent(query: string): { clauses: string[]; text: string } {
  let rest = query;
  const clauses: string[] = [];
  for (const rule of NL_INTENT_RULES) {
    // 每条规则单独 exec，命中后把片段从 rest 中移除，避免同一段文字被重复解释。
    const matches = [...rest.matchAll(rule.pattern)];
    if (matches.length === 0) continue;
    const days = matches[0].slice(1).find((group) => typeof group === "string" && group);
    for (const template of rule.clauses) {
      // {{n}} 只有拿到捕获到的天数才能成句，否则跳过该子句。
      const clause = template.includes("{{n}}")
        ? days
          ? template.replace("{{n}}", days)
          : null
        : template;
      if (clause && !clauses.includes(clause)) clauses.push(clause);
    }
    rest = rest.replace(rule.pattern, " ");
  }
  const text = rest
    .replace(NL_FILLER_CJK, " ")
    .replace(NL_FILLER_ASCII, " ")
    .replace(/["\\~()]/g, " ")
    .replace(/[,，。;；:：!！?？、]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { clauses, text };
}

/**
 * 服务器未暴露自然语言检索工具时的降级 JQL：先按规则抽取可映射的意图子句，
 * 剩余文本再做全文匹配。规则未覆盖的表达仍退化为纯 text ~ 检索。
 */
function naturalLanguageFallbackJql(query: string, projectKey: string | undefined): string {
  const { clauses, text } = extractNaturalLanguageIntent(query);
  const parts = [...clauses];
  // 单字残留（如"单""个"）没有检索价值，只有 2 字以上才值得做全文匹配。
  if (text.length >= 2) parts.push(`text ~ "${text}"`);
  if (projectKey) parts.unshift(`project = "${quoteJql(projectKey)}"`);
  if (parts.length === 0) {
    // 整句都是填充词时无法构造有意义的条件，保留原文做全文匹配。
    const raw = query
      .replace(/["\\~()]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    parts.push(`text ~ "${raw}"`);
  }
  return `${parts.join(" AND ")} ORDER BY updated DESC`;
}

function buildGetIssueArgs(tool: ToolEntry, key: string): Record<string, unknown> {
  const properties = schemaProperties(tool);
  if (!properties || Object.keys(properties).length === 0) return { issueKey: key };
  const issueKey = propertyName(properties, ISSUE_KEY_PROPERTIES);
  if (!issueKey) {
    throw new TypedError(
      "E_VALIDATION",
      `Jira MCP 单条工单工具 ${tool.tool} 的输入 Schema 不支持 issueKey/key 参数`,
    );
  }
  return { [issueKey]: key };
}

function quoteJql(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export class JiraMcpTicketSource implements JiraTicketSource {
  constructor(
    private readonly store: JiraMcpConfigStore,
    private readonly caller: McpCaller,
  ) {}

  private config(): JiraMcpConfig {
    const config = this.store.load();
    if (!config) throw requiredError();
    return config;
  }

  /**
   * 恢复持久化任务会与 MCP 建连并发执行。仅在所选服务器明确处于启动/重连状态且
   * 工具注册表为空时短暂等待，避免把启动窗口误判成“服务器未暴露 Jira 工具”。
   */
  private async tools(serverId: string): Promise<ToolEntry[]> {
    let tools = this.caller.listTools({ serverId });
    if (tools.length > 0) return tools;

    const listServers = this.caller.listServers;
    if (!listServers) return tools;
    const state = () => listServers().find((server) => server.id === serverId)?.state;
    if (!MCP_STARTUP_STATES.has(state() ?? "")) return tools;

    const deadline = Date.now() + MCP_TOOL_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await delay(MCP_TOOL_READY_POLL_MS);
      tools = this.caller.listTools({ serverId });
      if (tools.length > 0) return tools;
      if (!MCP_STARTUP_STATES.has(state() ?? "")) return tools;
    }
    return tools;
  }

  private enableTool(tool: ToolEntry): void {
    if (!tool.enabled) this.caller.setToolEnabled?.(tool.qualifiedName, true);
  }

  private async resolveTool(
    serverId: string,
    kind: JiraToolKind,
  ): Promise<{ tool: ToolEntry; tools: ToolEntry[] }> {
    const tools = await this.tools(serverId);
    const tool = findTool(tools, kind);
    if (!tool) throw toolNotFound(kind, tools);
    return { tool, tools };
  }

  private async invoke(serverId: string, tool: string, args: unknown): Promise<unknown> {
    const result = await this.caller.call({ serverId, tool, args });
    if (!result.ok) {
      throw new TypedError(
        (result.error?.code as IpcErrorCode | undefined) ?? "E_SERVER",
        `Jira MCP 调用失败: ${result.error?.message ?? tool}`,
      );
    }
    return result.data;
  }

  async search(jql: string, maxResults = 50): Promise<JiraTicket[]> {
    return (await this.searchPage(jql, { startAt: 0, maxResults })).issues;
  }

  async searchNaturalLanguage(
    query: string,
    options: { projectKey?: string; maxResults?: number } = {},
  ): Promise<JiraTicket[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) throw new TypedError("E_VALIDATION", "自然语言查询不能为空");
    const projectKey = options.projectKey?.trim() || undefined;
    const maxResults = options.maxResults ?? 50;
    const config = this.config();
    const tools = await this.tools(config.serverId);
    const tool = findTool(tools, "naturalLanguageSearch");
    if (!tool) {
      // 服务器只提供 JQL 搜索时降级为全文匹配，而不是直接失败或误用结构化工具。
      if (!findTool(tools, "search")) throw toolNotFound("naturalLanguageSearch", tools);
      const page = await this.searchPage(naturalLanguageFallbackJql(normalizedQuery, projectKey), {
        startAt: 0,
        maxResults,
      });
      return page.issues;
    }
    this.enableTool(tool);
    const raw = await this.invoke(
      config.serverId,
      tool.tool,
      buildNaturalLanguageSearchArgs(tool, normalizedQuery, projectKey, maxResults),
    );
    return issueArray(raw).map(mapJiraMcpTicket);
  }

  async searchPage(
    jql: string,
    options: { startAt?: number; maxResults?: number } = {},
  ): Promise<SearchPage> {
    const config = this.config();
    const startAt = options.startAt ?? 0;
    const maxResults = options.maxResults ?? 50;
    const { tool } = await this.resolveTool(config.serverId, "search");
    this.enableTool(tool);
    const raw = await this.invoke(
      config.serverId,
      tool.tool,
      buildSearchArgs(tool, jql, startAt, maxResults),
    );
    const unwrapped = unwrap(raw);
    const record = object(unwrapped);
    const issues = issueArray(unwrapped).map(mapJiraMcpTicket);
    const returnedStart = typeof record?.startAt === "number" ? record.startAt : startAt;
    const hasTotal = typeof record?.total === "number";
    const total = hasTotal ? (record.total as number) : returnedStart + issues.length;
    const isLast =
      typeof record?.isLast === "boolean"
        ? record.isLast
        : issues.length === 0 ||
          (hasTotal ? returnedStart + issues.length >= total : issues.length < maxResults);
    return { issues, startAt: returnedStart, total, isLast };
  }

  async getIssue(key: string): Promise<JiraTicket> {
    const config = this.config();
    const tools = await this.tools(config.serverId);
    const tool = findTool(tools, "get");
    if (!tool) {
      const page = await this.searchPage(`key = "${quoteJql(key)}"`, { startAt: 0, maxResults: 2 });
      const issue = page.issues.find((item) => item.key === key) ?? page.issues[0];
      if (!issue) throw new TypedError("E_NOT_FOUND", `Jira MCP 未找到工单: ${key}`);
      return issue;
    }
    this.enableTool(tool);
    const raw = await this.invoke(config.serverId, tool.tool, buildGetIssueArgs(tool, key));
    const unwrapped = unwrap(raw);
    const record = object(unwrapped);
    return mapJiraMcpTicket(record?.issue ?? unwrapped);
  }
}

export const JIRA_MCP_REQUIRED_MESSAGE = REQUIRED_MESSAGE;
