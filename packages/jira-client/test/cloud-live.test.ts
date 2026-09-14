import { describe, expect, test } from "vitest";
import { JiraRestClient, toAdf } from "../src";

const liveEnabled = process.env.JIRA_CLOUD_LIVE === "1";
const liveDescribe = liveEnabled ? describe : describe.skip;
const mutationRequested = [
  "JIRA_CLOUD_MUTATION_CONSENT",
  "JIRA_CLOUD_MUTATION_ISSUE_KEY",
  "JIRA_CLOUD_SANDBOX",
].some((name) => process.env[name] !== undefined);
const mutationTest = mutationRequested ? test : test.skip;

interface LiveConfig {
  readonly client: JiraRestClient;
  readonly issueKey: string;
  readonly projectKey: string;
  readonly siteUrl: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required when JIRA_CLOUD_LIVE=1`);
  return value;
}

function cloudSite(raw: string, variable: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${variable} must be an HTTPS Jira Cloud site URL`);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.hostname === "atlassian.net" ||
    !url.hostname.endsWith(".atlassian.net")
  ) {
    throw new Error(`${variable} must be an exact https://<site>.atlassian.net URL without a path or query`);
  }
  return url.origin;
}

function exactAllowedSite(siteUrl: string): void {
  const allowed = required("JIRA_CLOUD_ALLOWED_SITES")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => cloudSite(value, "JIRA_CLOUD_ALLOWED_SITES"));
  if (!allowed.includes(siteUrl)) {
    throw new Error("JIRA_CLOUD_SITE_URL must appear exactly in JIRA_CLOUD_ALLOWED_SITES");
  }
}

function safeIdentifier(name: string): string {
  const value = required(name);
  if (/\s/.test(value) || Array.from(value).some((character) => character.charCodeAt(0) < 32)) {
    throw new Error(`${name} must not contain whitespace or control characters`);
  }
  return value;
}

function safeProjectKey(): string {
  const projectKey = safeIdentifier("JIRA_CLOUD_PROJECT_KEY");
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error("JIRA_CLOUD_PROJECT_KEY must be a simple Jira project key for the bounded JQL query");
  }
  return projectKey;
}

function optionalIdentifier(name: string): string | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (/\s/.test(value) || Array.from(value).some((character) => character.charCodeAt(0) < 32)) {
    throw new Error(`${name} must not contain whitespace or control characters`);
  }
  return value;
}

function config(): LiveConfig {
  const siteUrl = cloudSite(required("JIRA_CLOUD_SITE_URL"), "JIRA_CLOUD_SITE_URL");
  exactAllowedSite(siteUrl);

  const auth = required("JIRA_CLOUD_AUTH");
  let baseUrl = siteUrl;
  let token: string;
  let transportAuth: { type: "basic"; email: string } | { type: "bearer" };

  if (auth === "basic") {
    token = required("JIRA_CLOUD_API_TOKEN");
    transportAuth = { type: "basic", email: required("JIRA_CLOUD_EMAIL") };
  } else if (auth === "bearer") {
    token = required("JIRA_CLOUD_BEARER_TOKEN");
    const cloudId = required("JIRA_CLOUD_CLOUD_ID");
    if (!/^[A-Za-z0-9-]+$/.test(cloudId)) throw new Error("JIRA_CLOUD_CLOUD_ID has an unsafe format");
    baseUrl = `https://api.atlassian.com/ex/jira/${encodeURIComponent(cloudId)}`;
    transportAuth = { type: "bearer" };
  } else {
    throw new Error("JIRA_CLOUD_AUTH must be exactly basic or bearer");
  }

  return {
    client: new JiraRestClient({
      baseUrl,
      auth: transportAuth,
      tokenProvider: async () => token,
      maxRetries: 2,
      requestTimeoutMs: 30_000,
    }),
    issueKey: safeIdentifier("JIRA_CLOUD_ISSUE_KEY"),
    projectKey: safeProjectKey(),
    siteUrl,
  };
}

