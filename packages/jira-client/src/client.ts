// Jira REST 客户端（docs/rest-api-endpoints.md §2 端点落地，MCP 通道的能力兜底）。
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type {
  CloneIssueOverrides,
  CreateIssueInput,
  CreateMeta,
  JiraAttachment,
  JiraComment,
  JiraTicket,
  JiraTransition,
  SearchPage,
  TransitionOutcome,
} from "./types";

const log = createLogger("jira.rest");

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface JiraRestOptions {
  baseUrl: string;
  tokenProvider: () => Promise<string>;
}

export class JiraRestClient {
  constructor(private readonly options: JiraRestOptions) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.options.tokenProvider();
    const resp = await fetch(this.options.baseUrl + path, {
      method,
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (resp.status === 401 || resp.status === 403) {
      throw new TypedError("E_AUTH", "Jira 凭证失效（" + resp.status + "）");
    }
    if (resp.status === 404) throw new TypedError("E_NOT_FOUND", "Jira 资源不存在");
    if (resp.status === 409) throw new TypedError("E_CONFLICT", "Jira 状态冲突");
    if (!resp.ok) throw new TypedError("E_SERVER", "Jira 返回 " + resp.status);
    const text = await resp.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async getIssue(key: string): Promise<JiraTicket> {
    const raw = await this.request<Record<string, unknown>>(
      "GET",
      "/rest/api/3/issue/" +
        key +
        "?fields=summary,issuetype,status,priority,assignee,reporter,project,components,labels,fixVersions,versions,description,attachment,comment,created",
    );
    return this.mapTicket(raw);
  }

  async search(jql: string, maxResults = 50): Promise<JiraTicket[]> {
    const page = await this.searchPage(jql, { startAt: 0, maxResults });
    return page.issues;
  }

  // 分页搜索（契约 rest-api §1：startAt/maxResults ≤50，游标增量拉取）。
  async searchPage(
    jql: string,
    opts: { startAt?: number; maxResults?: number } = {},
  ): Promise<SearchPage> {
    const startAt = opts.startAt ?? 0;
    const maxResults = Math.min(opts.maxResults ?? 50, 50);
    const raw = await this.request<{
      issues?: Array<Record<string, unknown>>;
      total?: number;
      startAt?: number;
    }>(
      "GET",
      "/rest/api/3/search?jql=" +
        encodeURIComponent(jql) +
        "&startAt=" +
        startAt +
        "&maxResults=" +
        maxResults,
    );
    const issues = (raw.issues ?? []).map((i) => this.mapTicket(i));
    const total = Number(raw.total ?? issues.length);
    return { issues, total, startAt, isLast: startAt + issues.length >= total };
  }

  async listComments(
    key: string,
    opts: { startAt?: number; maxResults?: number } = {},
  ): Promise<JiraComment[]> {
    const raw = await this.request<{ comments?: Array<Record<string, unknown>> }>(
      "GET",
      "/rest/api/3/issue/" +
        key +
        "/comment?startAt=" +
        (opts.startAt ?? 0) +
        "&maxResults=" +
        (opts.maxResults ?? 50),
    );
    return (raw.comments ?? []).map((c) => ({
      id: String(c.id ?? ""),
      author:
        ((c.author as Record<string, unknown> | undefined)?.displayName as string | undefined) ??
        "",
      created: String(c.created ?? ""),
      body: String(c.body ?? ""),
    }));
  }

  async listAttachments(key: string): Promise<JiraAttachment[]> {
    const raw = await this.request<{ fields?: { attachment?: Array<Record<string, unknown>> } }>(
      "GET",
      "/rest/api/3/issue/" + key + "?fields=attachment",
    );
    return (raw.fields?.attachment ?? []).map((a) => ({
      id: String(a.id ?? ""),
      filename: String(a.filename ?? ""),
      size: Number(a.size ?? 0),
      mimeType: String(a.mimeType ?? ""),
      created: String(a.created ?? ""),
    }));
  }

  async downloadAttachment(id: string): Promise<Buffer> {
    const token = await this.options.tokenProvider();
    const resp = await fetch(this.options.baseUrl + "/rest/api/3/attachment/content/" + id, {
      headers: { authorization: "Bearer " + token },
    });
    if (!resp.ok) throw new TypedError("E_SERVER", "附件下载失败 " + resp.status);
    return Buffer.from(await resp.arrayBuffer());
  }

  /**
   * 附件直连下载描述符：给 aria2 等外部下载器用的 URL + 鉴权头。
   * 把凭证解析留在客户端内（token 不出现在配置或 IPC 响应里），
   * 交给下载器的 headers 只在主进程内使用，不回传渲染进程。
   */
  async attachmentDownloadDescriptor(
    id: string,
  ): Promise<{ url: string; headers: Record<string, string> }> {
    const token = await this.options.tokenProvider();
    return {
      url: this.options.baseUrl + "/rest/api/3/attachment/content/" + id,
      headers: { authorization: "Bearer " + token },
    };
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    const raw = await this.request<{ transitions?: Array<Record<string, unknown>> }>(
      "GET",
      "/rest/api/3/issue/" + key + "/transitions",
    );
    return (raw.transitions ?? []).map((t) => ({
      id: String(t.id ?? ""),
      name: String(t.name ?? ""),
      requiredFields: (t.fields as Record<string, unknown> | undefined)
        ? Object.keys(t.fields as object)
        : [],
    }));
  }

  // 走单闭环（主设计 N16/N17）：① 可达性校验 → ② POST（409 冲突重拉工作流重试一次）
  // → ③ 轮询回查确认状态已变更。approvalId/幂等键在编排层 Gate/幂等表中处理。
  async transition(
    key: string,
    transitionId: string,
    fields: { resolution?: string; comment?: string; fixVersions?: string[] },
    opts?: {
      approvalId?: string;
      idempotencyKey?: string;
      pollAttempts?: number;
      pollIntervalMs?: number;
    },
  ): Promise<TransitionOutcome> {
    log.debug({ key, transitionId, gated: Boolean(opts?.approvalId) }, "jira.transition");
    void opts?.approvalId;
    void opts?.idempotencyKey;

    // ① 可达性校验：目标 transition 必须在当前状态可用列表（N16 防误走）。
    const reachable = await this.getTransitions(key);
    if (!reachable.some((t) => t.id === transitionId)) {
      throw new TypedError("E_CONFLICT", "目标流转不可达（当前状态不允许该 transition）");
    }

    const before = await this.getIssue(key);
    await this.postTransition(key, transitionId, fields);

    // ③ 轮询回查：状态变更即返回；未变更重查 pollAttempts 次（N17 ④）。
    const attempts = opts?.pollAttempts ?? 3;
    const interval = opts?.pollIntervalMs ?? 300;
    const beforeStatus = before.status ?? "unknown";
    let status = beforeStatus;
    for (let i = 0; i <= attempts; i++) {
      if (i > 0) await delay(interval);
      const current = await this.getIssue(key);
      status = current.status ?? "unknown";
      if (status !== beforeStatus) break;
    }
    return { status, previousStatus: before.status };
  }

  private async postTransition(
    key: string,
    transitionId: string,
    fields: { resolution?: string; comment?: string; fixVersions?: string[] },
  ): Promise<void> {
    const body = {
      transition: { id: transitionId },
      fields: {
        ...(fields.resolution ? { resolution: { name: fields.resolution } } : {}),
        ...(fields.comment ? { comment: [{ add: { body: fields.comment } }] } : {}),
        ...(fields.fixVersions
          ? { fixVersions: [{ add: fields.fixVersions.map((name) => ({ name })) }] }
          : {}),
      },
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.request<unknown>("POST", "/rest/api/3/issue/" + key + "/transitions", body);
        return;
      } catch (err) {
        // 乐观锁冲突（rest-api §2 异常表）：重新拉取工作流，目标仍可达则重试一次。
        if (err instanceof TypedError && err.code === "E_CONFLICT" && attempt === 0) {
          const again = await this.getTransitions(key);
          if (!again.some((t) => t.id === transitionId)) {
            throw new TypedError("E_CONFLICT", "目标流转已不可达（状态已变化）");
          }
          continue;
        }
        throw err;
      }
    }
  }

  async addComment(key: string, body: string): Promise<{ commentId: string }> {
    const raw = await this.request<{ id?: string }>(
      "POST",
      "/rest/api/3/issue/" + key + "/comment",
      { body },
    );
    return { commentId: raw.id ?? "" };
  }

  async createIssue(input: CreateIssueInput): Promise<{ key: string }> {
    const raw = await this.request<{ key?: string }>("POST", "/rest/api/3/issue", {
      fields: {
        project: { key: input.projectKey },
        issuetype: { name: input.issueType },
        summary: input.summary,
        ...(input.description ? { description: input.description } : {}),
        ...(input.priority ? { priority: { name: input.priority } } : {}),
        ...(input.components ? { components: input.components.map((name) => ({ name })) } : {}),
        ...(input.fixVersions ? { fixVersions: input.fixVersions.map((name) => ({ name })) } : {}),
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.environment ? { environment: input.environment } : {}),
      },
    });
    return { key: raw.key ?? "" };
  }

