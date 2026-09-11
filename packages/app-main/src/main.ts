// Electron 主进程骨架（S0 空壳）。
// 白名单 IPC handler 与编排层在 S1~S12 逐步接入。
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import * as path from "path";
import { registerIpcHandlers } from "./handlers";
import { agentHome, workspacePaths } from "@mx/core-config";
import { registerSkillRootIpcHandlers } from "./skill-root-ipc";
import { registerApplicationSkillActivationIpcHandlers } from "./application-skill-activation-ipc";
import { registerApplicationSkillRuntimeIpcHandlers } from "./application-skill-runtime-ipc";
import { registerApplicationSkillToolIpcHandlers } from "./application-skill-tool-ipc";
import { registerLocalAgentIpcHandlers } from "./local-agent-ipc";

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 工单描述里的 Jira 链接走系统浏览器，不在应用里开新 Electron 窗口。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  // 应用内导航只允许留在本地页面/开发服务器，外链一律外跳。
  win.webContents.on("will-navigate", (event, url) => {
    const devUrl = process.env.MX_WEB_URL;
    if (url.startsWith("file://") || (devUrl && url.startsWith(devUrl))) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });

  const devUrl = process.env.MX_WEB_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(__dirname, "../../app-ui/dist/index.html"));
  }
}

function broadcast(topic: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(topic, {
      kind: "evt",
      eventId: crypto.randomUUID(),
      topic,
      payload,
      meta: { ts: Date.now() },
    });
  }
}

void app.whenReady().then(() => {
  registerIpcHandlers(ipcMain, broadcast, {
    selectMcpExportPath: async (suggestedFileName) => {
      const result = await dialog.showSaveDialog({
        title: "导出 MCP 配置",
        defaultPath: path.join(app.getPath("downloads"), suggestedFileName),
        buttonLabel: "导出",
        filters: [{ name: "JSON 配置", extensions: ["json"] }],
      });
      return result.canceled ? null : (result.filePath ?? null);
    },
    selectDataBackupExportDirectory: async (suggestedName) => {
      const result = await dialog.showOpenDialog({
        title: `选择“${suggestedName}”的导出目录`,
        buttonLabel: "导出到此处",
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    selectDataBackupImportDirectory: async () => {
      const result = await dialog.showOpenDialog({
        title: "选择数据备份目录（包含 manifest.json）",
        buttonLabel: "导入此备份",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    selectSourceDirectory: async () => {
      const result = await dialog.showOpenDialog({
        title: "选择本地源码目录",
        buttonLabel: "选择此目录",
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    selectSkillDirectory: async () => {
      const result = await dialog.showOpenDialog({
        title: "选择 Skill 文件夹（包含 SKILL.md 或 skill.json）",
        buttonLabel: "导入此 Skill",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    selectAgentDirectory: async () => {
      const result = await dialog.showOpenDialog({
        title: "选择 Agent 文件夹（包含 manifest.json）",
        buttonLabel: "导入此 Agent",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    selectReportDirectory: async () => {
      const result = await dialog.showOpenDialog({
        title: "选择报告导出目录",
        buttonLabel: "选择此目录",
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
  });
  const appPaths = workspacePaths(agentHome());
  registerSkillRootIpcHandlers(ipcMain, appPaths.userConfigFile, broadcast);
  registerLocalAgentIpcHandlers(ipcMain, {
    storageFile: path.join(appPaths.root, "local-agents.json"),
    isTrustedSender: (event) => {
      const senderId = (event as { sender?: { id?: unknown } } | undefined)?.sender?.id;
      return typeof senderId === "number" && BrowserWindow.getAllWindows().some((win) => win.webContents.id === senderId);
    },
  });
  registerApplicationSkillActivationIpcHandlers(ipcMain, appPaths.userConfigFile, appPaths.workspaces);
  registerApplicationSkillRuntimeIpcHandlers(
    ipcMain,
    appPaths.userConfigFile,
    appPaths.workspaces,
    path.join(appPaths.root, "application-skill-trust-grants.json"),
    path.join(appPaths.root, "application-skill-environments"),
  );
  registerApplicationSkillToolIpcHandlers(
    ipcMain,
    appPaths.userConfigFile,
    appPaths.workspaces,
    path.join(appPaths.root, "application-skill-trust-grants.json"),
    path.join(appPaths.root, "application-skill-environments"),
    path.join(appPaths.root, "task-artifacts"),
  );
  ipcMain.handle("app.openPath", async (_event, payload: unknown) => {
    const requested = (payload ?? {}) as { path?: unknown; reveal?: unknown };
    if (typeof requested.path !== "string" || !requested.path.trim()) {
      throw new Error("缺少要打开的文件路径");
    }
    const target = requested.path.trim();
    if (requested.reveal === true) {
      shell.showItemInFolder(target);
      return { ok: true as const };
    }
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return { ok: true as const };
  });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
