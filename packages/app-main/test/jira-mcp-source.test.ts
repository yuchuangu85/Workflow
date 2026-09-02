import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import {
  JiraMcpConfigStore,
  JiraMcpTicketSource,
  JIRA_MCP_REQUIRED_MESSAGE,
} from "../src/jira-mcp-source";

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-jira-mcp-"));
  const store = new JiraMcpConfigStore(path.join(dir, "jira-mcp.json"));
  return { dir, store };
}

describe("Jira MCP 独立必填配置", () => {
  it("未配置时拒绝工单数据调用", async () => {
    const { store } = setup();
    const source = new JiraMcpTicketSource(store, { call: vi.fn(), listTools: vi.fn(() => []) });
    await expect(source.search("project=MX")).rejects.toThrow(JIRA_MCP_REQUIRED_MESSAGE);
  });

  it("原子保存并加载仅包含服务器的独立配置", () => {
    const { dir, store } = setup();
    const config = store.save({
      version: 1,
      serverId: "jira-prod",
    });
    expect(config).toEqual({ version: 1, serverId: "jira-prod" });
    expect(store.load()).toEqual({ version: 1, serverId: "jira-prod" });
    expect(fs.readdirSync(dir)).toEqual(["jira-mcp.json"]);
  });

  it("从所选服务器自动发现搜索工具并兼容 Jira REST 形状", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: JSON.stringify({
        issues: [
          {
            key: "MX-1",
            self: "https://jira/issue/MX-1",
            fields: {
              summary: "启动崩溃",
              issuetype: { name: "Bug" },
              status: { name: "Open" },
              project: { key: "MX" },
              labels: ["crash"],
              updated: "2026-08-24T00:00:00.000Z",
            },
          },
        ],
        startAt: 0,
        total: 1,
      }),
      serverId: "jira-prod",
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const setToolEnabled = vi.fn();
    const listTools = vi.fn(() => [
      {
        serverId: "jira-prod",
        tool: "searchJiraIssuesUsingJql",
        qualifiedName: "jira.searchJiraIssuesUsingJql",
        enabled: false,
        source: "mcp" as const,
        inputSchema: {
          type: "object",
          properties: {
            jql: { type: "string" },
            startAt: { type: "number" },
            maxResults: { type: "number" },
          },
        },
      },
    ]);
    const source = new JiraMcpTicketSource(store, { call, listTools, setToolEnabled });
    const page = await source.searchPage("project=MX", { startAt: 0, maxResults: 20 });
    expect(page.issues[0]).toMatchObject({ key: "MX-1", title: "启动崩溃", type: "Bug" });
    expect(page.isLast).toBe(true);
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "searchJiraIssuesUsingJql",
      args: { jql: "project=MX", startAt: 0, maxResults: 20 },
    });
    expect(listTools).toHaveBeenCalledWith({ serverId: "jira-prod" });
    expect(setToolEnabled).toHaveBeenCalledWith("jira.searchJiraIssuesUsingJql", true);
  });

  it("根据搜索工具 Schema 自动适配参数名", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issues: [] },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "jira_search",
          qualifiedName: "jira.jira_search",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              query: { type: "string" },
              offset: { type: "number" },
              limit: { type: "number" },
            },
          },
        },
      ],
    });
    await source.searchPage("project=MX", { startAt: 10, maxResults: 25 });
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "jira_search",
      args: { query: "project=MX", offset: 10, limit: 25 },
    });
  });

  it("根据自然语言搜索工具 Schema 直接传递原始查询", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issues: [{ key: "MX-3", summary: "登录超时", status: "Open" }] },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "search_issues_natural_language",
          qualifiedName: "jira.search_issues_natural_language",
          description: "Search Jira issues with natural language",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            properties: { prompt: { type: "string" }, limit: { type: "number" } },
          },
        },
      ],
    });

    await expect(
      source.searchNaturalLanguage("本周高优先级登录问题", { maxResults: 20 }),
    ).resolves.toMatchObject([{ key: "MX-3", title: "登录超时" }]);
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "search_issues_natural_language",
      args: { prompt: "本周高优先级登录问题", limit: 20 },
    });
  });

  it("模块名称可选：提供时透传 project_key，缺省时不本地拦截", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issues: [] },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "search_issues_natural_language",
          qualifiedName: "jira.search_issues_natural_language",
          description: "Search Jira issues with natural language",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            required: ["query", "project_key"],
            properties: {
              query: { type: "string" },
              project_key: { type: "string" },
              limit: { type: "number" },
            },
          },
        },
      ],
    });

    await source.searchNaturalLanguage("查询登录问题", { projectKey: "MX", maxResults: 20 });
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "search_issues_natural_language",
      args: { query: "查询登录问题", project_key: "MX", limit: 20 },
    });

    // 模块为可选：Schema 把 project_key 标为 required 时也不再本地拦截，直接省略该参数调用。
    call.mockClear();
    await source.searchNaturalLanguage("查询登录问题", { maxResults: 20 });
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "search_issues_natural_language",
      args: { query: "查询登录问题", limit: 20 },
    });
  });

  it("未暴露自然语言工具但有 JQL 搜索时降级为 JQL 检索", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issues: [{ key: "MX-5", summary: "登录超时", status: "Open" }] },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "jira_search",
          qualifiedName: "jira.jira_search",
          description: "Search Jira issues using JQL",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            required: ["jql"],
            properties: { jql: { type: "string" }, limit: { type: "number" } },
          },
        },
      ],
    });

    await expect(
      source.searchNaturalLanguage("本周我负责的登录问题", { maxResults: 20 }),
    ).resolves.toMatchObject([{ key: "MX-5", title: "登录超时" }]);
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "jira_search",
      args: {
        jql: 'assignee = currentUser() AND updated >= startOfWeek() AND text ~ "登录" ORDER BY updated DESC',
        limit: 20,
      },
    });
  });

  it("降级时把自然语言意图翻译为 JQL 子句而不是整句全文匹配", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issues: [] },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const jiraSearchOnly = [
      {
        serverId: "jira-prod",
        tool: "jira_search",
        qualifiedName: "jira.jira_search",
        description: "Search Jira issues using JQL",
        enabled: true,
        source: "mcp" as const,
        inputSchema: {
          type: "object",
          required: ["jql"],
          properties: { jql: { type: "string" }, limit: { type: "number" } },
        },
      },
    ];
    const source = new JiraMcpTicketSource(store, { call, listTools: () => jiraSearchOnly });

    const jqlOf = (index: number): string =>
      (call.mock.calls[index][0] as { args: { jql: string } }).args.jql;

    await source.searchNaturalLanguage("查询 我名下 未解决 的jira单");
    expect(jqlOf(0)).toBe(
      "assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC",
    );

    await source.searchNaturalLanguage("我报的本周高优先级缺陷");
    expect(jqlOf(1)).toBe(
      "reporter = currentUser() AND priority in (Highest, High) AND issuetype in (Bug, Defect) AND updated >= startOfWeek() ORDER BY updated DESC",
    );

    await source.searchNaturalLanguage("最近7天我名下的登录失败问题");
    expect(jqlOf(2)).toBe(
      'assignee = currentUser() AND updated >= -7d AND text ~ "登录失败" ORDER BY updated DESC',
    );

    // 规则未覆盖的表达仍退化为全文匹配，不会构造出空条件。
    await source.searchNaturalLanguage("蓝牙配对闪退");
    expect(jqlOf(3)).toBe('text ~ "蓝牙配对闪退" ORDER BY updated DESC');

    // 英文填充词按单词边界剔除：不能把 performance 里的 "for" 之类切掉。
    await source.searchNaturalLanguage("performance defects assigned to me");
    expect(jqlOf(4)).toBe(
      'assignee = currentUser() AND issuetype in (Bug, Defect) AND text ~ "performance" ORDER BY updated DESC',
    );
  });

  it("提示词模板逐条生成预期 JQL", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issues: [] },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "jira_search",
          qualifiedName: "jira.jira_search",
          description: "Search Jira issues using JQL",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            required: ["jql"],
            properties: { jql: { type: "string" }, limit: { type: "number" } },
          },
        },
      ],
    });

    // 面板里的每条模板都必须落到真实 JQL 子句，否则点了只会做整句全文匹配。
    const cases: Array<[string, string]> = [
      ["查询我当前负责的所有 Jira 任务", "assignee = currentUser()"],
      ["查看我还没有完成的 Jira", "assignee = currentUser() AND statusCategory != Done"],
      ["有哪些任务等待我处理", "assignee = currentUser() AND statusCategory != Done"],
      ["列出分配给我的所有任务", "assignee = currentUser()"],
      ["查询我名下未解决的 Jira", "assignee = currentUser() AND resolution = Unresolved"],
      [
        "查询我名下高优先级未完成的任务",
        "assignee = currentUser() AND statusCategory != Done AND priority in (Highest, High)",
      ],
      ["查询我名下最高优先级的问题", "assignee = currentUser() AND priority = Highest"],
      ["查询我的 Bug", "assignee = currentUser() AND issuetype in (Bug, Defect)"],
      [
        "查询我名下未完成的缺陷",
        "assignee = currentUser() AND statusCategory != Done AND issuetype in (Bug, Defect)",
      ],
      ["查找和 Launcher 崩溃相关的问题", 'text ~ "Launcher 崩溃相关"'],
      ["查询 ANR 相关 Jira", 'text ~ "ANR 相关"'],
      ["查找性能优化相关 Bug", 'issuetype in (Bug, Defect) AND text ~ "性能优化相关"'],
      ["查看最近一周有变化的 Jira", "updated >= -7d"],
      ["最近两周我负责的 Jira", "assignee = currentUser() AND updated >= -14d"],
      ["今天有哪些 Jira 更新", "updated >= startOfDay()"],
      ["最近 30 天我名下的问题", "assignee = currentUser() AND updated >= -30d"],
      ["查看当前 Sprint 的任务", "sprint in openSprints()"],
      ["当前迭代我负责的任务", "assignee = currentUser() AND sprint in openSprints()"],
      [
        "当前 Sprint 我还没有完成的任务",
        "assignee = currentUser() AND statusCategory != Done AND sprint in openSprints()",
      ],
      ["查找和 Launcher 相关的问题", 'text ~ "Launcher 相关"'],
      ["查询 Launcher 崩溃相关的缺陷", 'issuetype in (Bug, Defect) AND text ~ "Launcher 崩溃相关"'],
      ["最近一周 Launcher 相关的更新", 'updated >= -7d AND text ~ "Launcher 相关"'],
      [
        "查询最近两周我负责的 Launcher 性能相关 Jira",
        'assignee = currentUser() AND updated >= -14d AND text ~ "Launcher 性能相关"',
      ],
    ];

    for (const [index, [prompt, expected]] of cases.entries()) {
      await source.searchNaturalLanguage(prompt);
      const args = call.mock.calls[index][0] as { args: { jql: string } };
      expect(args.args.jql, prompt).toBe(`${expected} ORDER BY updated DESC`);
    }
  });

  it("不把要求 project_key 的结构化工具误判为自然语言工具", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issues: [] },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "jira_search",
          qualifiedName: "jira.jira_search",
          description: "Search Jira issues using JQL",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            required: ["jql"],
            properties: { jql: { type: "string" } },
          },
        },
        {
          serverId: "jira-prod",
          tool: "jira_search_project_components",
          qualifiedName: "jira.jira_search_project_components",
          description: "Search project components by query",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            required: ["project_key", "query"],
            properties: { project_key: { type: "string" }, query: { type: "string" } },
          },
        },
      ],
    });

    await source.searchNaturalLanguage("登录失败");
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].tool).toBe("jira_search");
  });

  it("完全没有搜索工具时返回可操作错误", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const source = new JiraMcpTicketSource(store, {
      call: vi.fn(),
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "jira_add_comment",
          qualifiedName: "jira.jira_add_comment",
          enabled: true,
          source: "mcp" as const,
          inputSchema: { type: "object", properties: { issue_key: { type: "string" } } },
        },
      ],
    });

    await expect(source.searchNaturalLanguage("查询登录问题")).rejects.toThrow(/自然语言工单搜索/);
  });

  it("MCP 建连期间等待工具注册后再拉取单条工单", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    let toolsReady = false;
    const call = vi.fn(async () => ({
      ok: true,
      data: { issue: { key: "MX-2", summary: "登录失败", status: "Open" } },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const listTools = vi.fn(() =>
      toolsReady
        ? [
            {
              serverId: "jira-prod",
              tool: "jira_get_issue",
              qualifiedName: "jira.jira_get_issue",
              enabled: true,
              source: "mcp" as const,
              inputSchema: {
                type: "object",
                properties: { issue_key: { type: "string" } },
              },
            },
          ]
        : [],
    );
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools,
      listServers: () => {
        if (!toolsReady) {
          toolsReady = true;
          return [{ id: "jira-prod", state: "CONNECTING" }];
        }
        return [{ id: "jira-prod", state: "READY" }];
      },
    });

    await expect(source.getIssue("MX-2")).resolves.toMatchObject({
      key: "MX-2",
      title: "登录失败",
    });
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "jira_get_issue",
      args: { issue_key: "MX-2" },
    });
  });

  it("自动发现单条工单工具并适配 issue_key 参数", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const call = vi.fn(async () => ({
      ok: true,
      data: { issue: { key: "MX-2", summary: "登录失败", status: "Open" } },
      latencyMs: 1,
      fallbackUsed: [],
    }));
    const source = new JiraMcpTicketSource(store, {
      call,
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "jira_get_issue",
          qualifiedName: "jira.jira_get_issue",
          enabled: true,
          source: "mcp" as const,
          inputSchema: {
            type: "object",
            properties: { issue_key: { type: "string" } },
          },
        },
      ],
    });
    expect(await source.getIssue("MX-2")).toMatchObject({ key: "MX-2", title: "登录失败" });
    expect(call).toHaveBeenCalledWith({
      serverId: "jira-prod",
      tool: "jira_get_issue",
      args: { issue_key: "MX-2" },
    });
  });

  it("服务器未暴露可识别工具时返回可操作错误", async () => {
    const { store } = setup();
    store.save({ version: 1, serverId: "jira-prod" });
    const source = new JiraMcpTicketSource(store, {
      call: vi.fn(),
      listTools: () => [
        {
          serverId: "jira-prod",
          tool: "create_issue",
          qualifiedName: "jira.create_issue",
          enabled: true,
          source: "mcp" as const,
        },
      ],
    });
    await expect(source.search("project=MX")).rejects.toThrow(
      /未提供可识别的工单搜索工具.*create_issue/,
    );
  });
});
