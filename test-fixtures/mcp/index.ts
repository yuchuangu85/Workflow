import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export type McpFixtureBehavior =
  | { kind: "default" }
  | { kind: "result"; value: unknown }
  | { kind: "error"; code?: number; message?: string; data?: unknown }
  | { kind: "rate-limit"; retryAfterMs?: number; message?: string }
  | { kind: "malformed"; value?: string }
  | { kind: "partial"; splitAt?: number; delayMs?: number }
  | { kind: "exit"; code?: number };

export interface McpFixtureConfig {
  protocolVersion?: string;
  capabilities?: unknown;
  serverInfo?: unknown;
  tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  behaviors?: Record<string, McpFixtureBehavior | McpFixtureBehavior[]>;
  exitAfterRequests?: { count: number; launches?: number; delayMs?: number; code?: number };
}

export interface McpFixtureState {
  launches: number;
  requests: number;
  methods: Record<string, number>;
}

export interface McpStdioFixture {
  readonly root: string;
  readonly configPath: string;
  readonly statePath: string;
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  configure(update: Partial<McpFixtureConfig>): void;
  state(): McpFixtureState;
  cleanup(): void;
}

const stubPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "stdio-stub.mjs");

function writeJsonAtomically(file: string, value: unknown): void {
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
}

export function createMcpStdioFixture(config: McpFixtureConfig = {}): McpStdioFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-mcp-fixture-"));
  const configPath = path.join(root, "config.json");
  const statePath = path.join(root, "state.json");
  let current = { ...config };

  const persist = (): void => {
    writeJsonAtomically(configPath, { ...current, statePath });
  };
  persist();

  return {
    root,
    configPath,
    statePath,
    command: process.execPath,
    args: [stubPath, configPath],
    env: {},
    configure(update) {
      current = { ...current, ...update };
      persist();
    },
    state() {
      if (!fs.existsSync(statePath)) return { launches: 0, requests: 0, methods: {} };
      return JSON.parse(fs.readFileSync(statePath, "utf8")) as McpFixtureState;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
