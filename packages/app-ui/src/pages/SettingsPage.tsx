import { useEffect, useRef, useState } from "react";
import type {
  CaseCleanupConfirmationResponse,
  CaseCleanupCreateResponse,
  CaseLibraryMetrics,
  CaseCleanupPlanView,
  CaseCleanupPreviewResponse,
  DataLifecycleManualCleanupConfirmation,
  DataLifecycleManualCleanupKind,
  DataLifecycleManualCleanupPreview,
  DataLifecycleStorageByteEstimateBasis,
  DataLifecycleStorageKind,
  DataLifecycleStorageSummary,
} from "@jira/shared-ipc";
import { useTranslation } from "react-i18next";
import { readThemePreference, saveThemePreference, type ThemePreference } from "../theme";
import type { IpcBridge, SchedulerJobStatus } from "../bridge";
import { changeAppLanguage, normalizeLanguage, type AppLanguage } from "../i18n";

type SettingsModuleId =
  | "general"
  | "source"
  | "integrations"
  | "logs"
  | "reports"
  | "case-library"
  | "data"
  | "advanced";

const SETTINGS_MODULES: Array<{
  id: SettingsModuleId;
  label: string;
  description: string;
  icon: string;
}> = [
  { id: "general", label: "通用", description: "工作区与启动行为", icon: "⚙" },
  { id: "source", label: "源码", description: "本地源码路径与定位", icon: "⌘" },
  { id: "logs", label: "日志下载与管理", description: "下载路径与日志文件", icon: "▤" },
  { id: "reports", label: "报告导出", description: "报告保存路径", icon: "▥" },
  { id: "case-library", label: "案例库", description: "治理与使用指标", icon: "◫" },
  { id: "data", label: "数据与隐私", description: "本地数据、凭证与备份", icon: "▣" },
  { id: "advanced", label: "高级", description: "诊断与开发选项", icon: "⌁" },
];

const STORAGE_KIND_LABELS: Record<DataLifecycleStorageKind, string> = {
  logs: "日志",
  audit: "审计记录",
  tickets: "工单数据",
  attachments: "自动下载附件",
  workspaces: "任务工作区",
  "repository-clones": "仓库副本",
  "source-index": "源码索引",
  reports: "报告",
  cases: "案例库",
  backups: "备份",
  diagnostics: "诊断包",
  preferences: "偏好设置",
};

function projectCaseLibraryMetrics(value: unknown): CaseLibraryMetrics {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("案例库指标响应无效");
  }
  const source = value as Record<string, unknown>;
  const object = (key: string): Record<string, unknown> => {
    const item = source[key];
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("案例库指标响应无效");
    return item as Record<string, unknown>;
  };
  const integer = (record: Record<string, unknown>, key: string): number => {
    const item = record[key];
    if (!Number.isSafeInteger(item) || (item as number) < 0) throw new Error("案例库指标响应无效");
    return item as number;
  };
  const timestamp = (record: Record<string, unknown>, key: string, nullable = false): string | null => {
    const item = record[key];
    if (nullable && item === null) return null;
    if (typeof item !== "string" || !Number.isFinite(Date.parse(item))) throw new Error("案例库指标响应无效");
    return item;
  };
  const bySource = object("bySource");
  const byStatus = object("byStatus");
  const byOutcome = object("byOutcome");
  const quality = object("quality");
  const timestamps = object("timestamps");
  return {
    generatedAt: timestamp(source, "generatedAt")!,
    recentHitWindowDays: integer(source, "recentHitWindowDays"),
    recentHitSince: timestamp(source, "recentHitSince")!,
    totalCount: integer(source, "totalCount"),
    builtinCount: integer(source, "builtinCount"),
    nonBuiltinCount: integer(source, "nonBuiltinCount"),
    bySource: {
      builtin: integer(bySource, "builtin"),
      auto: integer(bySource, "auto"),
      manual: integer(bySource, "manual"),
    },
    byStatus: {
      active: integer(byStatus, "active"),
      needsReview: integer(byStatus, "needsReview"),
      excluded: integer(byStatus, "excluded"),
    },
    byOutcome: {
      verified: integer(byOutcome, "verified"),
      rejected: integer(byOutcome, "rejected"),
      aborted: integer(byOutcome, "aborted"),
      other: integer(byOutcome, "other"),
    },
    quality: {
      negative: integer(quality, "negative"),
      neutral: integer(quality, "neutral"),
      positive: integer(quality, "positive"),
    },
    reviewRequiredCount: integer(source, "reviewRequiredCount"),
    totalHitCount: integer(source, "totalHitCount"),
    recentlyHitCount: integer(source, "recentlyHitCount"),
    timestamps: {
      oldestCreatedAt: timestamp(timestamps, "oldestCreatedAt", true),
      newestCreatedAt: timestamp(timestamps, "newestCreatedAt", true),
      oldestUpdatedAt: timestamp(timestamps, "oldestUpdatedAt", true),
      newestUpdatedAt: timestamp(timestamps, "newestUpdatedAt", true),
      oldestHitAt: timestamp(timestamps, "oldestHitAt", true),
      newestHitAt: timestamp(timestamps, "newestHitAt", true),
    },
  };
}

const OPTIONS: Array<{
  value: ThemePreference;
  label: string;
  description: string;
  icon: string;
}> = [
  { value: "system", label: "跟随系统", description: "自动匹配 macOS 外观", icon: "◐" },
  { value: "light", label: "亮色模式", description: "始终使用浅色外观", icon: "☼" },
  { value: "dark", label: "暗色模式", description: "始终使用深色外观", icon: "◑" },
];

interface SettingsPageProps {
  bridge?: IpcBridge;
  onNavigate?: (page: string) => void;
  initialModule?: SettingsModuleId;
  onBackToFlow?: () => void;
}

interface SourceRepositoryStatus {
  head: string | null;
  lastFetchAt: string | null;
  stale: boolean;
  staleReason?: string | null;
  staleSince?: string | null;
}

interface SourceIndexStatus {
  head?: string | null;
  builtAt?: string | null;
  symbols?: number;
  vectors?: number;
  files?: number;
  symbolOnly?: boolean;
  warnings?: string[];
}

interface SourceRepository {
  id: string;
  name?: string;
  kind?: "local" | "remote";
  path?: string;
  url?: string;
  branch?: string;
  enabled: boolean;
  status?: SourceRepositoryStatus;
  index?: SourceIndexStatus | null;
}

function displayTimestamp(value?: string | null): string {
  return value ? value.replace("T", " ").replace(/\.\d{3}Z$/, " UTC") : "未记录";
}

interface DownloadLogConfig {
  root: string;
  configured: boolean;
}

interface DownloadEngineStatus {
  engine: "aria2" | "builtin";
  aria2Available: boolean;
  description: string;
}

interface DownloadLogFile {
  id: string;
  ticketKey: string;
  name: string;
  relativePath: string;
  size: number;
  modifiedAt: string;
}

interface ReportConfig {
  root: string;
  configured: boolean;
}

interface ProjectConfigView {
  scope: "project";
  source: "loaded" | "fallback";
  path: string;
  exists: boolean;
  config: Record<string, unknown>;
  warnings: Array<{ path: string; message: string }>;
  projectApproval?: {
    state: "not-configured" | "pending" | "approved" | "changed";
    path?: string;
    fingerprint?: string;
    approvedAt?: string;
  };
}

interface DiagnosticExportResult {
  path: string;
  format: "zip";
  manifestEntry: "manifest.json";
  missing: Array<{ component: string; reason: string }>;
}