  // 克隆创建新单（create_issue 兜底）：复制源单字段，overrides 可覆盖。
  async cloneIssue(
    sourceKey: string,
    overrides: CloneIssueOverrides = {},
  ): Promise<{ key: string; sourceKey: string }> {
    const src = await this.getIssue(sourceKey);
    if (!src.project) {
      throw new TypedError("E_VALIDATION", "源工单缺少 project 信息，无法克隆");
    }
    const created = await this.createIssue({
      projectKey: src.project,
      issueType: src.type ?? "Bug",
      summary: overrides.summary ?? src.title,
      description: overrides.description ?? src.descriptionMd,
      priority: overrides.priority ?? src.priority ?? undefined,
      components: overrides.components ?? src.components,
      fixVersions: overrides.fixVersions ?? src.fixVersions,
      labels: overrides.labels ?? src.labels,
      environment: overrides.environment ?? src.environment ?? undefined,
    });
    log.info({ sourceKey, key: created.key }, "jira.clone");
    return { key: created.key, sourceKey };
  }

  // 重复链接：fromKey duplicates toKey（outward 指向方=from，inward 被指向方=to）。
  async markDuplicate(fromKey: string, toKey: string): Promise<{ ok: true }> {
    return this.createIssueLink("Duplicate", toKey, fromKey);
  }

