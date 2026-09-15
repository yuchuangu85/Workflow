import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAppConfig, readAppConfig, updateAppConfig } from "../src/app-config-store";

const roots: string[] = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-app-config-store-"));
  roots.push(root);
  return path.join(root, "config.json");
}

function write(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value));
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("app-main ConfigStore boundary", () => {
  it("keeps last-good across malformed and semantically invalid hot updates, then accepts a valid update", () => {
    const configFile = fixture();
    const first = { version: 1 as const, logging: { retentionDays: 7, maxDirMb: 500 } };
    write(configFile, first);
    expect(readAppConfig(configFile)).toEqual(first);

    fs.writeFileSync(configFile, '{"version":1,');
    expect(loadAppConfig(configFile)).toMatchObject({ source: "fallback", config: first });

    write(configFile, {
      version: 1,
      llm: { default: "missing", providers: [] },
    });
    expect(loadAppConfig(configFile)).toMatchObject({ source: "fallback", config: first });

    const next = { version: 1 as const, logging: { retentionDays: 14, maxDirMb: 700 } };
    write(configFile, next);
    expect(loadAppConfig(configFile)).toMatchObject({ source: "loaded", config: next });
  });

  it("saves updates through validated atomic ConfigStore persistence", () => {
    const configFile = fixture();
    write(configFile, { version: 1, jira: { instanceUrl: "https://jira.example" } });
    updateAppConfig(configFile, (config) => ({
      ...config,
      workspace: { ...config.workspace, reports: { root: "/tmp/reports" } },
    }));
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toMatchObject({
      jira: { instanceUrl: "https://jira.example" },
      workspace: { reports: { root: "/tmp/reports" } },
    });
    expect(fs.readdirSync(path.dirname(configFile)).some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});