export function SettingsPage({
  bridge,
  onNavigate,
  initialModule,
  onBackToFlow,
}: SettingsPageProps = {}): JSX.Element {
  const { t, i18n } = useTranslation();
  const language = normalizeLanguage(i18n.resolvedLanguage ?? i18n.language);
  const setLanguage = (next: AppLanguage): void => {
    void changeAppLanguage(next);
  };
  const [activeModule, setActiveModule] = useState<SettingsModuleId>(initialModule ?? "general");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [projectConfigView, setProjectConfigView] = useState<ProjectConfigView | null>(null);
  const [projectConfigMessage, setProjectConfigMessage] = useState("");
  const [projectConfigBusy, setProjectConfigBusy] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(() => readThemePreference());
  const [systemDark, setSystemDark] = useState(() =>
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );
  const [sourceRepositories, setSourceRepositories] = useState<SourceRepository[]>([]);
  const [sourcePath, setSourcePath] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [sourceMessage, setSourceMessage] = useState("");
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceAction, setSourceAction] = useState<string | null>(null);
  const [downloadLogRoot, setDownloadLogRoot] = useState("");
  const [downloadLogs, setDownloadLogs] = useState<DownloadLogFile[]>([]);
  const [selectedDownloadLogs, setSelectedDownloadLogs] = useState<Set<string>>(new Set());
  const [downloadLogMessage, setDownloadLogMessage] = useState("");
  const [downloadLogBusy, setDownloadLogBusy] = useState(false);
  const [downloadEngine, setDownloadEngine] = useState<DownloadEngineStatus | null>(null);
  const [reportRoot, setReportRoot] = useState("");
  const [reportMessage, setReportMessage] = useState("");
  const [reportBusy, setReportBusy] = useState(false);
  const [dataBackupMessage, setDataBackupMessage] = useState("");
  const [dataBackupBusy, setDataBackupBusy] = useState(false);
  const [storageSummary, setStorageSummary] = useState<DataLifecycleStorageSummary | null>(null);
  const [storageSummaryMessage, setStorageSummaryMessage] = useState("");
  const [manualCleanupPreview, setManualCleanupPreview] = useState<DataLifecycleManualCleanupPreview | null>(null);
  const [manualCleanupSelection, setManualCleanupSelection] = useState<Set<string>>(new Set());
  const [manualCleanupBusy, setManualCleanupBusy] = useState(false);
  const [manualCleanupMessage, setManualCleanupMessage] = useState("");
  const [workspaceCleanup, setWorkspaceCleanup] = useState<{
    planId: string; status: string; totalBytes: number; targets: Array<{ id: string; metadata?: { path?: string } }>; lastError?: string;
  } | null>(null);
  const [workspaceCleanupBusy, setWorkspaceCleanupBusy] = useState(false);
  const [workspaceCleanupMessage, setWorkspaceCleanupMessage] = useState("");
  const [caseLibraryMetrics, setCaseLibraryMetrics] = useState<CaseLibraryMetrics | null>(null);
  const caseLibraryRequestGeneration = useRef(0);
  const [caseLibraryLoading, setCaseLibraryLoading] = useState(false);
  const [caseLibraryError, setCaseLibraryError] = useState("");
  const [caseCleanupPreview, setCaseCleanupPreview] = useState<CaseCleanupPreviewResponse | null>(null);
  const [caseCleanupPlan, setCaseCleanupPlan] = useState<CaseCleanupPlanView | null>(null);
  const [caseCleanupLoaded, setCaseCleanupLoaded] = useState(false);
  const [caseCleanupBusy, setCaseCleanupBusy] = useState(false);
  const [caseCleanupMessage, setCaseCleanupMessage] = useState("");
  const [caseCleanupError, setCaseCleanupError] = useState("");
  const [schedulerJobs, setSchedulerJobs] = useState<SchedulerJobStatus[]>([]);
  const [schedulerMessage, setSchedulerMessage] = useState("");
  const [schedulerBusyJobId, setSchedulerBusyJobId] = useState<string | null>(null);
  const [diagnosticBusy, setDiagnosticBusy] = useState(false);
  const [diagnosticMessage, setDiagnosticMessage] = useState("");
  const [diagnosticPath, setDiagnosticPath] = useState("");

  useEffect(() => {
    if (initialModule) setActiveModule(initialModule);
  }, [initialModule]);

  useEffect(() => {
    if (activeModule !== "general" || !bridge) return;
    let active = true;
    setProjectConfigMessage("");
    void Promise.all([
      bridge.invoke("config.get", { scope: "user" }),
      bridge.invoke("config.get", { scope: "project" }),
    ]).then(([userResult, projectResult]) => {
      if (!active) return;
      if (userResult.ok) {
        const config = (userResult.data as { config?: { workspace?: { root?: unknown } } }).config;
        setWorkspaceRoot(typeof config?.workspace?.root === "string" ? config.workspace.root : "");
      }
      if (projectResult.ok) {
        setProjectConfigView(projectResult.data as ProjectConfigView);
      } else {
        setProjectConfigView(null);
        if (projectResult.error?.code !== "E_NOT_FOUND") {
          setProjectConfigMessage(projectResult.error?.message ?? "读取项目配置失败");
        }
      }
    });
    return () => {
      active = false;
    };
  }, [activeModule, bridge]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = (event: MediaQueryListEvent): void => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (activeModule !== "source" || !bridge) return;
    let active = true;
    void bridge.invoke("repo.list", {}).then((result) => {
      if (!active) return;
      if (result.ok) setSourceRepositories(result.data as SourceRepository[]);
      else setSourceMessage(result.error?.message ?? "读取源码配置失败");
    });
    return () => {
      active = false;
    };
  }, [activeModule, bridge]);

  useEffect(() => {
    if (activeModule !== "logs" || !bridge) return;
    let active = true;
    void Promise.all([
      bridge.invoke("logDownload.getConfig", {}),
      bridge.invoke("logDownload.list", {}),
      bridge.invoke("download.engineStatus", {}),
    ]).then(([configResult, filesResult, engineResult]) => {
      if (!active) return;
      if (configResult.ok) setDownloadLogRoot((configResult.data as DownloadLogConfig).root);
      else setDownloadLogMessage(configResult.error?.message ?? "读取日志下载路径失败");
      if (filesResult.ok) setDownloadLogs(filesResult.data as DownloadLogFile[]);
      else setDownloadLogMessage(filesResult.error?.message ?? "读取已下载日志失败");
      if (engineResult.ok) setDownloadEngine(engineResult.data as DownloadEngineStatus);
    });
    return () => {
      active = false;
    };
  }, [activeModule, bridge]);

  useEffect(() => {
    if (activeModule !== "reports" || !bridge) return;
    let active = true;
    void bridge.invoke("report.getConfig", {}).then((result) => {
      if (!active) return;
      if (result.ok) setReportRoot((result.data as ReportConfig).root);
      else setReportMessage(result.error?.message ?? "读取报告导出路径失败");
    });
    return () => {
      active = false;
    };
  }, [activeModule, bridge]);

  useEffect(() => {
    if (activeModule !== "advanced" || !bridge) return;
    let active = true;
    void bridge.invoke("scheduler.status", {}).then((result) => {
      if (!active) return;
      if (result.ok) setSchedulerJobs(result.data as SchedulerJobStatus[]);
      else setSchedulerMessage(result.error?.message ?? "读取调度状态失败");
    });
    const unsubscribe = bridge.on("scheduler.status_changed", (payload) => {
      if (!active || !payload || typeof payload !== "object") return;
      const status = payload as SchedulerJobStatus;
      if (typeof status.id !== "string") return;
      setSchedulerJobs((jobs) => {
        const index = jobs.findIndex((job) => job.id === status.id);
        return index < 0 ? [...jobs, status] : jobs.map((job) => job.id === status.id ? status : job);
      });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [activeModule, bridge]);

  const selectTheme = (preference: ThemePreference): void => {
    setTheme(preference);
    saveThemePreference(preference);
  };

  const setSchedulerEnabled = async (job: SchedulerJobStatus): Promise<void> => {
    if (!bridge) return;
    setSchedulerBusyJobId(job.id);
    setSchedulerMessage("");
    const result = await bridge.invoke("scheduler.setEnabled", { jobId: job.id, enabled: !job.enabled });
    if (result.ok) {
      const next = result.data as SchedulerJobStatus;
      setSchedulerJobs((jobs) => jobs.map((item) => item.id === next.id ? next : item));
    } else {
      setSchedulerMessage(result.error?.message ?? "更新调度任务失败");
    }
    setSchedulerBusyJobId(null);
  };

  const saveWorkspaceRoot = async (): Promise<void> => {
    if (!bridge || !workspaceRoot.trim()) return;
    setProjectConfigBusy(true);
    setProjectConfigMessage("");
    const result = await bridge.invoke("config.set", {
      scope: "user",
      patch: { workspace: { root: workspaceRoot.trim() } },
    });
    if (result.ok) {
      setProjectConfigMessage("工作区路径已保存；正在重新读取项目配置。");
      const project = await bridge.invoke("config.get", { scope: "project" });
      if (project.ok) setProjectConfigView(project.data as ProjectConfigView);
      else setProjectConfigMessage(project.error?.message ?? "项目配置尚不可用");
    } else {
      setProjectConfigMessage(result.error?.message ?? "保存工作区路径失败");
    }
    setProjectConfigBusy(false);
  };

  const approveProjectConfig = async (): Promise<void> => {
    if (!bridge || !projectConfigView?.projectApproval?.fingerprint) return;
    setProjectConfigBusy(true);
    setProjectConfigMessage("");
    const result = await bridge.invoke("config.approveProject", {
      fingerprint: projectConfigView.projectApproval.fingerprint,
    });
    if (result.ok) {
      setProjectConfigView((result.data as { view: ProjectConfigView }).view);
      setProjectConfigMessage("项目配置指纹已确认。");
    } else {
      setProjectConfigMessage(result.error?.message ?? "确认项目配置失败");
    }
    setProjectConfigBusy(false);
  };

  const module = SETTINGS_MODULES.find((item) => item.id === activeModule)!;

  const loadSourceRepositories = async (): Promise<void> => {
    if (!bridge) return;
    const result = await bridge.invoke("repo.list", {});
    if (result.ok) setSourceRepositories(result.data as SourceRepository[]);
    else setSourceMessage(result.error?.message ?? "读取源码配置失败");
  };

  const selectSourceDirectory = async (): Promise<void> => {
    if (!bridge) return;
    setSourceBusy(true);
    setSourceMessage("");
    const result = await bridge.invoke("repo.selectDirectory", {});
    if (result.ok) {
      const selectedPath = typeof result.data === "string" ? result.data : "";
      if (selectedPath) {
        setSourcePath(selectedPath);
        setSourceMessage(`已选择源码目录：${selectedPath}`);
      }
    } else {
      setSourceMessage(result.error?.message ?? "打开系统目录选择器失败");
    }
    setSourceBusy(false);
  };

  const addSourceRepository = async (): Promise<void> => {
    if (!bridge) return;
    setSourceBusy(true);
    setSourceMessage("");
    const result = await bridge.invoke("repo.add", { path: sourcePath, name: sourceName });
    if (result.ok) {
      setSourcePath("");
      setSourceName("");
      setSourceMessage("源码路径已保存");
      await loadSourceRepositories();
    } else {
      setSourceMessage(result.error?.message ?? "保存源码路径失败");
    }
    setSourceBusy(false);
  };

  const removeSourceRepository = async (id: string): Promise<void> => {
    if (!bridge) return;
    setSourceBusy(true);
    setSourceMessage("");
    const result = await bridge.invoke("repo.remove", { id });
    if (result.ok) {
      setSourceMessage("源码路径已移除");
      await loadSourceRepositories();
    } else {
      setSourceMessage(result.error?.message ?? "移除源码路径失败");
    }
    setSourceBusy(false);
  };

  const runSourceAction = async (
    repository: SourceRepository,
    action: "sync" | "build" | "clear",
    allowLargeVectors = false,
  ): Promise<void> => {
    if (!bridge) return;
    const actionKey = `${action}:${repository.id}`;
    const actionLabel = action === "sync" ? "同步" : action === "build" ? "构建索引" : "清理索引";
    setSourceAction(actionKey);
    setSourceMessage("");
    const result = await bridge.invoke(
      action === "sync" ? "repo.sync" : action === "build" ? "index.build" : "index.clear",
      action === "sync"
        ? { id: repository.id }
        : action === "build"
          ? { repoId: repository.id, ...(allowLargeVectors ? { allowLargeVectors: true } : {}) }
          : { repoId: repository.id },
    );
    if (result.ok) {
      const syncStatus = result.data as { stale?: boolean; staleReason?: string | null } | undefined;
      const clearResult = result.data as { cleared?: boolean } | undefined;
      if (action === "clear" && clearResult?.cleared === false) {
        setSourceMessage(`${repository.name ?? repository.id} 索引已不存在，未执行清理`);
      } else if (action === "sync" && syncStatus?.stale) {
        setSourceMessage(
          `${repository.name ?? repository.id} 同步未完成：${syncStatus.staleReason ?? "已降级到旧快照"}`,
        );
      } else {
        setSourceMessage(`${repository.name ?? repository.id} ${actionLabel}完成`);
      }
      await loadSourceRepositories();
    } else {
      setSourceMessage(
        `${repository.name ?? repository.id} ${actionLabel}失败：${result.error?.message ?? "未知错误"}`,
      );
    }
    setSourceAction(null);
  };

  const loadDownloadLogs = async (): Promise<void> => {
    if (!bridge) return;
    const result = await bridge.invoke("logDownload.list", {});
    if (result.ok) setDownloadLogs(result.data as DownloadLogFile[]);
    else setDownloadLogMessage(result.error?.message ?? "读取已下载日志失败");
  };

  const saveDownloadLogRoot = async (): Promise<void> => {
    if (!bridge) return;
    setDownloadLogBusy(true);
    setDownloadLogMessage("");
    const result = await bridge.invoke("logDownload.saveConfig", { root: downloadLogRoot });
    if (result.ok) {
      setDownloadLogRoot((result.data as DownloadLogConfig).root);
      setDownloadLogMessage("日志下载路径已保存");
      setSelectedDownloadLogs(new Set());
      await loadDownloadLogs();
    } else {
      setDownloadLogMessage(result.error?.message ?? "保存日志下载路径失败");
    }
    setDownloadLogBusy(false);
  };

  const toggleDownloadLog = (relativePath: string): void => {
    setSelectedDownloadLogs((current) => {
      const next = new Set(current);
      if (next.has(relativePath)) next.delete(relativePath);
      else next.add(relativePath);
      return next;
    });
  };

  const toggleAllDownloadLogs = (): void => {
    setSelectedDownloadLogs((current) =>
      current.size === downloadLogs.length
        ? new Set()
        : new Set(downloadLogs.map((file) => file.relativePath)),
    );
  };

  const deleteSelectedDownloadLogs = async (): Promise<void> => {
    if (!bridge || selectedDownloadLogs.size === 0) return;
    setDownloadLogBusy(true);
    setDownloadLogMessage("");
    const paths = [...selectedDownloadLogs];
    const result = await bridge.invoke("logDownload.delete", { paths });
    if (result.ok) {
      const deleted = (result.data as { deleted?: string[] }).deleted ?? paths;
      setDownloadLogMessage(`已删除 ${deleted.length} 个日志文件`);
      setSelectedDownloadLogs(new Set());
      await loadDownloadLogs();
    } else {
      setDownloadLogMessage(result.error?.message ?? "删除日志文件失败");
    }
    setDownloadLogBusy(false);
  };

  const formatLogSize = (size: number): string => {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatStorageEstimate = (
    bytes: number,
    basis: DataLifecycleStorageByteEstimateBasis | undefined,
  ): string => {
    if (basis === "unknown") return "大小未知";
    if (basis === "mixed") return "混合口径，无法汇总";
    const formatted = formatLogSize(bytes);
    return basis === "logical-bytes" ? `${formatted}（序列化逻辑大小）` : formatted;
  };

  const storageSummaryText = (summary: DataLifecycleStorageSummary): string => {
    const prefix = `共 ${summary.totals.itemCount} 项`;
    const automatic = formatStorageEstimate(
      summary.totals.automaticDeletableBytes,
      summary.totals.automaticDeletableByteEstimateBasis ?? summary.totals.byteEstimateBasis,
    );
    if (summary.totals.byteEstimateBasis === "mixed") {
      return `${prefix}；总量为混合口径，无法汇总；自动可回收 ${automatic}。`;
    }
    if (summary.totals.byteEstimateBasis === "unknown") {
      return `${prefix}；总量未知；自动可回收 ${automatic}。`;
    }
    const total = formatStorageEstimate(summary.totals.totalBytes, summary.totals.byteEstimateBasis);
    return `${prefix}，${total}；自动可回收 ${automatic}。`;
  };

  const exportDataBackup = async (): Promise<void> => {
    if (!bridge) return;
    setDataBackupBusy(true);
    setDataBackupMessage("");
    const result = await bridge.invoke("dataBackup.export", {});
    if (result.ok) {
      const data = result.data as { canceled?: boolean; path?: string; fileCount?: number };
      setDataBackupMessage(
        data.canceled
          ? "已取消数据导出"
          : `已导出 ${data.fileCount ?? 0} 个应用数据文件：${data.path ?? ""}`,
      );
    } else {
      setDataBackupMessage(result.error?.message ?? "导出数据备份失败");
    }
    setDataBackupBusy(false);
  };

  const refreshCaseLibraryMetrics = async (): Promise<void> => {
    if (!bridge) return;
    const generation = ++caseLibraryRequestGeneration.current;
    setCaseLibraryLoading(true);
    setCaseLibraryError("");
    try {
      const result = await bridge.invoke("case.library.metrics", {});
      if (generation !== caseLibraryRequestGeneration.current) return;
      if (result.ok) {
        setCaseLibraryMetrics(projectCaseLibraryMetrics(result.data));
      } else {
        setCaseLibraryMetrics(null);
        setCaseLibraryError(result.error?.message ?? "读取案例库指标失败");
      }
    } catch (error) {
      if (generation !== caseLibraryRequestGeneration.current) return;
      setCaseLibraryMetrics(null);
      setCaseLibraryError(error instanceof Error ? error.message : "案例库指标响应无效");
    } finally {
      if (generation === caseLibraryRequestGeneration.current) setCaseLibraryLoading(false);
    }
  };

  const refreshStorageSummary = async (): Promise<void> => {
    if (!bridge) return;
    const result = await bridge.invoke("dataLifecycle.storageSummary", {});
    if (result.ok) {
      setStorageSummary(result.data as DataLifecycleStorageSummary);
      setStorageSummaryMessage("");
    } else {
      setStorageSummary(null);
      setStorageSummaryMessage(result.error?.message ?? "读取本地存储用量失败");
    }
  };

  const refreshManualCleanup = async (): Promise<void> => {
    if (!bridge) return;
    const result = await bridge.invoke("dataLifecycle.manualCleanup.preview", {});
    if (result.ok) {
      const preview = result.data as DataLifecycleManualCleanupPreview;
      setManualCleanupPreview(preview);
      setManualCleanupSelection((selected) => new Set([...selected].filter((handle) => preview.inventory.some((item) => item.handle === handle))));
      setManualCleanupMessage("");
    } else {
      setManualCleanupPreview(null);
      setManualCleanupSelection(new Set());
      setManualCleanupMessage(result.error?.message ?? "读取可手动清理项失败");
    }
  };

  const toggleManualCleanupSelection = (handle: string): void => {
    setManualCleanupSelection((current) => {
      const next = new Set(current);
      if (next.has(handle)) next.delete(handle);
      else next.add(handle);
      return next;
    });
  };

  const toggleManualCleanupKind = (kind: DataLifecycleManualCleanupKind): void => {
    if (!manualCleanupPreview) return;
    const handles = manualCleanupPreview.inventory
      .filter((item) => item.kind === kind)
      .map((item) => item.handle);
    setManualCleanupSelection((current) => {
      const next = new Set(current);
      const allSelected = handles.every((handle) => next.has(handle));
      for (const handle of handles) {
        if (allSelected) next.delete(handle);
        else next.add(handle);
      }
      return next;
    });
  };

  const confirmManualCleanup = async (): Promise<void> => {
    if (!bridge || !manualCleanupPreview || manualCleanupSelection.size === 0) return;
    const handles = [...manualCleanupSelection];
    const selectedReportCount = manualCleanupPreview.inventory.filter(
      (item) => item.kind === "reports" && manualCleanupSelection.has(item.handle),
    ).length;
    const selectedSourceIndexCount = manualCleanupPreview.inventory.filter(
      (item) => item.kind === "source-index" && manualCleanupSelection.has(item.handle),
    ).length;
    const fileResourceCount = handles.length - selectedSourceIndexCount;
    const confirmationMessage =
      selectedSourceIndexCount === handles.length
        ? `确认清理 ${selectedSourceIndexCount} 个源码索引？索引可按需重建，不会创建恢复备份，也不会删除源码、仓库配置或仓库副本。`
        : selectedReportCount === handles.length
          ? `确认清理 ${selectedReportCount} 份默认应用报告？报告输出不是缓存，可能无法重新生成。清理前会创建恢复备份。`
          : selectedReportCount > 0
            ? `确认清理 ${handles.length} 个应用托管项目（其中 ${selectedReportCount} 份为默认应用报告）？报告输出不是缓存，可能无法重新生成。${fileResourceCount > 0 ? "文件资源会先创建恢复备份。" : ""}`
            : selectedSourceIndexCount > 0
              ? `确认清理 ${handles.length} 个应用托管项目？仅 ${fileResourceCount} 个文件资源会创建恢复备份；源码索引可按需重建。`
              : `确认清理 ${handles.length} 个应用托管缓存项目？清理前会创建恢复备份。`;
    if (!window.confirm(confirmationMessage)) return;
    setManualCleanupBusy(true);
    setManualCleanupMessage("");
    const result = await bridge.invoke("dataLifecycle.manualCleanup.confirm", {
      inventoryDigest: manualCleanupPreview.inventoryDigest,
      handles,
      confirmed: true,
    });
    if (result.ok) {
      const confirmation = result.data as DataLifecycleManualCleanupConfirmation;
      setManualCleanupMessage(
        `已清理 ${confirmation.erasedCount} 项；已知文件体积估计为 ${formatLogSize(confirmation.totalBytes)}，不代表实际释放的磁盘空间。`,
      );
      setManualCleanupSelection(new Set());
      await Promise.all([refreshManualCleanup(), refreshStorageSummary()]);
    } else {
      setManualCleanupMessage(result.error?.message ?? "手动清理失败；已重新读取当前精确清单。");
      await refreshManualCleanup();
    }
    setManualCleanupBusy(false);
  };

  const refreshWorkspaceCleanup = async (): Promise<void> => {
    if (!bridge) return;
    const result = await bridge.invoke("dataLifecycle.workspaceCleanup.pending", {});
    if (result.ok) setWorkspaceCleanup((result.data as typeof workspaceCleanup) ?? null);
    else setWorkspaceCleanupMessage(result.error?.message ?? "读取待清理工作区失败");
  };

  const resolveWorkspaceCleanup = async (action: "confirm" | "cancel"): Promise<void> => {
    if (!bridge || !workspaceCleanup) return;
    if (action === "confirm" && !window.confirm(`确认清理 ${workspaceCleanup.targets.length} 个工作区？此操作会删除所列工作区。`)) return;
    setWorkspaceCleanupBusy(true);
    setWorkspaceCleanupMessage("");
    const channel = action === "confirm"
      ? "dataLifecycle.workspaceCleanup.confirm"
      : "dataLifecycle.workspaceCleanup.cancel";
    const result = await bridge.invoke(channel, {
      planId: workspaceCleanup.planId,
      itemIds: workspaceCleanup.targets.map((item) => item.id),
      ...(action === "confirm" ? { confirmed: true } : {}),
    });
    if (result.ok) {
      const next = action === "confirm" ? null : (result.data as typeof workspaceCleanup);
      setWorkspaceCleanup(next);
      setWorkspaceCleanupMessage(action === "confirm" ? "工作区清理已完成。" : "已取消本次工作区清理计划。");
    } else {
      setWorkspaceCleanupMessage(result.error?.message ?? "工作区清理操作失败");
      await refreshWorkspaceCleanup();
    }
    setWorkspaceCleanupBusy(false);
  };

  const formatCaseCleanupError = (
    error: { code: string; message: string } | undefined,
    fallback: string,
  ): string => error ? `[${error.code}] ${error.message}` : fallback;

  const refreshCaseCleanup = async (): Promise<void> => {
    if (!bridge) return;
    const [pendingResult, previewResult] = await Promise.all([
      bridge.invoke("case.cleanup.pending", {}),
      bridge.invoke("case.cleanup.preview", {}),
    ]);
    const errors: string[] = [];
    if (pendingResult.ok) setCaseCleanupPlan((pendingResult.data as CaseCleanupPlanView | null) ?? null);
    else errors.push(formatCaseCleanupError(pendingResult.error, "读取待确认案例清理计划失败"));
    if (previewResult.ok) setCaseCleanupPreview(previewResult.data as CaseCleanupPreviewResponse);
    else errors.push(formatCaseCleanupError(previewResult.error, "读取案例清理安全预览失败"));
    if (errors.length > 0) setCaseCleanupError(errors.join("；"));
    setCaseCleanupLoaded(true);
  };

  const createCaseCleanupPlan = async (): Promise<void> => {
    if (!bridge || caseCleanupPlan) return;
    setCaseCleanupBusy(true);
    setCaseCleanupMessage("");
    setCaseCleanupError("");
    const result = await bridge.invoke("case.cleanup.create", {
      staleDays: caseCleanupPreview?.staleDays ?? 180,
    });
    if (result.ok) {
      const response = result.data as CaseCleanupCreateResponse;
      if (response.status === "backup_cancelled") {
        setCaseCleanupMessage("已取消完整数据备份，未创建案例清理计划。");
      } else {
        setCaseCleanupPlan(response.plan);
        setCaseCleanupMessage("完整数据备份已完成，案例清理计划已创建。请核对候选项后再确认。");
      }
    } else {
      setCaseCleanupError(formatCaseCleanupError(result.error, "创建案例清理计划失败"));
      if (result.error?.code === "E_CONFLICT") await refreshCaseCleanup();
    }
    setCaseCleanupBusy(false);
  };

  const confirmCaseCleanupPlan = async (): Promise<void> => {
    if (!bridge || !caseCleanupPlan || caseCleanupPlan.status !== "pending") return;
    if (!window.confirm(`确认清理 ${caseCleanupPlan.inventory.length} 个候选案例？此操作只处理当前清单中的案例。`)) return;
    setCaseCleanupBusy(true);
    setCaseCleanupMessage("");
    setCaseCleanupError("");
    const result = await bridge.invoke("case.cleanup.confirm", {
      planId: caseCleanupPlan.id,
      inventoryDigest: caseCleanupPlan.inventoryDigest,
      confirmed: true,
    });
    if (result.ok) {
      const response = result.data as CaseCleanupConfirmationResponse;
      if (response.status === "inventory_changed") {
        setCaseCleanupError("[E_CONFLICT] 案例清理候选清单已变化，已重新加载最新计划与安全预览。");
        await refreshCaseCleanup();
      } else if (response.status === "cancelled") {
        setCaseCleanupMessage("案例清理计划已取消，未删除案例。");
        await refreshCaseCleanup();
      } else {
        setCaseCleanupPlan(null);
        setCaseCleanupMessage(`案例清理已完成，共删除 ${response.deletedCount} 个案例。`);
        await refreshCaseCleanup();
      }
    } else {
      setCaseCleanupError(formatCaseCleanupError(result.error, "确认案例清理失败"));
      if (result.error?.code === "E_CONFLICT") await refreshCaseCleanup();
    }
    setCaseCleanupBusy(false);
  };

  const cancelCaseCleanupPlan = async (): Promise<void> => {
    if (!bridge || !caseCleanupPlan || caseCleanupPlan.status !== "pending") return;
    setCaseCleanupBusy(true);
    setCaseCleanupMessage("");
    setCaseCleanupError("");
    const result = await bridge.invoke("case.cleanup.cancel", { planId: caseCleanupPlan.id });
    if (result.ok) {
      setCaseCleanupPlan(null);
      setCaseCleanupMessage("案例清理计划已取消，未删除案例。");
      await refreshCaseCleanup();
    } else {
      setCaseCleanupError(formatCaseCleanupError(result.error, "取消案例清理计划失败"));
      if (result.error?.code === "E_CONFLICT") await refreshCaseCleanup();
    }
    setCaseCleanupBusy(false);
  };

  useEffect(() => {
    if (activeModule !== "case-library") return;
    void refreshCaseLibraryMetrics();
    return () => {
      caseLibraryRequestGeneration.current += 1;
    };
  }, [activeModule, bridge]);

  useEffect(() => {
    if (activeModule !== "data") return;
    setCaseCleanupLoaded(false);
    setCaseCleanupError("");
    void Promise.all([refreshStorageSummary(), refreshManualCleanup(), refreshWorkspaceCleanup(), refreshCaseCleanup()]);
  }, [activeModule, bridge]);

  const importDataBackup = async (): Promise<void> => {
    if (!bridge) return;
    setDataBackupBusy(true);
    setDataBackupMessage("");
    const result = await bridge.invoke("dataBackup.import", {});
    if (result.ok) {
      const data = result.data as {
        canceled?: boolean;
        importedFiles?: number;
        restartRequired?: boolean;
      };
      setDataBackupMessage(
        data.canceled
          ? "已取消导入数据备份"
          : `已合并导入 ${data.importedFiles ?? 0} 个文件；本机未包含在备份中的数据已保留${data.restartRequired ? "，请重启应用以完整加载导入状态。" : "。"}`,
      );
    } else {
      setDataBackupMessage(result.error?.message ?? "导入数据备份失败");
    }
    setDataBackupBusy(false);
  };

  const exportDiagnostics = async (): Promise<void> => {
    if (!bridge) return;
    setDiagnosticBusy(true);
    setDiagnosticMessage("");
    const result = await bridge.invoke("diag.export", {});
    if (result.ok) {
      const data = result.data as DiagnosticExportResult;
      setDiagnosticPath(data.path);
      setDiagnosticMessage(
        data.missing.length === 0
          ? `已导出脱敏诊断包：${data.path}`
          : `已导出脱敏诊断包：${data.path}；缺项：${data.missing
              .map((item) => `${item.component}(${item.reason})`)
              .join("、")}`,
      );
    } else {
      setDiagnosticPath("");
      setDiagnosticMessage(result.error?.message ?? "导出诊断包失败");
    }
    setDiagnosticBusy(false);
  };

  const revealDiagnostic = async (): Promise<void> => {
    if (!bridge || !diagnosticPath) return;
    const result = await bridge.invoke("app.openPath", { path: diagnosticPath, reveal: true });
    if (!result.ok) setDiagnosticMessage(result.error?.message ?? "无法显示诊断包位置");
  };

  const selectReportDirectory = async (): Promise<void> => {
    if (!bridge) return;
    setReportBusy(true);
    setReportMessage("");
    const result = await bridge.invoke("report.selectDirectory", {});
    if (result.ok) {
      const selectedPath = typeof result.data === "string" ? result.data : "";
      if (selectedPath) {
        setReportRoot(selectedPath);
        setReportMessage(`已选择报告目录：${selectedPath}`);
      }
    } else {
      setReportMessage(result.error?.message ?? "打开系统目录选择器失败");
    }
    setReportBusy(false);
  };

  const saveReportRoot = async (): Promise<void> => {
    if (!bridge) return;
    setReportBusy(true);
    setReportMessage("");
    const result = await bridge.invoke("report.saveConfig", { root: reportRoot });
    if (result.ok) {
      setReportRoot((result.data as ReportConfig).root);
      setReportMessage("报告导出路径已保存");
    } else {
      setReportMessage(result.error?.message ?? "保存报告导出路径失败");
    }
    setReportBusy(false);
  };

  const renderModule = (): JSX.Element => {
    if (activeModule === "source") {
      return (
        <section className="settings-view-card" aria-labelledby="source-heading">
          <div className="settings-view-heading">
            <h3 id="source-heading">源码路径</h3>
            <p>配置本地或远程源码仓库，并查看同步与索引状态。任务读取仍只使用已启用的本地源码路径。</p>
          </div>
          <div className="settings-form">
            <label>
              <span>源码名称（可选）</span>
              <input
                aria-label="源码名称"
                value={sourceName}
                placeholder="例如：主应用"
                onChange={(event) => setSourceName(event.target.value)}
              />
            </label>
            <label>
              <span>源码路径 *</span>
              <input
                aria-label="源码路径"
                value={sourcePath}
                placeholder="/Users/me/Workspace/project"
                onChange={(event) => setSourcePath(event.target.value)}
              />
            </label>
          </div>
          {sourceMessage && (
            <p className="settings-feedback" role="status">
              {sourceMessage}
            </p>
          )}
          <div className="settings-actions">
            <button
              type="button"
              disabled={sourceBusy || !bridge}
              onClick={() => void selectSourceDirectory()}
            >
              选择源码文件夹…
            </button>
            <button
              type="button"
              className="primary"
              disabled={sourceBusy || !sourcePath.trim()}
              onClick={() => void addSourceRepository()}
            >
              {sourceBusy ? "处理中…" : "添加源码路径"}
            </button>
          </div>
          <div className="settings-row-list" aria-label="已配置源码路径">
            {sourceRepositories.length === 0 ? (
              <p className="muted">尚未配置源码路径。</p>
            ) : (
              sourceRepositories.map((repository) => {
                const repoStatus = repository.status;
                const indexStatus = repository.index;
                const syncing = sourceAction === `sync:${repository.id}`;
                const building = sourceAction === `build:${repository.id}`;
                const clearing = sourceAction === `clear:${repository.id}`;
                return (
                  <div className="settings-row" key={repository.id}>
                    <div>
                      <strong>{repository.name ?? repository.id}</strong>
                      <p>{repository.path ?? repository.url ?? "未配置路径"}</p>
                      <p>
                        仓库：{repoStatus?.stale ? "已过期" : repository.kind === "remote" ? "已同步" : "本地"}
                        {repoStatus?.head ? ` · HEAD ${repoStatus.head.slice(0, 12)}` : ""}
                        {repoStatus?.lastFetchAt ? ` · 最近拉取 ${displayTimestamp(repoStatus.lastFetchAt)}` : ""}
                      </p>
                      {repoStatus?.stale && (
                        <p role="alert">
                          过期原因：{repoStatus.staleReason ?? "未知"} · 自 {displayTimestamp(repoStatus.staleSince)}
                        </p>
                      )}
                      <p>
                        索引：{indexStatus ? `${indexStatus.symbols ?? 0} symbols / ${indexStatus.vectors ?? 0} vectors` : "未构建"}
                        {indexStatus?.files !== undefined ? ` · ${indexStatus.files} files` : ""}
                        {indexStatus?.builtAt ? ` · ${displayTimestamp(indexStatus.builtAt)}` : ""}
                        {indexStatus?.symbolOnly ? " · 仅符号索引" : ""}
                      </p>
                      {(indexStatus?.warnings ?? []).map((warning) => (
                        <p role="alert" key={warning}>索引警告：{warning}</p>
                      ))}
                    </div>
                    <div className="settings-actions">
                      {repository.kind === "remote" && (
                        <button
                          type="button"
                          disabled={sourceBusy || sourceAction !== null}
                          onClick={() => void runSourceAction(repository, "sync")}
                        >
                          {syncing ? "同步中…" : "同步"}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={sourceBusy || sourceAction !== null}
                        onClick={() => void runSourceAction(repository, "build")}
                      >
                        {building ? "构建中…" : "构建索引"}
                      </button>
                      {indexStatus && (
                        <button
                          type="button"
                          disabled={sourceBusy || sourceAction !== null}
                          onClick={() => {
                            if (
                              window.confirm(
                                "只删除该仓库的本地源码索引，不会删除源码仓库、仓库配置或克隆缓存。确认继续？",
                              )
                            ) {
                              void runSourceAction(repository, "clear");
                            }
                          }}
                        >
                          {clearing ? "清理中…" : "清理索引"}
                        </button>
                      )}
                      {indexStatus?.symbolOnly && (
                        <button
                          type="button"
                          disabled={sourceBusy || sourceAction !== null}
                          onClick={() => {
                            if (
                              window.confirm(
                                "大型仓库向量索引会显著增加构建时间、内存和磁盘占用。确认继续？",
                              )
                            ) {
                              void runSourceAction(repository, "build", true);
                            }
                          }}
                        >
                          {building ? "构建中…" : "确认构建大型向量索引"}
                        </button>
                      )}
                      {repository.kind !== "remote" && (
                        <button
                          type="button"
                          disabled={sourceBusy || sourceAction !== null}
                          onClick={() => void removeSourceRepository(repository.id)}
                        >
                          移除
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      );
    }

    if (activeModule === "integrations") {
      return (
        <section className="settings-view-card" aria-labelledby="integrations-heading">
          <div className="settings-view-heading">
            <h3 id="integrations-heading">{t("集成")}</h3>
            <p>{t("集中查看外部服务与扩展入口。")}</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>{t("MCP 服务器")}</strong>
                <p>{t("配置 stdio、HTTP 或 SSE 服务器，也可以批量导入 JSON。")}</p>
              </div>
              <button type="button" onClick={() => onNavigate?.("MCP 管理")}>
                {t("打开 MCP 管理")}
              </button>
            </div>
            <div className="settings-row">
              <div>
                <strong>{t("Skill 扩展")}</strong>
                <p>{t("管理内置、用户级和项目级 Skill。")}</p>
              </div>
              <button type="button" onClick={() => onNavigate?.("Skill 管理")}>
                {t("打开 Skill 管理")}
              </button>
            </div>
          </div>
        </section>
      );
    }

    if (activeModule === "logs") {
      const allDownloadLogsSelected =
        downloadLogs.length > 0 && selectedDownloadLogs.size === downloadLogs.length;
      return (
        <section className="settings-view-card" aria-labelledby="logs-heading">
          <div className="settings-view-heading">
            <h3 id="logs-heading">日志下载与管理</h3>
            <p>管理附件日志的下载目录和已下载日志文件。路径保存后，后续下载会立即使用新目录。</p>
          </div>
          {downloadEngine && (
            <p className="settings-feedback" role="status" aria-label="下载引擎状态">
              下载引擎：
              <strong>{downloadEngine.engine === "aria2" ? "aria2" : "内置下载"}</strong>
              {" · "}
              {downloadEngine.description}
            </p>
          )}
          <div className="settings-form">
            <label>
              <span>日志下载路径 *</span>
              <input
                aria-label="日志下载路径"
                value={downloadLogRoot}
                placeholder="/Users/me/Downloads"
                onChange={(event) => setDownloadLogRoot(event.target.value)}
              />
            </label>
          </div>
          {downloadLogMessage && (
            <p className="settings-feedback" role="status">
              {downloadLogMessage}
            </p>
          )}
          <div className="settings-actions">
            <button
              type="button"
              className="primary"
              disabled={downloadLogBusy || !downloadLogRoot.trim()}
              onClick={() => void saveDownloadLogRoot()}
            >
              {downloadLogBusy ? "处理中…" : "保存日志下载路径"}
            </button>
            <button type="button" disabled={downloadLogBusy} onClick={() => void loadDownloadLogs()}>
              刷新日志列表
            </button>
            <button
              type="button"
              disabled={downloadLogBusy || selectedDownloadLogs.size === 0}
              onClick={() => void deleteSelectedDownloadLogs()}
            >
              删除选中（{selectedDownloadLogs.size}）
            </button>
          </div>
          <div className="settings-row-list" aria-label="已下载日志文件">
            {downloadLogs.length === 0 ? (
              <p className="muted">当前下载路径下没有可管理的工单日志文件。</p>
            ) : (
              <>
                <label className="settings-row">
                  <input
                    type="checkbox"
                    aria-label="全选日志文件"
                    checked={allDownloadLogsSelected}
                    onChange={toggleAllDownloadLogs}
                  />
                  <strong>全选日志文件（{downloadLogs.length}）</strong>
                </label>
                {downloadLogs.map((file) => (
                  <label className="settings-row" key={file.id}>
                    <input
                      type="checkbox"
                      aria-label={`选择日志文件 ${file.relativePath}`}
                      checked={selectedDownloadLogs.has(file.relativePath)}
                      onChange={() => toggleDownloadLog(file.relativePath)}
                    />
                    <div>
                      <strong>{file.name}</strong>
                      <p>
                        {file.ticketKey} · {file.relativePath} · {formatLogSize(file.size)} · {new Date(file.modifiedAt).toLocaleString()}
                      </p>
                    </div>
                  </label>
                ))}
              </>
            )}
          </div>

        </section>
      );
    }

    if (activeModule === "reports") {
      return (
        <section className="settings-view-card" aria-labelledby="reports-heading">
          <div className="settings-view-heading">
            <h3 id="reports-heading">报告导出</h3>
            <p>配置导出报告的默认保存目录。目录需要已存在，报告会按工单编号自动分目录保存。</p>
          </div>
          <div className="settings-form">
            <label>
              <span>报告导出路径 *</span>
              <input
                aria-label="报告导出路径"
                value={reportRoot}
                placeholder="/Users/me/Documents/reports"
                onChange={(event) => setReportRoot(event.target.value)}
              />
            </label>
          </div>
          {reportMessage && (
            <p className="settings-feedback" role="status">
              {reportMessage}
            </p>
          )}
          <div className="settings-actions">
            <button
              type="button"
              disabled={reportBusy}
              onClick={() => void selectReportDirectory()}
            >
              选择报告目录…
            </button>
            <button
              type="button"
              className="primary"
              disabled={reportBusy || !reportRoot.trim()}
              onClick={() => void saveReportRoot()}
            >
              {reportBusy ? "处理中…" : "保存报告导出路径"}
            </button>
          </div>
        </section>
      );
    }

    if (activeModule === "case-library") {
      return (
        <section className="settings-view-card" aria-labelledby="case-library-heading">
          <div className="settings-view-heading">
            <h3 id="case-library-heading">案例库</h3>
            <p>只读展示案例库治理与使用聚合指标，不读取或展示案例文本、标识、证据、标签或本机路径。</p>
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="primary"
              disabled={caseLibraryLoading || !bridge}
              onClick={() => void refreshCaseLibraryMetrics()}
            >
              {caseLibraryLoading ? "刷新中…" : "刷新指标"}
            </button>
          </div>
          {caseLibraryError && <p className="error-message" role="alert">{caseLibraryError}</p>}
          {!caseLibraryError && !caseLibraryMetrics && (
            <p className="muted" role="status">{caseLibraryLoading ? "正在读取案例库聚合指标…" : "尚未读取案例库指标。"}</p>
          )}
          {caseLibraryMetrics && (
            <>
              <div className="settings-row-list" role="list" aria-label="案例库运营指标">
                <div className="settings-row">
                  <div>
                    <strong>规模与来源</strong>
                    <p>内置 {caseLibraryMetrics.builtinCount} · 非内置 {caseLibraryMetrics.nonBuiltinCount}</p>
                  </div>
                  <span className="settings-status">共 {caseLibraryMetrics.totalCount}</span>
                </div>
                <div className="settings-row">
                  <div>
                    <strong>来源分布</strong>
                    <p>内置 {caseLibraryMetrics.bySource.builtin} · 自动 {caseLibraryMetrics.bySource.auto} · 手动 {caseLibraryMetrics.bySource.manual}</p>
                  </div>
                </div>
                <div className="settings-row">
                  <div>
                    <strong>治理状态</strong>
                    <p>活跃 {caseLibraryMetrics.byStatus.active} · 待复核 {caseLibraryMetrics.byStatus.needsReview} · 已排除 {caseLibraryMetrics.byStatus.excluded}</p>
                    <p>明确要求复核 {caseLibraryMetrics.reviewRequiredCount}</p>
                  </div>
                </div>
                <div className="settings-row">
                  <div>
                    <strong>结果分布</strong>
                    <p>已验证 {caseLibraryMetrics.byOutcome.verified} · 已拒绝 {caseLibraryMetrics.byOutcome.rejected} · 已中止 {caseLibraryMetrics.byOutcome.aborted} · 其他 {caseLibraryMetrics.byOutcome.other}</p>
                  </div>
                </div>
                <div className="settings-row">
                  <div>
                    <strong>质量分布</strong>
                    <p>负向（&lt; 0）{caseLibraryMetrics.quality.negative} · 中性（= 0）{caseLibraryMetrics.quality.neutral} · 正向（&gt; 0）{caseLibraryMetrics.quality.positive}</p>
                  </div>
                </div>
                <div className="settings-row">
                  <div>
                    <strong>使用情况</strong>
                    <p>累计命中 {caseLibraryMetrics.totalHitCount} 次 · 最近 {caseLibraryMetrics.recentHitWindowDays} 天命中过 {caseLibraryMetrics.recentlyHitCount} 个案例</p>
                    <p>最近命中窗口自 {displayTimestamp(caseLibraryMetrics.recentHitSince)} 起（含边界）。</p>
                  </div>
                </div>
                <div className="settings-row">
                  <div>
                    <strong>时间范围</strong>
                    <p>创建：{displayTimestamp(caseLibraryMetrics.timestamps.oldestCreatedAt)} — {displayTimestamp(caseLibraryMetrics.timestamps.newestCreatedAt)}</p>
                    <p>更新：{displayTimestamp(caseLibraryMetrics.timestamps.oldestUpdatedAt)} — {displayTimestamp(caseLibraryMetrics.timestamps.newestUpdatedAt)}</p>
                    <p>命中：{displayTimestamp(caseLibraryMetrics.timestamps.oldestHitAt)} — {displayTimestamp(caseLibraryMetrics.timestamps.newestHitAt)}</p>
                  </div>
                </div>
              </div>
              <p className="settings-feedback" role="status">指标生成于 {displayTimestamp(caseLibraryMetrics.generatedAt)}</p>
            </>
          )}
          <div className="settings-view-heading">
            <h4>清理边界</h4>
            <p>本模块始终只读。案例删除仍只在“数据与隐私”的案例清理流程中执行，并继续要求完整备份、精确候选清单和显式确认。</p>
          </div>
          <div className="settings-actions">
            <button type="button" onClick={() => setActiveModule("data")}>前往数据与隐私中的案例清理</button>
          </div>
        </section>
      );
    }

    if (activeModule === "data") {
      return (
        <section className="settings-view-card" aria-labelledby="data-heading">
          <div className="settings-view-heading">
            <h3 id="data-heading">{t("数据与隐私")}</h3>
            <p>{t("了解应用如何保存工作区数据、凭证与备份。")}</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>{t("工作区数据")}</strong>
                <p>{t("工单索引、任务状态和配置保存在本机工作区。")}</p>
              </div>
              <span className="settings-status">{t("仅本地")}</span>
            </div>
            <div className="settings-row">
              <div>
                <strong>{t("敏感凭证")}</strong>
                <p>{t("配置文件只保存 vault 引用，凭证由系统安全存储提供。")}</p>
              </div>
              <span className="settings-status">{t("受保护")}</span>
            </div>
          </div>

          <div className="settings-view-heading">
            <h4>本地存储用量</h4>
            <p>仅显示按类别汇总的项目数和字节数，不显示文件名、资源 ID 或本机路径。</p>
          </div>
          {storageSummary ? (
            <div className="settings-card-footer">
              <p className="settings-feedback" role="status" aria-label={storageSummaryText(storageSummary)}>
                {storageSummaryText(storageSummary)}
              </p>
              <table aria-label="本地存储用量">
                <thead><tr><th scope="col">类别</th><th scope="col">项目</th><th scope="col">总量</th><th scope="col">自动可回收</th><th scope="col">保留 / 保护</th></tr></thead>
                <tbody>{storageSummary.categories.map((category) => (
                  <tr key={category.kind}><th scope="row">{STORAGE_KIND_LABELS[category.kind]}</th><td>{category.itemCount}</td><td>{formatStorageEstimate(category.totalBytes, category.byteEstimateBasis)}</td><td>{formatStorageEstimate(category.automaticDeletableBytes, category.automaticDeletableByteEstimateBasis ?? category.byteEstimateBasis)}</td><td>{formatStorageEstimate(category.retainedBytes + category.protectedBytes, category.retainedOrProtectedByteEstimateBasis ?? category.byteEstimateBasis)}</td></tr>
                ))}</tbody>
              </table>
              <p className="muted">自动可回收只反映当前自动保留策略；现有可确认清理入口仍仅限下方工作区和案例流程。</p>
            </div>
          ) : <p className="muted">{storageSummaryMessage || "正在读取本地存储用量…"}</p>}

          <div className="settings-view-heading">
            <h4>应用托管数据清理</h4>
            <p>仅列出应用托管的自动下载附件、诊断包、仓库缓存、源码索引和默认报告目录。用户配置的本地源码目录和外部报告目录不会出现在此处。</p>
          </div>
          {manualCleanupPreview ? (
            <div className="settings-card-footer">
              {manualCleanupPreview.inventory.length === 0 ? <p className="muted">当前没有可手动清理的应用托管数据。</p> : <>
                <p className="settings-feedback" role="status">
                  可选 {manualCleanupPreview.candidateCount} 项；已知文件体积估计 {formatLogSize(manualCleanupPreview.totalBytes)}；
                  {manualCleanupPreview.inventory.filter((item) => item.byteEstimateBasis === "unknown").length} 项大小未知。
                </p>
                <p className="muted">报告、审计、工单和偏好等文件或数据库资源清理前会创建恢复备份；源码索引和自动下载附件可重建且免备份。体积仅为清单估计，不承诺释放等量磁盘空间。</p>
                <div className="settings-actions" aria-label="按类别选择清理项">
                  {[...new Set(manualCleanupPreview.inventory.map((item) => item.kind))].map((kind) => {
                    const candidates = manualCleanupPreview.inventory.filter((item) => item.kind === kind);
                    const selected = candidates.filter((item) => manualCleanupSelection.has(item.handle)).length;
                    const allSelected = selected === candidates.length;
                    return (
                      <button
                        type="button"
                        key={kind}
                        aria-label={`${allSelected ? "取消选择" : "选择全部"}${STORAGE_KIND_LABELS[kind]}`}
                        onClick={() => toggleManualCleanupKind(kind)}
                      >
                        {allSelected ? "取消选择" : "选择全部"}{STORAGE_KIND_LABELS[kind]}（{candidates.length}）
                      </button>
                    );
                  })}
                </div>
                <ul aria-label="应用托管数据清理候选项">{manualCleanupPreview.inventory.map((item) => (
                  <li key={item.handle}><label><input type="checkbox" checked={manualCleanupSelection.has(item.handle)} onChange={() => toggleManualCleanupSelection(item.handle)} />{STORAGE_KIND_LABELS[item.kind]} — {item.byteEstimateBasis === "unknown" ? "大小未知" : formatLogSize(item.bytes)}（{item.recovery === "backup" ? "创建恢复备份" : "可重建，免备份"}）{item.kind === "reports" ? `（最近更新 ${(item.lastAccessedAt ?? item.createdAt).slice(0, 10)}）` : ""}</label></li>
                ))}</ul>
                <div className="settings-actions">
                  <button type="button" className="primary" disabled={manualCleanupBusy || manualCleanupSelection.size === 0} onClick={() => void confirmManualCleanup()}>{manualCleanupBusy ? "正在清理…" : `确认清理已选 ${manualCleanupSelection.size} 项`}</button>
                  <button type="button" disabled={manualCleanupBusy || manualCleanupSelection.size === 0} onClick={() => setManualCleanupSelection(new Set())}>取消选择</button>
                </div>
              </>}
              {manualCleanupMessage && <p className="settings-feedback" role="status">{manualCleanupMessage}</p>}
            </div>
          ) : <p className="muted">{manualCleanupMessage || "正在读取应用托管数据…"}</p>}

          <div className="settings-view-heading">
            <h4>待确认工作区清理</h4>
            <p>定时保留策略只会生成清理清单；请核对精确目标后确认。运行中的任务工作区不会进入该清单。</p>
          </div>
          {workspaceCleanup ? (
            <div className="settings-card-footer">
              <p className="settings-feedback" role="status">
                状态：{workspaceCleanup.status}；{workspaceCleanup.targets.length} 个工作区，{formatLogSize(workspaceCleanup.totalBytes)}。
              </p>
              {workspaceCleanup.lastError && <p className="error-message" role="alert">{workspaceCleanup.lastError}</p>}
              <ul>{workspaceCleanup.targets.map((item) => <li key={item.id}>{item.id}{item.metadata?.path ? ` — ${item.metadata.path}` : ""}</li>)}</ul>
              <div className="settings-actions">
                <button type="button" className="primary" disabled={workspaceCleanupBusy || workspaceCleanup.status !== "pending"} onClick={() => void resolveWorkspaceCleanup("confirm")}>确认清理所列工作区</button>
                <button type="button" disabled={workspaceCleanupBusy || workspaceCleanup.status !== "pending"} onClick={() => void resolveWorkspaceCleanup("cancel")}>取消本次清理</button>
              </div>
            </div>
          ) : <p className="muted">当前没有待确认的工作区清理计划。</p>}
          {workspaceCleanupMessage && <p className="settings-feedback" role="status">{workspaceCleanupMessage}</p>}

          <div className="settings-view-heading">
            <h4>案例清理</h4>
            <p>安全预览只展示候选案例 ID 与状态。创建计划前会先导出完整数据备份，确认时会校验精确清单。</p>
          </div>
          <div className="settings-card-footer">
            {!caseCleanupLoaded ? (
              <p className="muted">正在读取案例清理安全预览…</p>
            ) : (
              <>
                {caseCleanupPreview ? (
                  <>
                    <p className="settings-feedback" role="status">安全预览：{caseCleanupPreview.eligibleCount} 个候选案例。</p>
                    {caseCleanupPreview.inventory.length > 0 ? (
                      <ul aria-label="案例清理安全预览候选项">
                        {caseCleanupPreview.inventory.map((item) => <li key={item.id}>{item.id} — {item.status}</li>)}
                      </ul>
                    ) : <p className="muted">当前没有符合清理条件的案例。</p>}
                  </>
                ) : <p className="muted">案例清理安全预览不可用。</p>}
                {caseCleanupPlan ? (
                  <>
                    <p className="settings-feedback" role="status">待确认计划：{caseCleanupPlan.inventory.length} 个候选案例；状态：{caseCleanupPlan.status}。</p>
                    <ul aria-label="待确认案例清理候选项">
                      {caseCleanupPlan.inventory.map((item) => <li key={item.id}>{item.id} — {item.status}</li>)}
                    </ul>
                    <div className="settings-actions">
                      <button type="button" className="primary" disabled={caseCleanupBusy || caseCleanupPlan.status !== "pending"} onClick={() => void confirmCaseCleanupPlan()}>
                        {caseCleanupBusy ? "处理中…" : "确认清理精确清单"}
                      </button>
                      <button type="button" disabled={caseCleanupBusy || caseCleanupPlan.status !== "pending"} onClick={() => void cancelCaseCleanupPlan()}>
                        取消案例清理计划
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="settings-actions">
                    <button type="button" className="primary" disabled={caseCleanupBusy || !caseCleanupPreview || caseCleanupPreview.eligibleCount === 0} onClick={() => void createCaseCleanupPlan()}>
                      {caseCleanupBusy ? "处理中…" : "备份并创建清理计划"}
                    </button>
                  </div>
                )}
              </>
            )}
            {caseCleanupMessage && <p className="settings-feedback" role="status">{caseCleanupMessage}</p>}
            {caseCleanupError && <p className="error-message" role="alert">{caseCleanupError}</p>}
          </div>

          <div className="settings-view-heading">
            <h4>完整数据备份</h4>
            <p>
              导出应用托管的配置、工单与任务数据、报告、Skill 和 Agent 文件。普通备份不包含凭证、运行日志、源码缓存、任务工作区、备份目录和外部日志下载路径。
            </p>
          </div>
          <div className="settings-card-footer">
            {dataBackupMessage && (
              <p className="settings-feedback" role="status">
                {dataBackupMessage}
              </p>
            )}
            <div className="settings-actions settings-backup-actions">
              <button
                type="button"
                className="primary"
                disabled={dataBackupBusy}
                onClick={() => void exportDataBackup()}
              >
                {dataBackupBusy ? "处理中…" : "导出完整数据备份"}
              </button>
              <button
                type="button"
                disabled={dataBackupBusy}
                onClick={() => void importDataBackup()}
              >
                导入备份并合并
              </button>
            </div>
            <p className="muted">合并导入只新增或更新备份中的数据，不会删除本机备份中没有的数据。</p>
          </div>
        </section>
      );
    }

    if (activeModule === "advanced") {
      return (
        <section className="settings-view-card" aria-labelledby="advanced-heading">
          <div className="settings-view-heading">
            <h3 id="advanced-heading">{t("高级")}</h3>
            <p>{t("面向调试、诊断和配置迁移的高级入口。")}</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>配置校验</strong>
                <p>应用启动和配置写入时会执行 Schema 与语义检查。</p>
              </div>
              <span className="settings-status">自动</span>
            </div>
            <div className="settings-row">
              <div>
                <strong>诊断包</strong>
                <p>导出本地脱敏 ZIP，包含配置摘要、数据库计数、日志尾部、环境和崩溃清单。</p>
                {diagnosticMessage && (
                  <p className="settings-feedback" role="status">{diagnosticMessage}</p>
                )}
              </div>
              <div className="settings-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={diagnosticBusy || !bridge}
                  onClick={() => void exportDiagnostics()}
                >
                  {diagnosticBusy ? "导出中…" : "导出诊断包"}
                </button>
                {diagnosticPath && (
                  <button type="button" onClick={() => void revealDiagnostic()}>
                    在文件夹中显示
                  </button>
                )}
              </div>
            </div>
          </div>
          <div className="settings-view-heading">
            <h4>统一调度器</h4>
            <p>显示本次应用会话的周期任务状态；启用或停用不会写入配置文件。</p>
          </div>
          {schedulerMessage && <p className="settings-feedback" role="status">{schedulerMessage}</p>}
          <div className="settings-row-list" aria-label="统一调度器任务">
            {schedulerJobs.length === 0 ? (
              <p className="muted">尚未收到调度器状态。</p>
            ) : schedulerJobs.map((job) => (
              <div className="settings-row" key={job.id}>
                <div>
                  <strong>{job.id}</strong>
                  <p>
                    {job.running ? "执行中" : job.enabled ? "已启用" : "已临时停用"}
                    {` · 周期 ${Math.round(job.intervalMs / 1000)} 秒 · 失败 ${job.failures} · 跳过 ${job.skipCount}`}
                  </p>
                  <p>
                    最近结果：{job.lastResult ?? "未运行"}
                    {job.lastReason ? ` · ${job.lastReason}` : ""}
                  </p>
                </div>
                <div className="settings-actions">
                  <button
                    type="button"
                    disabled={schedulerBusyJobId === job.id}
                    onClick={() => void setSchedulerEnabled(job)}
                  >
                    {schedulerBusyJobId === job.id ? "处理中…" : job.enabled ? "临时停用" : "恢复"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      );
    }

    return (
      <section className="settings-view-card" aria-labelledby="general-heading">
        <div className="settings-view-heading">
          <h3 id="general-heading">{t("通用")}</h3>
          <p>{t("管理整个应用共享的基础行为。")}</p>
        </div>
        <div className="settings-row-list">
          <div className="settings-row">
            <div>
              <strong>{t("工作区")}</strong>
              <p>{t("配置、缓存和任务数据按当前工作区隔离保存。")}</p>
            </div>
            <div className="settings-actions">
              <input
                aria-label="工作区路径"
                value={workspaceRoot}
                onChange={(event) => setWorkspaceRoot(event.target.value)}
                placeholder="workspace.root"
              />
              <button type="button" disabled={projectConfigBusy || !workspaceRoot.trim()} onClick={() => void saveWorkspaceRoot()}>
                {projectConfigBusy ? "处理中…" : "保存路径"}
              </button>
            </div>
          </div>
          <div className="settings-row">
            <div>
              <strong>工作区项目配置</strong>
              <p>项目配置只在确认当前文件指纹后生效；文件变化会自动要求重新确认。</p>
              <p>
                {projectConfigView?.projectApproval?.path ?? "尚未配置 workspace.root"}
                {projectConfigView?.projectApproval?.state
                  ? ` · 状态：${projectConfigView.projectApproval.state}`
                  : ""}
              </p>
              {projectConfigMessage && <p className="settings-feedback" role="status">{projectConfigMessage}</p>}
            </div>
            <div className="settings-actions">
              {projectConfigView?.projectApproval?.state === "pending" ||
              projectConfigView?.projectApproval?.state === "changed" ? (
                <button type="button" disabled={projectConfigBusy} onClick={() => void approveProjectConfig()}>
                  {projectConfigBusy ? "确认中…" : "确认项目配置指纹"}
                </button>
              ) : null}
            </div>
          </div>
          <div className="settings-row">
            <div>
              <strong>{t("语言")}</strong>
              <p>{t("选择应用界面语言，更改会立即生效。")}</p>
            </div>
            <select
              aria-label={t("应用语言")}
              value={language}
              onChange={(event) => setLanguage(event.target.value === "en" ? "en" : "zh-CN")}
            >
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </div>
        </div>
        <section className="settings-theme-section" aria-labelledby="appearance-heading">
          <div className="settings-copy">
            <h3 id="appearance-heading">{t("外观")}</h3>
            <p className="muted">{t("选择应用主题。更改会立即生效，并在下次启动时保留。")}</p>
          </div>

          <fieldset className="theme-picker">
            <legend className="sr-only">{t("应用主题")}</legend>
            {OPTIONS.map((option) => (
              <label
                key={option.value}
                className={`theme-option${theme === option.value ? " selected" : ""}`}
              >
                <input
                  type="radio"
                  name="theme"
                  value={option.value}
                  checked={theme === option.value}
                  onChange={() => selectTheme(option.value)}
                />
                <span className={`theme-preview theme-preview-${option.value}`} aria-hidden="true">
                  <span className="theme-preview-sidebar" />
                  <span className="theme-preview-content">
                    <span />
                    <span />
                  </span>
                  <span className="theme-preview-icon">{option.icon}</span>
                </span>
                <span className="theme-option-label">{t(option.label)}</span>
                <span className="theme-option-description">{t(option.description)}</span>
              </label>
            ))}
          </fieldset>

          <p className="settings-footnote">
            {t("系统当前使用{{appearance}}外观{{mode}}", {
              appearance: systemDark ? t("暗色") : t("亮色"),
              mode:
                theme === "system" ? t("，应用会随系统自动切换。") : t("，当前已使用手动设置。"),
            })}
          </p>
        </section>
        <section className="settings-notification-section" aria-labelledby="notifications-heading">
          <div className="settings-copy">
            <h3 id="notifications-heading">{t("通知")}</h3>
            <p className="muted">{t("任务完成、人工确认与连接异常提醒将在此统一管理。")}</p>
          </div>
          <div className="settings-placeholder">
            <span aria-hidden="true">♢</span>
            <strong>{t("通知偏好尚未开放")}</strong>
            <p>{t("当前仅展示应用内状态，系统通知开关将在通知通道接入后提供。")}</p>
          </div>
        </section>
      </section>
    );
  };

  return (
    <section className="page settings-page">
      <div className="page-toolbar">
        <h2>{t("设置")}</h2>
        <span className="page-context">{t(module.label)}</span>
        {onBackToFlow && (
          <button type="button" onClick={onBackToFlow}>
            ← 返回分析流程
          </button>
        )}
      </div>
      <div className="settings-shell">
        <nav className="settings-module-nav" aria-label={t("设置分类")}>
          {SETTINGS_MODULES.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`settings-module-button${activeModule === item.id ? " active" : ""}`}
              aria-current={activeModule === item.id ? "page" : undefined}
              onClick={() => setActiveModule(item.id)}
            >
              <span
                className={`settings-module-icon settings-module-icon-${item.id}`}
                aria-hidden="true"
              >
                {item.icon}
              </span>
              <span>
                <strong>{t(item.label)}</strong>
                <small>{t(item.description)}</small>
              </span>
            </button>
          ))}
        </nav>
        <div className="settings-view" key={activeModule}>
          {renderModule()}
        </div>
      </div>
    </section>
  );
}