  // 关联链接：aKey relates to bKey（关系对称，方向不影响展示）。
  async relateIssues(aKey: string, bKey: string): Promise<{ ok: true }> {
    return this.createIssueLink("Relates", bKey, aKey);
  }

  // 克隆表单元数据（rest-api §2：createmeta 动态字段，UI §5.3 N20）。
  async getCreateMeta(projectKey: string, issueType: string): Promise<CreateMeta> {
    const raw = await this.request<{
      projects?: Array<{
        issuetypes?: Array<{
          name?: string;
          fields?: Record<
            string,
            { required?: boolean; name?: string; allowedValues?: Array<{ name?: string }> }
          >;
        }>;
      }>;
    }>(
      "GET",
      "/rest/api/3/issue/createmeta?projectKeys=" +
        encodeURIComponent(projectKey) +
        "&issuetypeNames=" +
        encodeURIComponent(issueType) +
        "&expand=projects.issuetypes.fields",
    );
    const issueTypes = raw.projects?.[0]?.issuetypes ?? [];
    const target = issueTypes.find((t) => t.name === issueType) ?? issueTypes[0];
    const fields = target?.fields ?? {};
    const metaFields = Object.entries(fields).map(([id, f]) => ({
      id,
      name: f.name ?? id,
      required: Boolean(f.required),
      allowedValues: (f.allowedValues ?? []).map((v) => v.name ?? "").filter(Boolean),
    }));
    return { projectKey, issueType, fields: metaFields };
  }

