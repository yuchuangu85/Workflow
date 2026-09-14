// 重复问题查找面板（UI §5.3）：模式/结果组/人工确认（写链接/标记无关/克隆）+ 克隆对话框。
import { useCallback, useEffect, useMemo, useState } from "react";
import type { IpcBridge } from "../bridge";
import { duplicateApi } from "../bridge";
import type { DupGroupView, DupResultView } from "../bridge";

const PENDING_MUTATION_PREFIX = "mx.duplicate.pending.";

type DuplicateIntent = {
  groupId: string;
  action: string;
  params?: Record<string, unknown>;
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function pendingMutationStorageKey(intent: DuplicateIntent): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(intent)),
  );
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return PENDING_MUTATION_PREFIX + hash;
}

async function acquireIdempotencyKey(
  intent: DuplicateIntent,
): Promise<{ idempotencyKey: string; storageKey: string }> {
  const storageKey = await pendingMutationStorageKey(intent);
  const existing = localStorage.getItem(storageKey);
  if (existing) return { idempotencyKey: existing, storageKey };

  const idempotencyKey = globalThis.crypto.randomUUID();
  localStorage.setItem(storageKey, idempotencyKey);
  if (localStorage.getItem(storageKey) !== idempotencyKey) {
    throw new Error("无法持久化操作标识，已阻止提交");
  }
  return { idempotencyKey, storageKey };
}

interface Props {
  bridge: IpcBridge;
  /** byKey=按单号；batch=一键获取（当前筛选条件内批量扫描）。 */
  mode: "byKey" | "batch";
  baseKey?: string;
  conditions?: Array<{ id: string; field: string; op: string; value: string | string[] }>;
  logic?: string;
  onClose: () => void;
  onOpenTicket?: (key: string) => void;
}

