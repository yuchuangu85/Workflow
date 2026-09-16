import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

export interface JiraFixtureResponse {
  status?: number;
  headers?: http.OutgoingHttpHeaders;
  json?: unknown;
  body?: string | Buffer;
  malformedJson?: string;
  chunks?: Array<{ body: string | Buffer; delayMs?: number }>;
  closeAfterChunks?: number;
}

export interface JiraFixtureRoute {
  method?: string;
  path: string | RegExp;
  responses: JiraFixtureResponse | JiraFixtureResponse[];
}

export interface JiraFixtureRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface JiraFixtureOptions {
  routes?: JiraFixtureRoute[];
  statePath?: string;
}

interface JiraFixtureState {
  starts: number;
  routeCounts: Record<string, number>;
}

export interface JiraFixture {
  readonly requests: JiraFixtureRequest[];
  readonly origin: string;
  readonly baseUrl: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
  addRoute(route: JiraFixtureRoute): void;
  count(method: string, path: string): number;
  state(): JiraFixtureState;
}

function routeKey(route: JiraFixtureRoute, index: number): string {
  return `${index}:${(route.method ?? "GET").toUpperCase()}:${String(route.path)}`;
}

function readState(statePath: string | undefined): JiraFixtureState {
  if (!statePath || !fs.existsSync(statePath)) return { starts: 0, routeCounts: {} };
  return JSON.parse(fs.readFileSync(statePath, "utf8")) as JiraFixtureState;
}

function persistState(statePath: string | undefined, state: JiraFixtureState): void {
  if (statePath) fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function pathMatches(expected: string | RegExp, actual: string): boolean {
  if (typeof expected === "string") return expected === actual;
  expected.lastIndex = 0;
  return expected.test(actual);
}

export function createJiraFixture(options: JiraFixtureOptions = {}): JiraFixture {
  const routes = [...(options.routes ?? [])];
  const requests: JiraFixtureRequest[] = [];
  const state = readState(options.statePath);
  let server: http.Server | undefined;
  let port: number | undefined;

  const fixture: JiraFixture = {
    requests,
    get origin() {
      if (port === undefined) throw new Error("Jira fixture is not started");
      return `http://127.0.0.1:${port}`;
    },
    get baseUrl() {
      return `${this.origin}/jira`;
    },
    async start() {
      if (server) return;
      server = http.createServer(async (req, res) => {
        const body = await new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          req.on("error", reject);
        });
        const requestPath = req.url ?? "/";
        const method = (req.method ?? "GET").toUpperCase();
        requests.push({ method, path: requestPath, headers: req.headers, body });
        const index = routes.findIndex(
          (route) => (route.method ?? "GET").toUpperCase() === method && pathMatches(route.path, requestPath),
        );
        if (index < 0) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ errorMessages: ["fixture route not found"] }));
          return;
        }

        const route = routes[index] as JiraFixtureRoute;
        const key = routeKey(route, index);
        const attempt = state.routeCounts[key] ?? 0;
        state.routeCounts[key] = attempt + 1;
        persistState(options.statePath, state);
        const responses = Array.isArray(route.responses) ? route.responses : [route.responses];
        const response = responses[Math.min(attempt, responses.length - 1)] as JiraFixtureResponse;
        const headers = { ...response.headers };
        if (response.json !== undefined || response.malformedJson !== undefined) {
          headers["content-type"] ??= "application/json";
        }
        res.writeHead(response.status ?? 200, headers);
        if (response.malformedJson !== undefined) {
          res.end(response.malformedJson);
          return;
        }
        if (response.json !== undefined) {
          res.end(JSON.stringify(response.json));
          return;
        }
        if (response.chunks) {
          for (let chunkIndex = 0; chunkIndex < response.chunks.length; chunkIndex += 1) {
            const chunk = response.chunks[chunkIndex] as { body: string | Buffer; delayMs?: number };
            if (chunk.delayMs) await new Promise((resolve) => setTimeout(resolve, chunk.delayMs));
            res.write(chunk.body);
            if (response.closeAfterChunks === chunkIndex + 1) {
              res.destroy();
              return;
            }
          }
          res.end();
          return;
        }
        res.end(response.body);
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(port ?? 0, "127.0.0.1", () => {
          server?.off("error", reject);
          resolve();
        });
      });
      port = (server.address() as AddressInfo).port;
      state.starts += 1;
      persistState(options.statePath, state);
    },
    async stop() {
      const active = server;
      server = undefined;
      if (!active) return;
      active.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        active.close((error) => (error ? reject(error) : resolve()));
      });
    },
    async restart() {
      await this.stop();
      await this.start();
    },
    async close() {
      await this.stop();
    },
    addRoute(route) {
      routes.push(route);
    },
    count(method, requestPath) {
      const normalized = method.toUpperCase();
      return requests.filter((request) => request.method === normalized && request.path === requestPath).length;
    },
    state() {
      return JSON.parse(JSON.stringify(state)) as JiraFixtureState;
    },
  };
  return fixture;
}
