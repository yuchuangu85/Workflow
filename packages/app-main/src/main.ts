// Electron 主进程：窗口安全策略与 IPC 安全边界。
import { app, BrowserWindow, crashReporter, dialog, ipcMain, powerMonitor, safeStorage, shell } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { TypedError } from "@jira/shared-ipc";
import { FileSink, createLogger, runWithTrace, setSpanEmitter, withSpan } from "@jira/shared-telemetry";
import { registerIpcHandlers } from "./handlers";
import { createElectronVaultKeyProtector } from "./electron-vault";
import { agentHome, workspacePaths } from "@jira/core-config";
import { registerSkillRootIpcHandlers } from "./skill-root-ipc";
import { registerApplicationSkillActivationIpcHandlers } from "./application-skill-activation-ipc";
import { registerApplicationSkillRuntimeIpcHandlers } from "./application-skill-runtime-ipc";
import { registerApplicationSkillToolIpcHandlers } from "./application-skill-tool-ipc";
import { registerLocalAgentIpcHandlers } from "./local-agent-ipc";
import { LocalAgentService } from "./local-agent-service";
import {
  createSecureBroadcast,
  createSecureIpcMain,
  createTrustedRendererGuard,
} from "./ipc-security";

const observabilityPaths = workspacePaths(agentHome());
let fileSink: FileSink | undefined;
try {
  fileSink = new FileSink({ dir: observabilityPaths.logs });
  fs.mkdirSync(path.join(observabilityPaths.root, "crashes"), { recursive: true });
  app.setPath("crashDumps", path.join(observabilityPaths.root, "crashes"));
  crashReporter.start({
    productName: "MX Jira Agent",
    uploadToServer: false,
    compress: true,
    globalExtra: { diagnosticsPolicy: "local-only" },
  });
  // Defense in depth: no environment variable or renderer input can enable uploads.
  crashReporter.setUploadToServer(false);
} catch (error) {
  console.error("Observability initialization failed", error);
}
const logger = createLogger("app.main", { fileSink });
setSpanEmitter(fileSink ? { emit: (span) => fileSink?.span({ ...span }) } : undefined);
process.on("uncaughtExceptionMonitor", (error, origin) => {
  logger.fatal({ err: error, origin }, "Uncaught main-process exception");
});

function cspFor(devUrl?: string): string {
  let connect = "connect-src 'self'";
  if (devUrl) {
    try {
      const parsed = new URL(devUrl);
      connect += ` ${parsed.origin} ws://${parsed.host}`;
    } catch {
      // Invalid development configuration must not weaken CSP.
    }
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    connect,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function createWindow(): void {
  const devUrl = process.env.MX_WEB_URL;
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // Header-level CSP applies to both packaged and development renderer responses.
  const session = win.webContents.session;
  session?.webRequest?.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...details.responseHeaders };
    responseHeaders["Content-Security-Policy"] = [cspFor(devUrl)];
    callback({ responseHeaders });
  });

  // 工单描述里的 Jira 链接走系统浏览器，不在应用内开新 Electron 窗口。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(?:https?|mailto):\/\//i.test(url) || /^mailto:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  // 应用内导航只允许本地页面/精确开发 origin，外链一律外跳。
  win.webContents.on("will-navigate", (event, url) => {
    let local = url.startsWith("file://");
    if (!local && devUrl) {
      try {
        local = new URL(url).origin === new URL(devUrl).origin;
      } catch {
        local = false;
      }
    }
    if (local) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) void shell.openExternal(url);
  });
  win.on("unresponsive", () => logger.warn("Renderer window became unresponsive"));
  win.on("responsive", () => logger.info("Renderer window recovered responsiveness"));
  win.webContents.on("render-process-gone", (_event, details) => {
    logger.error({ reason: details.reason, exitCode: details.exitCode }, "Renderer process exited");
  });

  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(path.join(__dirname, "../../app-ui/dist/index.html"));
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function createBroadcast() {
  return createSecureBroadcast((topic, envelope) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(topic, envelope);
  });
}