function assertCommentMutationConsent(configured: LiveConfig): void {
  const issueKey = required("JIRA_CLOUD_MUTATION_ISSUE_KEY");
  if (issueKey !== configured.issueKey) {
    throw new Error("JIRA_CLOUD_MUTATION_ISSUE_KEY must exactly equal JIRA_CLOUD_ISSUE_KEY");
  }
  if (process.env.JIRA_CLOUD_SANDBOX !== "1") {
    throw new Error("JIRA_CLOUD_SANDBOX=1 is required before a live comment mutation");
  }
  const expectedConsent = `comment-roundtrip:${configured.siteUrl}:${configured.issueKey}`;
  if (process.env.JIRA_CLOUD_MUTATION_CONSENT !== expectedConsent) {
    throw new Error(`JIRA_CLOUD_MUTATION_CONSENT must exactly equal ${expectedConsent}`);
  }
}

liveDescribe("Jira Cloud live REST contract", () => {
  test("performs project- and issue-scoped read-only discovery", async () => {
    const configured = config();
    const project = await configured.client.getProject(configured.projectKey);
    expect(project.key).toBe(configured.projectKey);

    const issue = await configured.client.getIssue(configured.issueKey);
    expect(issue.key).toBe(configured.issueKey);
    expect(issue.project).toBe(configured.projectKey);

    const [comments, transitions, projects, statuses, search] = await Promise.all([
      configured.client.listComments(configured.issueKey, { startAt: 0, maxResults: 10 }),
      configured.client.getTransitions(configured.issueKey),
      configured.client.listProjects({ startAt: 0, maxResults: 10 }),
      configured.client.listStatuses(),
      configured.client.searchPage(`project = "${configured.projectKey}"`, { maxResults: 10 }),
    ]);
    expect(Array.isArray(comments)).toBe(true);
    expect(Array.isArray(transitions)).toBe(true);
    expect(Array.isArray(projects.values)).toBe(true);
    expect(Array.isArray(statuses)).toBe(true);
    expect(search.issues.every((candidate) => candidate.project === configured.projectKey)).toBe(true);

    if (issue.type) {
      const createMeta = await configured.client.getCreateMeta(configured.projectKey, issue.type);
      expect(createMeta.projectKey).toBe(configured.projectKey);
      expect(createMeta.issueType).toBe(issue.type);
      expect(Array.isArray(createMeta.fields)).toBe(true);
    }

    const userQuery = process.env.JIRA_CLOUD_USER_QUERY?.trim();
    if (userQuery) {
      const users = await configured.client.searchUsers(userQuery, { startAt: 0, maxResults: 10 });
      expect(Array.isArray(users)).toBe(true);
    }

    const attachmentId = optionalIdentifier("JIRA_CLOUD_ATTACHMENT_ID");
    if (attachmentId) {
      const attachments = await configured.client.listAttachments(configured.issueKey);
      expect(attachments.some((attachment) => attachment.id === attachmentId)).toBe(true);
    }
  });

  mutationTest("creates then updates one explicitly consented sandbox issue comment", async () => {
    const configured = config();
    assertCommentMutationConsent(configured);

    const before = await configured.client.listComments(configured.issueKey, { startAt: 0, maxResults: 100 });
    if (before.length >= 100) {
      throw new Error("Refusing comment mutation because the first comment page is full; use a dedicated test issue");
    }

    const marker = `[jira-client cloud contract ${new Date().toISOString()}]`;
    const created = await configured.client.addComment(configured.issueKey, toAdf(`${marker} created`));
    const updatedText = `${marker} updated`;
    const updated = await configured.client.updateComment(configured.issueKey, created.commentId, toAdf(updatedText));
    expect(updated.commentId).toBe(created.commentId);

    const after = await configured.client.listComments(configured.issueKey, { startAt: 0, maxResults: 100 });
    expect(after.find((comment) => comment.id === created.commentId)?.body).toContain(updatedText);
  });
});
