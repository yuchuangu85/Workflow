// Jira REST 客户端（docs/rest-api-endpoints.md §2 端点落地，MCP 通道的能力兜底）。
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type {
  CreateIssueInput,
  JiraAttachment,
  JiraComment,
  JiraTicket,
  JiraTransition,
} from "./types";

const log = createLogger("jira.rest");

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
        "?fields=summary,issuetype,status,priority,assignee,reporter,project,components,labels,fixVersions,versions,description,attachment,comment",
    );
    return this.mapTicket(raw);
  }

  async search(jql: string, maxResults = 50): Promise<JiraTicket[]> {
    const raw = await this.request<{ issues?: Array<Record<string, unknown>> }>(
      "GET",
      "/rest/api/3/search?jql=" + encodeURIComponent(jql) + "&maxResults=" + maxResults,
    );
    return (raw.issues ?? []).map((i) => this.mapTicket(i));
  }

  async listComments(key: string): Promise<JiraComment[]> {
    const raw = await this.request<{ comments?: Array<Record<string, unknown>> }>(
      "GET",
      "/rest/api/3/issue/" + key + "/comment",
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

  // 写操作（approvalId 参数 S12 接入 Gate 校验；幂等键透传）。
  async transition(
    key: string,
    transitionId: string,
    fields: { resolution?: string; comment?: string; fixVersions?: string[] },
    opts?: { approvalId?: string; idempotencyKey?: string },
  ): Promise<{ status: string }> {
    log.debug({ key, transitionId, gated: Boolean(opts?.approvalId) }, "jira.transition");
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
    // 幂等键透传在编排层幂等表中处理（S12），此处仅记录。
    void opts?.idempotencyKey;
    await this.request<unknown>("POST", "/rest/api/3/issue/" + key + "/transitions", body);
    const current = await this.getIssue(key);
    return { status: current.status ?? "unknown" };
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
        ...(input.environment ? { environment: input.environment } : {}),
      },
    });
    return { key: raw.key ?? "" };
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
      updatedAt: String(f.updated ?? ""),
    };
  }

  // RestProvider 面：供 ToolRouter 能力降级链调用（MCP 分册 §6.2）。
  has(tool: string): boolean {
    return [
      "jira.getIssue",
      "jira.search",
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
