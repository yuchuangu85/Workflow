import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@mx/core-config";
import { APPLICATION_SKILL_TOPICS, SKILL_ROOT_CHANNELS } from "@mx/shared-ipc";
import { createSkillRootHandlers, registerSkillRootIpcHandlers } from "../src/skill-root-ipc";

function fixture(): { configFile: string; store: SkillRootStore; rootPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-root-ipc-"));
  const rootPath = path.join(dir, "skills");
  const configFile = path.join(dir, "config.json");
  fs.mkdirSync(rootPath);
  return {
    configFile,
    store: new SkillRootStore(configFile),
    rootPath,
  };
}

describe("Application Skill Root IPC", () => {
  it("save/list/rescan/delete/catalog 使用独立 skillRoot.* 载荷", () => {
    const { store, rootPath } = fixture();
    fs.mkdirSync(path.join(rootPath, "log-analysis"));
    fs.writeFileSync(
      path.join(rootPath, "log-analysis", "SKILL.md"),
      "---\nname: log-analysis\ndescription: Analyze logs when a task fails.\n---\n",
    );
    const handlers = createSkillRootHandlers(store);
    const root = {
      id: "workspace-skills",
      path: rootPath,
      scope: "workspace" as const,
      enabled: true,
      priority: 100,
      trustLevel: "read-only" as const,
      runtime: { backend: "trusted-local" as const },
    };

    expect(handlers.save({ root })).toMatchObject({ id: root.id, status: "available" });
    expect(handlers.list()).toEqual([expect.objectContaining({ id: root.id })]);
    expect(handlers.rescan()).toEqual([expect.objectContaining({ status: "available" })]);
    expect(handlers.catalog()).toMatchObject({
      entries: [expect.objectContaining({ skillId: "log-analysis", compatibility: "standard" })],
    });
    expect(handlers.delete({ id: root.id })).toEqual({ ok: true });
  });

  it("注册五个类型化 channel，更新后广播 Application Skill catalog 事件", async () => {
    const { configFile, rootPath } = fixture();
    const registered = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const ipcMain = {
      handle: vi.fn((channel: string, callback: (event: unknown, payload: unknown) => unknown) => {
        registered.set(channel, callback);
      }),
    };
    const broadcast = vi.fn();
    registerSkillRootIpcHandlers(ipcMain, configFile, broadcast);

    expect([...registered.keys()]).toEqual(Object.values(SKILL_ROOT_CHANNELS));
    await registered.get(SKILL_ROOT_CHANNELS.save)?.(
      {},
      {
        root: {
          id: "user-skills",
          path: rootPath,
          scope: "user",
          enabled: true,
          priority: 0,
          trustLevel: "read-only",
          runtime: { backend: "trusted-local" },
        },
      },
    );
    expect(broadcast).toHaveBeenCalledWith(
      APPLICATION_SKILL_TOPICS.catalogChanged,
      expect.objectContaining({ reason: "save" }),
    );
  });
});
