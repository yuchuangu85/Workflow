// 顶部双域搜索（UI 分册 §4）：本地即时搜（防抖 300ms）+ Jira 回车搜 + 同 key 合并去重。
import { useEffect, useRef, useState } from "react";
import type { IpcBridge } from "../bridge";
import type { SearchResult } from "../types";

interface Props {
  bridge: IpcBridge;
  onSelect: (key: string) => void;
}

export function GlobalSearch({ bridge, onSelect }: Props): JSX.Element {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, domain]);

  const runLocal = async (): Promise<void> => {
    setBusy(true);
    const r = await bridge.invoke("ticket.searchLocal", { query: q });
    setBusy(false);
    if (r.ok) setResults(r.data as SearchResult[]);
    else setError(r.error?.message ?? "搜索失败");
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
      setError(r.error?.message ?? "Jira 搜索失败，可切换本地");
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
    <div style={{ position: "relative", width: 420 }}>
      <div style={{ display: "flex", gap: 8 }}>
        <select
          value={domain}
          onChange={(e) => setDomain(e.target.value as "local" | "jira")}
          style={{ fontSize: 13 }}
          aria-label="搜索域"
        >
          <option value="local">本地</option>
          <option value="jira">Jira</option>
        </select>
        <input
          value={q}
          placeholder={domain === "local" ? "输入关键词即时搜索…" : "输入关键词 / JQL，回车搜索"}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && domain === "jira") void runJira();
          }}
          style={{ flex: 1, fontSize: 13, padding: "4px 8px" }}
          aria-label="搜索框"
        />
      </div>
      {busy && <div style={{ fontSize: 12, color: "#666" }}>搜索中…</div>}
      {error && <div style={{ fontSize: 12, color: "#c62828" }}>{error}</div>}
      {results.length > 0 && (
        <ul
          style={{
            position: "absolute",
            top: 34,
            left: 0,
            right: 0,
            margin: 0,
            padding: 4,
            listStyle: "none",
            background: "#fff",
            border: "1px solid #ddd",
            maxHeight: 360,
            overflowY: "auto",
            zIndex: 10,
          }}
          role="listbox"
        >
          {results.map((r) => (
            <li
              key={r.key}
              onClick={() => onSelect(r.key)}
              style={{ padding: "6px 8px", cursor: "pointer", borderBottom: "1px solid #f0f0f0" }}
            >
              <strong>{r.key}</strong> {r.title}
              <span
                style={{
                  float: "right",
                  fontSize: 11,
                  color: r.source === "local" ? "#2e7d32" : "#1565c0",
                }}
              >
                {r.source === "local" ? "本地" : "服务器"}
              </span>
              {r.status && <span style={{ fontSize: 11, color: "#666" }}> · {r.status}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
