import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { IpcBridge } from "../bridge";
import { DownloadLogBrowser, type DownloadLogFile } from "../components/DownloadLogBrowser";

interface Props { bridge: IpcBridge }

interface DownloadEngineStatus {
  engine: "aria2" | "builtin";
  aria2Available: boolean;
  description: string;
}

function formatLogSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function LogManagementPage({ bridge }: Props): JSX.Element {
  const { t } = useTranslation();
  const [files, setFiles] = useState<DownloadLogFile[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [engine, setEngine] = useState<DownloadEngineStatus | null>(null);
  const [engineError, setEngineError] = useState("");

  const active = useRef(false);
  const inventoryRequest = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const request = ++inventoryRequest.current;
    try {
      const result = await bridge.invoke("logDownload.list", {});
      if (!active.current || request !== inventoryRequest.current) return;
      if (result.ok) {
        const next = result.data as DownloadLogFile[];
        setFiles(next);
        const available = new Set(next.map((file) => file.relativePath));
        setSelected((current) => new Set([...current].filter((path) => available.has(path))));
      } else setMessage(result.error?.message ?? "读取已下载日志失败");
    } catch (error) {
      if (active.current && request === inventoryRequest.current) setMessage(error instanceof Error ? error.message : "读取已下载日志失败");
    }
  }, [bridge]);

  useEffect(() => {
    active.current = true;
    void load();
    return () => {
      active.current = false;
      inventoryRequest.current += 1;
    };
  }, [load]);

  useEffect(() => {
    let current = true;
    setEngineError("");
    void bridge.invoke("download.engineStatus", {}).then((result) => {
      if (!current) return;
      if (result.ok) setEngine(result.data as DownloadEngineStatus);
      else setEngineError(result.error?.message ?? "读取下载引擎状态失败");
    }).catch((error: unknown) => {
      if (current) setEngineError(error instanceof Error ? error.message : "读取下载引擎状态失败");
    });
    return () => { current = false; };
  }, [bridge]);

  const toggle = (paths: string[]): void => {
    setSelected((current) => {
      const next = new Set(current);
      const allSelected = paths.every((path) => current.has(path));
      for (const path of paths) {
        if (allSelected) next.delete(path);
        else next.add(path);
      }
      return next;
    });
  };

  const remove = async (): Promise<void> => {
    if (selected.size === 0) return;
    setBusy(true); setMessage("");
    inventoryRequest.current += 1;
    const paths = [...selected];
    const result = await bridge.invoke("logDownload.delete", { paths });
    if (result.ok) {
      const deleted = (result.data as { deleted?: string[] }).deleted ?? paths;
      setMessage(`已删除 ${deleted.length} 个日志文件`);
      setSelected(new Set());
      await load();
    } else setMessage(result.error?.message ?? "删除日志文件失败");
    setBusy(false);
  };

  return (
    <section className="settings-view-card log-management-page" aria-labelledby="log-management-heading">
      <div className="settings-view-heading">
        <h2 id="log-management-heading">{t("nav.jira-logs")}</h2>
        <p>{t("log-management.description")}</p>
      </div>
      {engine && <p className="settings-feedback" role="status" aria-label="下载引擎状态">下载引擎：<strong>{engine.engine === "aria2" ? "aria2" : "内置下载"}</strong> · {engine.description}</p>}
      {engineError && <p className="settings-feedback" role="status" aria-label="下载引擎状态错误">{engineError}</p>}
      {message && <p className="settings-feedback" role="status">{message}</p>}
      <div className="settings-actions">
        <button type="button" disabled={busy} onClick={() => void load()}>刷新日志列表</button>
        <button type="button" disabled={busy || selected.size === 0} onClick={() => void remove()}>删除选中（{selected.size}）</button>
      </div>
      <DownloadLogBrowser files={files} selected={selected} disabled={busy} onToggle={toggle} formatSize={formatLogSize} />
    </section>
  );
}