  async createIssueLink(
    type: string,
    inwardKey: string,
    outwardKey: string,
  ): Promise<{ ok: true }> {
    await this.request<unknown>("POST", "/rest/api/3/issueLink", {
      type: { name: type },
      inwardIssue: { key: inwardKey },
      outwardIssue: { key: outwardKey },
    });
    return { ok: true };
  }

  private mapTicket(raw: Record<string, unknown>): JiraTicket {
    const f = (raw.fields ?? {}) as Record<string, unknown>;
    const name = (v: unknown): string | null =>
      ((v as Record<string, unknown> | null)?.name as string | undefined) ?? null;
    const displayName = (v: unknown): string | null =>
      ((v as Record<string, unknown> | null)?.displayName as string | undefined) ?? null;
    const strArr = (v: unknown): string[] =>
      Array.isArray(v)
        ? v
            .map((i) => ((i as Record<string, unknown>).name as string | undefined) ?? "")
            .filter(Boolean)
        : [];
    const text = (v: unknown): string => {
      if (typeof v === "string") return v;
      if (typeof v === "object" && v !== null) {
        const t = v as Record<string, unknown>;
        if (Array.isArray(t.content)) {
          return (t.content as Array<Record<string, unknown>>)
            .map((c) =>
              c.type === "text"
                ? ((c.text as string | undefined) ?? "")
                : c.type === "paragraph"
                  ? ((c.content as Array<Record<string, unknown>> | undefined)
                      ?.map((x) => (x.text as string | undefined) ?? "")
                      .join("") ?? "")
                  : "",
            )
            .join("");
        }
      }
      return String(v ?? "");
    };
    return {
      key: String(raw.key ?? ""),
      title: String(f.summary ?? ""),
      type: name(f.issuetype),
      status: name(f.status),
      priority: name(f.priority),
      assignee: displayName(f.assignee),
      reporter: displayName(f.reporter),
      project: ((f.project as Record<string, unknown> | null)?.key as string | undefined) ?? null,
      components: strArr(f.components),
      labels: Array.isArray(f.labels) ? (f.labels as string[]) : [],
      fixVersions: strArr(f.fixVersions),
      affectsVersions: strArr(f.versions),
      descriptionMd: text(f.description),
      environment: typeof f.environment === "string" ? f.environment : null,
      url: String(raw.self ?? "").replace("/rest/api/3/issue/", "/browse/"),
      createdAt: typeof f.created === "string" ? f.created : null,
      updatedAt: String(f.updated ?? ""),
    };
  }

  // RestProvider 面：供 ToolRouter 能力降级链调用（MCP 分册 §6.2）。
  has(tool: string): boolean {
    return [
      "jira.getIssue",
      "jira.search",
      "jira.searchPage",
      "jira.listComments",
      "jira.listAttachments",
      "jira.getTransitions",
    ].includes(tool);
  }

  async call(tool: string, args: unknown): Promise<unknown> {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (tool) {
      case "jira.getIssue":
        return this.getIssue(String(a.key));
      case "jira.search":
        return this.search(String(a.jql), Number(a.maxResults ?? 50));
      case "jira.searchPage":
        return this.searchPage(String(a.jql), {
          startAt: Number(a.startAt ?? 0),
          maxResults: Number(a.maxResults ?? 50),
        });
      case "jira.listComments":
        return this.listComments(String(a.key));
      case "jira.listAttachments":
        return this.listAttachments(String(a.key));
      case "jira.getTransitions":
        return this.getTransitions(String(a.key));
      default:
        throw new TypedError("E_NOT_FOUND", "REST 不提供工具: " + tool);
    }
  }
}