export function DuplicatePanel(props: Props): JSX.Element {
  // useMemo：bridge 派生对象需稳定引用，否则 effect 依赖变化导致重复注册/轮询。
  const dups = useMemo(() => duplicateApi(props.bridge), [props.bridge]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<DupResultView | null>(null);
  const [error, setError] = useState("");
  const [cloneFor, setCloneFor] = useState<string | null>(null);
  const [cloneTitle, setCloneTitle] = useState("");
  const [cloneDesc, setCloneDesc] = useState("");
  const [cloneResult, setCloneResult] = useState("");

  const poll = useCallback(
    async (id: string) => {
      for (let i = 0; i < 40; i += 1) {
        const res = await dups.result(id);
        if (res) {
          setResult(res);
          setProgress("完成：" + res.groups.length + " 组");
          return;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      setProgress("结果未就绪（任务失败或超时）");
    },
    [dups],
  );

  useEffect(() => {
    if (!jobId) return;
    const off = props.bridge.on("task.progress", (p) => {
      const e = p as { jobId: string; phase: string; message: string };
      if (e.jobId === jobId) {
        setProgress(e.message);
        if (e.phase === "done") void poll(jobId);
        if (e.phase === "failed") setError(e.message);
      }
    });
    return off;
  }, [props.bridge, jobId, poll]);

  const start = async (): Promise<void> => {
    setError("");
    setResult(null);
    try {
      const { jobId: id } = await dups.find({
        mode: props.mode,
        key: props.mode === "byKey" ? props.baseKey : undefined,
        conditions: props.mode === "batch" ? props.conditions : undefined,
        logic: props.logic,
      });
      setJobId(id);
      setProgress("查找中…");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const confirm = async (
    group: DupGroupView,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<void> => {
    const intent = { groupId: group.id, action, params };
    try {
      const { idempotencyKey, storageKey } = await acquireIdempotencyKey(intent);
      const res = await dups.confirm({ ...intent, idempotencyKey });
      localStorage.removeItem(storageKey);
      setCloneResult("已创建新单: " + (res.newKey ?? ""));
      setCloneFor(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      className="modal-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.35)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div
        className="modal-sheet"
        style={{
          background: "#fff",
          borderRadius: 8,
          padding: 16,
          width: 640,
          maxHeight: "86vh",
          overflow: "auto",
        }}
      >
        <h3>重复问题查找</h3>
        <p>
          模式:{" "}
          {props.mode === "byKey"
            ? "按单号 " + (props.baseKey ?? "")
            : "一键获取（当前筛选条件内批量扫描）"}
          <button style={{ marginLeft: 12 }} onClick={() => void start()}>
            开始查找
          </button>
          <button style={{ marginLeft: 8 }} onClick={props.onClose}>
            关闭
          </button>
        </p>
        {progress && <p className="info-message">{progress}</p>}
        {error && <p className="error-message">{error}</p>}
        {cloneResult && <p className="success-message">{cloneResult}</p>}

        {result && result.groups.length === 0 && (
          <p className="muted">未发现重复组（相似 bug 未成组）</p>
        )}
        {result?.groups.map((g) => (
          <div
            key={g.id}
            style={{ border: "1px solid #e0e0e0", borderRadius: 6, padding: 10, marginBottom: 10 }}
          >
            <p>
              <strong>
                重复组 #{g.id.slice(-6)}（置信 {g.confidence.toFixed(2)}）
              </strong>{" "}
              代表: {g.representative}
            </p>
            <ul style={{ fontSize: 13 }}>
              {g.members.map((m) => (
                <li key={m}>
                  {m}
                  {props.onOpenTicket && (
                    <button style={{ marginLeft: 8 }} onClick={() => props.onOpenTicket?.(m)}>
                      查看
                    </button>
                  )}
                  <button
                    style={{ marginLeft: 8 }}
                    onClick={() => {
                      setCloneFor(m);
                      setCloneTitle(m + "（克隆）");
                      setCloneDesc("");
                      setCloneResult("");
                    }}
                  >
                    克隆为新单
                  </button>
                </li>
              ))}
            </ul>
            {result.decisions
              .filter((d) => g.members.includes(d.a) && g.members.includes(d.b))
              .map((d) => (
                <p key={d.a + d.b} style={{ fontSize: 12, color: "#666" }}>
                  {d.a} ↔ {d.b}: {d.relation}（{d.confidence.toFixed(2)}）
                  {d.differences.length > 0 && " · 差异: " + d.differences.join(",")}
                </p>
              ))}
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => void confirm(g, "link")}>确认重复（写 duplicate 链接）</button>
              <button onClick={() => void confirm(g, "unrelated")}>标记无关</button>
            </div>
          </div>
        ))}

        {cloneFor && (
          <div style={{ border: "1px solid #1565c0", borderRadius: 6, padding: 10, marginTop: 10 }}>
            <h4>克隆为新单（预填可编辑，UI §5.3）</h4>
            <p>
              源单: {cloneFor}
              <br />
              标题:
              <input
                value={cloneTitle}
                onChange={(e) => setCloneTitle(e.target.value)}
                style={{ width: "100%" }}
                aria-label="克隆标题"
              />
              描述:
              <textarea
                value={cloneDesc}
                onChange={(e) => setCloneDesc(e.target.value)}
                style={{ width: "100%", height: 60 }}
                aria-label="克隆描述"
              />
            </p>
            <button
              onClick={() => {
                const group = result?.groups.find((x) => x.members.includes(cloneFor));
                void confirm(
                  group ?? {
                    id: "grp_" + cloneFor,
                    representative: cloneFor,
                    members: [cloneFor],
                    confidence: 0,
                  },
                  "clone",
                  {
                    sourceKey: cloneFor,
                    overrides: { summary: cloneTitle, description: cloneDesc },
                  },
                );
              }}
            >
              创建克隆单
            </button>
            <button style={{ marginLeft: 8 }} onClick={() => setCloneFor(null)}>
              取消
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
