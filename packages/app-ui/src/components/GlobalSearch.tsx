// 顶部双域搜索（UI 分册 §4）：本地即时搜（防抖 300ms）+ Jira 回车搜 + 同 key 合并去重。
import { useEffect, useRef, useState } from "react";
import type { IpcBridge } from "../bridge";
import type { SearchResult } from "../types";
import { useTranslation } from "react-i18next";

interface Props {
  bridge: IpcBridge;
  onSelect: (key: string) => void;
}

export function GlobalSearch({ bridge, onSelect }: Props): JSX.Element {
  const { t } = useTranslation();
  const [domain, setDomain] = useState<"local" | "jira">("local");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (!q.trim()) {
      setResults([]);
      return;
    }
    if (domain === "local") {
      timer.current = setTimeout(() => void runLocal(), 300);
    }
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [q, domain]);

  const runLocal = async (): Promise<void> => {
    setBusy(true);
    const r = await bridge.invoke("ticket.searchLocal", { query: q });
    setBusy(false);
    if (r.ok) setResults(r.data as SearchResult[]);
    else setError(r.error?.message ?? t("搜索失败"));
  };

  const runJira = async (): Promise<void> => {
    setBusy(true);
    const r = await bridge.invoke("ticket.searchJira", { mode: "simple", conditions: { text: q } });
    setBusy(false);
    if (r.ok) {
      const jira = r.data as SearchResult[];
      const merged = merge(jira, results);
      setResults(merged);
    } else {
      setError(r.error?.message ?? t("Jira 搜索失败，可切换本地"));
    }
  };

  const merge = (jira: SearchResult[], local: SearchResult[]): SearchResult[] => {
    const byKey = new Map<string, SearchResult>();
    for (const item of local) byKey.set(item.key, item); // 本地优先
    for (const item of jira) {
      if (!byKey.has(item.key)) byKey.set(item.key, item);
      else byKey.set(item.key, { ...byKey.get(item.key)!, ...item, source: "jira" });
    }
    return [...byKey.values()];
  };

  return (
    <div className="search-container">
      <div className="search-control">
        <select
          value={domain}
          onChange={(e) => setDomain(e.target.value as "local" | "jira")}
          aria-label={t("搜索域")}
        >
          <option value="local">{t("本地")}</option>
          <option value="jira">Jira</option>
        </select>
        <input
          value={q}
          placeholder={
            domain === "local" ? t("输入关键词即时搜索…") : t("输入关键词 / JQL，回车搜索")
          }
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && domain === "jira") void runJira();
          }}
          aria-label={t("搜索框")}
        />
      </div>
      {busy && <div className="caption">{t("搜索中…")}</div>}
      {error && <div className="error-message caption">{error}</div>}
      {results.length > 0 && (
        <ul className="search-results" role="listbox">
          {results.map((r) => (
            <li key={r.key} onClick={() => onSelect(r.key)} className="search-result">
              <strong>{r.key}</strong> {r.title}
              <span
                style={{
                  float: "right",
                  fontSize: 11,
                  color: r.source === "local" ? "#2e7d32" : "#1565c0",
                }}
              >
                {r.source === "local" ? t("本地") : t("服务器")}
              </span>
              {r.status && <span style={{ fontSize: 11, color: "#666" }}> · {r.status}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