let closeMcpRuntime: (() => Promise<void>) | undefined;
let suspendScheduler: (() => void) | undefined;
let resumeScheduler: (() => void) | undefined;
let mcpShutdownStarted = false;
let mcpShutdownFinished = false;

powerMonitor.on("suspend", () => suspendScheduler?.());
powerMonitor.on("resume", () => resumeScheduler?.());

app.on("before-quit", (event) => {
  if (!closeMcpRuntime || mcpShutdownFinished) return;
  event.preventDefault();
  if (mcpShutdownStarted) return;
  mcpShutdownStarted = true;
  void closeMcpRuntime().catch(() => {
    console.error("MCP runtime shutdown failed");
  }).finally(() => { mcpShutdownFinished = true; app.quit(); });
});

async function startApplication(): Promise<void> {
  const trustedRenderer = createTrustedRendererGuard({
    trustedWebContentsIds: () =>
      new Set(BrowserWindow.getAllWindows().map((win) => win.webContents.id)),
    developmentUrl: process.env.MX_WEB_URL,
  });
  const secureIpcMain = createSecureIpcMain(ipcMain, {
    isTrustedSender: trustedRenderer,
    onInvocation: (record) =>
      fileSink?.write("renderer.ipc", {
        ts: new Date().toISOString(),
        level: record.status === "ok" ? "info" : "warn",
        logger: "renderer.ipc",
        msg: "Renderer IPC invocation",
        ...record,
      }),
  });
  const broadcast = createBroadcast();
  const appPaths = workspacePaths(agentHome());
  const localAgentService = new LocalAgentService({
    storageFile: path.join(appPaths.root, "local-agents.json"),
  });
  const runtime = registerIpcHandlers(secureIpcMain, broadcast, {
    fileSink,
    vaultKeyProtector: createElectronVaultKeyProtector(safeStorage),
    localAgentSourcePreflight: { check: () => localAgentService.preflight() },
    processMemoryUsage: () => {
      const rendererPids = new Set(
        BrowserWindow.getAllWindows().map((window) => window.webContents.getOSProcessId()),
      );
      const rendererMetrics = app.getAppMetrics().filter((metric) => rendererPids.has(metric.pid));
      return {
        mainRssBytes: process.memoryUsage().rss,
        rendererRssBytes: rendererMetrics.length === 0
          ? null
          : rendererMetrics.reduce((total, metric) => total + metric.memory.workingSetSize * 1024, 0),
      };
    },
    captureMemoryReport: (snapshot) => {
      try {
        const reportFile = path.join(observabilityPaths.root, "crashes", `memory-${snapshot.level}-${Date.now()}.json`);
        process.report?.writeReport(reportFile);
        logger.warn({ ...snapshot }, "Process memory budget exceeded; local report captured");
      } catch (error) {
        logger.warn({ error, ...snapshot }, "Process memory report capture failed");
      }
    },
    confirmMcpTool: async (request) => {
      const result = await dialog.showMessageBox({
        type: "warning", title: "MCP 工具调用审批",
        message: `允许 ${request.serverId} 执行 ${request.tool}？`,
        detail: `参数（完整）：\n${request.argumentsJson}\n\n载荷 SHA-256：${request.payloadHash}`,
        buttons: ["拒绝", "允许本次调用"], defaultId: 0, cancelId: 0, noLink: true,
      });
      return result.response === 1;
    },
    confirmManualCleanup: async (summary) => {
      const parent = BrowserWindow.getAllWindows()[0];
      const messageBoxOptions = {
        type: "warning" as const,
        title: "确认永久清理数据",
        message: `确认永久清理 ${summary.selectedCount} 项数据吗？`,
        detail: [
          `已知文件体积估计：${summary.estimatedBytes} 字节`,
          ...(summary.unknownSizeCount > 0
            ? [`大小未知：${summary.unknownSizeCount} 项（不计入体积估计）`]
            : []),
          `将创建恢复备份：${summary.backupRequiredCount} 项`,
          `可重建且免备份：${summary.backupExemptCount} 项`,
          ...summary.byKind.map(
            (aggregate) =>
              `${aggregate.kind}：${aggregate.count} 项，已知体积 ${aggregate.estimatedBytes} 字节${aggregate.unknownSizeCount > 0 ? `，${aggregate.unknownSizeCount} 项大小未知` : ""}，${aggregate.recovery === "backup" ? "创建恢复备份" : "可重建且免备份"}`,
          ),
          "体积仅为清单估计，不承诺释放等量磁盘空间。",
          `清单 SHA-256：${summary.inventoryDigest}`,
        ].join("\n"),
        buttons: ["取消", "永久清理"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      };
      const result = parent
        ? await dialog.showMessageBox(parent, messageBoxOptions)
        : await dialog.showMessageBox(messageBoxOptions);
      return result.response === 1;
    },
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
  closeMcpRuntime = () => runtime.close();
  suspendScheduler = () => runtime.suspend();
  resumeScheduler = () => runtime.resume();
  registerSkillRootIpcHandlers(secureIpcMain, appPaths.userConfigFile, broadcast);
  registerLocalAgentIpcHandlers(secureIpcMain, {
    storageFile: path.join(appPaths.root, "local-agents.json"),
    service: localAgentService,
  });
  registerApplicationSkillActivationIpcHandlers(
    secureIpcMain,
    appPaths.userConfigFile,
    appPaths.workspaces,
  );
  registerApplicationSkillRuntimeIpcHandlers(
    secureIpcMain,
    appPaths.userConfigFile,
    appPaths.workspaces,
    path.join(appPaths.root, "application-skill-trust-grants.json"),
    path.join(appPaths.root, "application-skill-environments"),
  );
  registerApplicationSkillToolIpcHandlers(
    secureIpcMain,
    appPaths.userConfigFile,
    appPaths.workspaces,
    path.join(appPaths.root, "application-skill-trust-grants.json"),
    path.join(appPaths.root, "application-skill-environments"),
    path.join(appPaths.root, "task-artifacts"),
  );
  secureIpcMain.handle("protocol.version", () => ({ transport: "electron", version: "v1" }));
  secureIpcMain.handle("app.openPath", async (_event, payload: unknown) => {
    const requested = (payload ?? {}) as { path?: unknown; reveal?: unknown };
    if (typeof requested.path !== "string" || !requested.path.trim()) {
      throw new TypedError("E_VALIDATION", "缺少要打开的文件路径");
    }
    const target = path.resolve(requested.path.trim());
    const allowedRoots = [appPaths.root, app.getPath("downloads"), app.getPath("userData")];
    if (!allowedRoots.some((root) => isWithin(root, target))) {
      throw new TypedError("E_PERMISSION", "只能打开应用工作区或用户明确下载目录中的文件");
    }
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
      throw new TypedError("E_PERMISSION", "禁止打开符号链接路径");
    }
    if (requested.reveal === true) {
      shell.showItemInFolder(target);
      return { ok: true as const };
    }
    const error = await shell.openPath(target);
    if (error) throw new TypedError("E_SERVER", "打开路径失败", error);
    return { ok: true as const };
  });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  logger.info({ remoteCrashUpload: false }, "Main process ready");
}

void app
  .whenReady()
  .then(() =>
    runWithTrace({ traceId: `app-start-${process.pid}-${Date.now()}` }, () =>
      withSpan("app.bootstrap", async () => startApplication()),
    ),
  )
  .catch((error: unknown) => logger.fatal({ err: error }, "Main process startup failed"));

app.on("will-quit", () => {
  setSpanEmitter(undefined);
  fileSink?.close();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
