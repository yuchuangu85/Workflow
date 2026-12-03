import { allowedDesktopPath } from "./desktop-open-path";
import { readConfiguredDownloadRoot } from "./log-download-handlers";
// Electron 主进程：窗口安全策略与 IPC 安全边界。
import { app, BrowserWindow, crashReporter, dialog, ipcMain, powerMonitor, safeStorage, shell } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { CHANNELS, TypedError } from "@jira/shared-ipc";
import { FileSink, createLogger, runWithTrace, setSpanEmitter, withSpan } from "@jira/shared-telemetry";
import { registerIpcHandlers } from "./handlers";
import { confirmFixDecision } from "./jira-fix-confirmation";
import { createElectronVaultKeyProtector } from "./electron-vault";
import { cspFor } from "./renderer-security";
import { agentHome, workspacePaths } from "@jira/core-config";
import { registerSkillRootIpcHandlers } from "./skill-root-ipc";
import { registerApplicationSkillActivationIpcHandlers } from "./application-skill-activation-ipc";
import { registerApplicationSkillRuntimeIpcHandlers } from "./application-skill-runtime-ipc";
import { registerApplicationSkillToolIpcHandlers } from "./application-skill-tool-ipc";
import { registerLocalAgentIpcHandlers } from "./local-agent-ipc";
import { LocalAgentService } from "./local-agent-service";
import { attachDesktopHost, claimApplicationHost } from "./external-host";
import { registerAttachedHostIpcHandlers } from "./external-host-client";
import { EXTERNAL_GRANTS, ExternalOperationRegistry, parseExternalGrants } from "./external-operations";
import type { IpcMainHandlePort } from "./ipc-security";
import {
  createSecureBroadcast,
  createDrainingIpcMain,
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
let ownsApplicationHost = false;

powerMonitor.on("suspend", () => suspendScheduler?.());
powerMonitor.on("resume", () => resumeScheduler?.());

app.on("before-quit", (event) => {
  if (!closeMcpRuntime || mcpShutdownFinished) return;
  event.preventDefault();
  if (mcpShutdownStarted) return;
  mcpShutdownStarted = true;
  void closeMcpRuntime().then(() => {
    mcpShutdownFinished = true;
    app.quit();
  }).catch(() => {
    mcpShutdownStarted = false;
    logger.error("Runtime shutdown did not settle; application ownership retained");
  });
});

async function startApplication(): Promise<void> {
  const home = agentHome();
  let owner: ReturnType<typeof claimApplicationHost> | undefined;
  let attachment: Awaited<ReturnType<typeof attachDesktopHost>> | undefined;
  try {
    owner = claimApplicationHost(home, "desktop", {
      cli: parseExternalGrants(process.env.MX_AGENT_CLI_GRANTS),
      mcp: parseExternalGrants(process.env.MX_AGENT_MCP_GRANTS),
      desktop: parseExternalGrants(process.env.MX_AGENT_DESKTOP_GRANTS ?? EXTERNAL_GRANTS),
    });
    ownsApplicationHost = true;
  } catch (error) {
    if (!(error instanceof TypedError) || error.code !== "E_CONFLICT") throw error;
    attachment = await attachDesktopHost(home);
  }
  const runtimeState: {
    current?: ReturnType<typeof registerIpcHandlers>;
    renderer?: ReturnType<typeof createDrainingIpcMain>;
  } = {};
  let closeFlight: Promise<void> | undefined;
  closeMcpRuntime = () => {
    mcpShutdownStarted = true;
    return closeFlight ??= (async () => {
      const rendererDrained = runtimeState.renderer?.drain();
      await owner?.close();
      await rendererDrained;
      await runtimeState.current?.close();
      await owner?.release();
    })();
  };
  const trustedRenderer = createTrustedRendererGuard({
    trustedWebContentsIds: () =>
      new Set(BrowserWindow.getAllWindows().map((win) => win.webContents.id)),
    developmentUrl: process.env.MX_WEB_URL,
  });
  const secureIpcMain = createSecureIpcMain(ipcMain, {
    isTrustedSender: event => !mcpShutdownStarted && trustedRenderer(event),
    onInvocation: (record) =>
      fileSink?.write("renderer.ipc", {
        ts: new Date().toISOString(),
        level: record.status === "ok" ? "info" : "warn",
        logger: "renderer.ipc",
        msg: "Renderer IPC invocation",
        ...record,
      }),
  });
  const rendererIpcMain = createDrainingIpcMain(secureIpcMain);
  runtimeState.renderer = rendererIpcMain;
  if (attachment) {
    const localChannels = registerDesktopLocalIpcHandlers(rendererIpcMain, true);
    registerAttachedHostIpcHandlers(rendererIpcMain, attachment, localChannels);
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
    logger.info({ instance: attachment.status.instance, kind: attachment.status.kind }, "GUI attached to shared application host");
    return;
  }
  if (!owner) throw new Error("Application host ownership was not established");
  const externalOperations = new ExternalOperationRegistry();
  const handlerPort: IpcMainHandlePort = {
    handle: (channel, listener) => {
      externalOperations.handle(channel, listener);
      rendererIpcMain.handle(channel, listener);
    },
  };
  const broadcast = createBroadcast();
  const appPaths = workspacePaths(agentHome());
  const localAgentService = new LocalAgentService({
    storageFile: path.join(appPaths.root, "local-agents.json"),
  });
  const runtime = registerIpcHandlers(handlerPort, broadcast, {
    fileSink,
    isTrustedDesktopTaskRead: trustedRenderer,
    onAuditReady: audit => externalOperations.setAudit(audit),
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
    confirmTaskJiraDelivery: async approval => {
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      if (!parent || parent.isDestroyed() || mcpShutdownStarted || approval.signal.aborted) return false;
      const action = { commit: "创建本地提交", record: "保存 bugfix 记录", comment: "添加 Jira 评论", transition: "流转 Jira 工单" }[approval.effect];
      const result = await dialog.showMessageBox(parent, {
        type: "warning", title: approval.effect === "transition" ? "Jira Agent 第五期" : "Jira Agent 第四期", message: `只批准本次${action}？`,
        detail: `${approval.reviewText}\n\n授权摘要：${approval.intentHash}`,
        buttons: ["不执行", `批准${action}`], defaultId: 0, cancelId: 0, noLink: true, signal: approval.signal,
      });
      return result.response === 1 && !approval.signal.aborted && !mcpShutdownStarted;
    },
    confirmTaskJiraRepair: async approval => {
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      if (!parent || parent.isDestroyed() || mcpShutdownStarted || approval.signal.aborted) return false;
      const signal = AbortSignal.any([approval.signal, AbortSignal.timeout(90_000)]);
      const apply = approval.kind === "apply";
      const result = await dialog.showMessageBox(parent, {
        type: "warning", title: "Jira Agent 第三期",
        message: apply ? "批准在隔离工作区应用这一份补丁并执行验证？" : "允许将所选版本的源码和分析摘要发送给指定本机模型？",
        detail: [`工单：${approval.ticketKey} · 任务：${approval.taskId}`, `仓库：${approval.repositoryId}`, `基线：${approval.baseHead}`,
          ...approval.paths, `摘要 SHA-256：${approval.digest}`,
          ...(apply ? ["验证命令：", ...(approval.checks ?? []), "完整补丁：", approval.patch ?? ""] : [`目标：${approval.destination ?? "本机模型"}`]),
          "本次不会提交、推送或写 Jira。"].join("\n"),
        buttons: ["不执行", apply ? "批准应用并验证" : "仅允许本次生成"], defaultId: 0, cancelId: 0, noLink: true, signal,
      });
      return result.response === 1 && !signal.aborted && !mcpShutdownStarted;
    },
    confirmConversationModel: async approval => {
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const remaining = Date.parse(approval.expiresAt) - Date.now();
      if (!parent || parent.isDestroyed() || mcpShutdownStarted || approval.signal.aborted || !(remaining > 0)) return false;
      const signal = AbortSignal.any([approval.signal, AbortSignal.timeout(remaining)]);
      const result = await dialog.showMessageBox(parent, {
        type: "warning", title: "只读 Jira 会话", message: "允许将此回合的数据发送到指定的本机模型？",
        detail: [
          `工单：${approval.ticketKey} · 任务：${approval.taskId}`,
          `会话：${approval.conversationId} · 回合：${approval.turnId}`,
          `目标：${approval.provider} / ${approval.model} · ${approval.origin}`,
          `仅本轮问题、获准的有限历史（${approval.historyTurns} 轮）及公开分析依据；不含原始附件。不会执行工具或写入。`,
          `载荷：${approval.payloadBytes} 字节 · SHA-256：${approval.payloadSha256}`,
          `有效期至：${approval.expiresAt}`,
        ].join("\n"),
        buttons: ["不发送", "仅允许这一次"], defaultId: 0, cancelId: 0, noLink: true, signal,
      });
      return result.response === 1 && !signal.aborted && !mcpShutdownStarted;
    },
    confirmFixWrite: async plan => {
      const parent=BrowserWindow.getFocusedWindow()??BrowserWindow.getAllWindows()[0];
      const remaining=Date.parse(plan.expiresAt??"")-Date.now();
      if(!parent||parent.isDestroyed()||mcpShutdownStarted||!plan.canExecute||!plan.intentHash||!(remaining>0))return false;
      const gate={repair:"G1 隔离应用并验证",deliver:"G2 本地提交 → 修复记录 → Jira 评论",transition:"G4 独立 Jira 走单"}[plan.stage];
      const response=await dialog.showMessageBox(parent,{
        type:"warning",title:"Jira 受控写入",message:`${gate}：${plan.ticketKey}。是否批准这些精确动作？`,
        detail:[`任务：${plan.taskId} / r${plan.revision}`,...(plan.scope??[]),...plan.actions,
          ...(plan.patch?[`补丁 SHA-256：${plan.patch.sha256}`,...plan.patch.files,plan.patch.diff]:[]),
          `授权摘要：${plan.intentHash}`,`有效期至：${plan.expiresAt}`].join("\n"),
        buttons:["不执行","批准本次动作"],defaultId:0,cancelId:0,noLink:true,signal:AbortSignal.timeout(remaining),
      });
      return response.response===1 && !mcpShutdownStarted;
    },
    confirmFixPermission: (pending, decision) => confirmFixDecision(pending, decision, async options => {
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      if (!parent || parent.isDestroyed() || mcpShutdownStarted)
        throw new TypedError("E_PERMISSION", "请打开宿主桌面窗口完成原生确认；待办未消费");
      return dialog.showMessageBox(parent, options);
    }),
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
  runtimeState.current = runtime;
  suspendScheduler = () => runtime.suspend();
  resumeScheduler = () => runtime.resume();
  registerSkillRootIpcHandlers(handlerPort, appPaths.userConfigFile, broadcast);
  registerLocalAgentIpcHandlers(handlerPort, {
    storageFile: path.join(appPaths.root, "local-agents.json"),
    service: localAgentService,
  });
  registerApplicationSkillActivationIpcHandlers(
    handlerPort,
    appPaths.userConfigFile,
    appPaths.workspaces,
  );
  registerApplicationSkillRuntimeIpcHandlers(
    handlerPort,
    appPaths.userConfigFile,
    appPaths.workspaces,
    path.join(appPaths.root, "application-skill-trust-grants.json"),
    path.join(appPaths.root, "application-skill-environments"),
  );
  registerApplicationSkillToolIpcHandlers(
    handlerPort,
    appPaths.userConfigFile,
    appPaths.workspaces,
    path.join(appPaths.root, "application-skill-trust-grants.json"),
    path.join(appPaths.root, "application-skill-environments"),
    path.join(appPaths.root, "task-artifacts"),
  );
  registerDesktopLocalIpcHandlers(rendererIpcMain);
  await owner.listen(externalOperations);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  logger.info({ remoteCrashUpload: false }, "Main process ready");
}

function registerDesktopLocalIpcHandlers(port: IpcMainHandlePort, attached = false): ReadonlySet<string> {
  const appPaths = workspacePaths(agentHome());
  port.handle("protocol.version", () => ({
    transport: "electron",
    version: "v1",
    eventMode: attached ? "snapshot" : "push",
  }));
  port.handle("app.openPath", async (_event, payload: unknown) => {
    const requested = (payload ?? {}) as { path?: unknown; reveal?: unknown };
    if (typeof requested.path !== "string" || !requested.path.trim()) {
      throw new TypedError("E_VALIDATION", "缺少要打开的文件路径");
    }
    const allowedRoots = [
      appPaths.root, app.getPath("downloads"), app.getPath("userData"),
      readConfiguredDownloadRoot(appPaths.userConfigFile, path.join(appPaths.root, "downloads")),
    ];
    const target = allowedDesktopPath(requested.path.trim(), allowedRoots);
    if (requested.reveal === true) {
      shell.showItemInFolder(target);
      return { ok: true as const };
    }
    const error = await shell.openPath(target);
    if (error) throw new TypedError("E_SERVER", "打开路径失败", error);
    return { ok: true as const };
  });
  port.handle(CHANNELS.repo.selectDirectory, async () => {
    const result = await dialog.showOpenDialog({
      title: "选择本地源码目录",
      buttonLabel: "选择此目录",
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  return new Set(["protocol.version", "app.openPath", CHANNELS.repo.selectDirectory]);
}

void app
  .whenReady()
  .then(() =>
    runWithTrace({ traceId: `app-start-${process.pid}-${Date.now()}` }, () =>
      withSpan("app.bootstrap", async () => startApplication()),
    ),
  )
  .catch(async (error: unknown) => {
    logger.fatal({ err: error }, "Main process startup failed");
    await closeMcpRuntime?.();
    mcpShutdownFinished = true;
    await dialog.showMessageBox({
      type: "error",
      title: "应用宿主启动失败",
      message: error instanceof Error ? error.message : String(error),
      buttons: ["关闭"],
    });
    app.quit();
  });

app.on("will-quit", () => {
  setSpanEmitter(undefined);
  fileSink?.close();
});

app.on("window-all-closed", () => {
  if (ownsApplicationHost && !mcpShutdownStarted) {
    // This is still the Electron owner's process lifetime, not an independent daemon.
    logger.info("Last window closed; shared host remains active until explicit application quit");
    return;
  }
  if (process.platform !== "darwin") app.quit();
});
