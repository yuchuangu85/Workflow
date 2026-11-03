// 流程可视化页组件测试（S17：管道渲染/审批弹窗/approve 调用）。
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BridgeInvokeResult, IpcBridge, TaskView } from "../src/bridge";
import { changeAppLanguage } from "../src/i18n";
import { FlowPage } from "../src/pages/FlowPage";

function makeBridge(
  view: TaskView,
  extra?: (channel: string, payload: unknown) => BridgeInvokeResult | undefined,
): {
  bridge: IpcBridge;
  calls: Array<{ channel: string; payload: unknown }>;
} {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      const custom = extra?.(channel, payload);
      if (custom !== undefined) return custom;
      if (channel === "task.get") return { ok: true, data: view };
      if (channel === "task.timeline.get") {
        return { ok: true, data: { items: [], nextCursor: 0, highWatermark: 0 } };
      }
      return { ok: true, data: {} };
    },
    on: () => () => undefined,
  };
  return { bridge, calls };
}

const baseView: TaskView = {
  taskId: "t1",
  ticketKey: "MX-1",
  phase: "PLAN_READY",
  status: "RUNNING",
  nodeIndex: 6,
  updatedAt: "2026-02-04T00:00:00.000Z",
  output: { ticket: { key: "MX-1" } },
  pending: { approvalId: "ap1", gate: "G1", payload: { title: "修复方案审批", plan: "dev 占位" } },
  group: "human",
  live: true,
};

describe("FlowPage（S17）", () => {
  it("渲染流程管道 4 阶段全部节点与状态徽标", async () => {
    const { bridge } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("MX-1 分析流程")).toBeTruthy();
    expect(screen.getByText("N1 拉取工单")).toBeTruthy();
    expect(screen.getByText("N16 同步走单")).toBeTruthy();
    expect(screen.getByText("获取")).toBeTruthy();
    expect(screen.getByText("验证走单")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "日志下载 Agent" })).toBeNull();
  });

  it("展示自动执行状态、范围、到期时间和转人工原因，并支持接管", async () => {
    let current: TaskView = {
      ...baseView,
      pending: null,
      output: {
        automation: {
          mode: "automatic" as const,
          state: "waiting-human" as const,
          reason: "置信度不足",
          expiresAt: "2026-10-27T12:00:00.000Z",
          policy: {
            mode: "automatic" as const,
            repositoryId: "repo-1",
            branch: "fix/MX-1",
            allowedPaths: ["src/main.ts", "src/components/"],
            logMode: "download" as const,
            minConfidence: 0.8,
            maxDurationMinutes: 60,
            allowCommit: false,
            allowPush: false,
          },
        },
      },
    };
    const { bridge, calls } = makeBridge(baseView, (channel) => {
      if (channel === "task.get") return { ok: true, data: current };
      if (channel === "task.takeOver") {
        current = {
          ...current,
          output: { automation: { ...current.output.automation!, state: "taken-over" } },
        };
        return { ok: true, data: { ok: true } };
      }
      return undefined;
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("等待人工决定")).toBeTruthy();
    expect(screen.getByText("src/components/")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("置信度不足");
    fireEvent.click(screen.getByRole("button", { name: "接管并暂停" }));

    await waitFor(() => expect(calls).toContainEqual({ channel: "task.takeOver", payload: { taskId: "t1" } }));
    expect(await screen.findByText("已由人工接管")).toBeTruthy();
  });

  it("节点详情使用独立滚动内容区，超长输出不会撑高流程页", async () => {
    const view: TaskView = {
      ...baseView,
      pending: null,
      output: { trace: "long-output-".repeat(2_000) },
    };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /N1 拉取工单/ }));
    const content = screen.getByLabelText("节点详情内容");
    expect(content.className).toContain("inspector-content");
    expect(content.getAttribute("tabindex")).toBe("0");
    expect(screen.getByText(/long-output-/)).toBeTruthy();
  });

  it("节点详情将源码按代码块展示，并将 HTML 内容渲染为富文本", async () => {
    const view: TaskView = {
      ...baseView,
      pending: null,
      output: {
        sourceCode: "fun main() {\n  println(\"ok\")\n}",
        html: "<p><strong>根因</strong>：初始化顺序错误。</p>",
        descriptionMd: "# 问题描述\n\n**加粗内容**：应用启动失败。\n\n- 第一步复现",
      },
    };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /N1 拉取工单/ }));
    const code = screen.getByText(/fun main\(\)/).closest("code");
    expect(code).toBeTruthy();
    expect(code?.parentElement?.className).toContain("inspector-code");
    expect(screen.getByText("根因").tagName).toBe("STRONG");
    expect(screen.getByRole("heading", { name: "问题描述" })).toBeTruthy();
    expect(screen.getByText("加粗内容").tagName).toBe("STRONG");
    expect(screen.getByText("第一步复现").closest("li")).toBeTruthy();
    expect(screen.queryByText(/"sourceCode"/)).toBeNull();
  });

  it("重新进入流程页时恢复已持久化的记录流", async () => {
    const { bridge } = makeBridge(baseView, (channel) =>
      channel === "task.timeline.get"
        ? {
            ok: true,
            data: {
              items: [
                { id: 11, ts: "2026-08-26T01:00:00.000Z", actor: "system", text: "N1 拉取工单 完成" },
                { id: 12, ts: "2026-08-26T01:00:01.000Z", actor: "human", text: "等待审批：G1" },
              ],
              nextCursor: 12,
              highWatermark: 12,
            },
          }
        : undefined,
    );
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("N1 拉取工单 完成")).toBeTruthy();
    expect(screen.getByText("等待审批：G1")).toBeTruthy();
    const recordsContent = screen.getByLabelText("记录流内容");
    expect(recordsContent.className).toContain("flow-records-content");
    expect(recordsContent.getAttribute("tabindex")).toBe("0");
  });

  it("首次 timeline 加载期间到达的事件会与 cursor replay 去重，且忽略其他任务", async () => {
    let resolveInitial: ((value: BridgeInvokeResult) => void) | undefined;
    const initial = new Promise<BridgeInvokeResult>((resolve) => {
      resolveInitial = resolve;
    });
    const listeners = new Map<string, (payload: unknown) => void>();
    const bridge: IpcBridge = {
      invoke: async (channel, payload) => {
        if (channel === "task.get") return { ok: true, data: baseView };
        if (channel === "task.timeline.get") {
          const afterId = (payload as { afterId?: number }).afterId;
          if (afterId === undefined) return initial;
          if (afterId === 10) {
            return {
              ok: true,
              data: {
                items: [{ id: 11, ts: "11:00:00", actor: "system", text: "加载中的记录" }],
                nextCursor: 11,
                highWatermark: 11,
              },
            };
          }
          return { ok: true, data: { items: [], nextCursor: afterId, highWatermark: afterId } };
        }
        return { ok: true, data: {} };
      },
      on: (topic, handler) => {
        listeners.set(topic, handler);
        return () => listeners.delete(topic);
      },
    };
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    await act(async () => {});

    listeners.get("task.timeline")?.({
      taskId: "other-task",
      record: { id: 99, ts: "11:00:00", actor: "system", text: "不应出现" },
      cursor: 99,
    });
    listeners.get("task.timeline")?.({
      taskId: "t1",
      record: { id: 11, ts: "11:00:00", actor: "system", text: "加载中的记录" },
      cursor: 11,
    });
    await act(async () => {
      resolveInitial?.({
        ok: true,
        data: {
          items: [{ id: 10, ts: "10:00:00", actor: "system", text: "已持久化记录" }],
          nextCursor: 10,
          highWatermark: 10,
        },
      });
    });

    expect(await screen.findByText("已持久化记录")).toBeTruthy();
    expect(screen.getAllByText("加载中的记录")).toHaveLength(1);
    expect(screen.queryByText("不应出现")).toBeNull();
  });

  it("等待人工处理时在流程页内展示确认卡，不用遮罩弹窗阻断流程查看", async () => {
    const { bridge } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("region", { name: "流程人工处理" })).toBeTruthy();
    expect(screen.getByText("当前流程已在此节点暂停。请根据下方信息继续执行；如需线下或手动处理，可先保留此流程页处理上下文，完成后再继续。")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("记录流")).toBeTruthy();
    expect(screen.getByText("N1 拉取工单")).toBeTruthy();
  });

  it("确认卡可暂停流程交给人工处理，同时保留当前流程上下文", async () => {
    const { bridge, calls } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "暂停流程，人工处理" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({ channel: "task.pause", payload: { taskId: "t1" } });
    });
  });

  it("源码定位结果需要人工确认后才能进入修复方案", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "LOCATING",
      nodeIndex: 5,
      pending: {
        approvalId: "ap-source-confirm",
        gate: "SOURCE_LOCATE_CONFIRM",
        payload: {
          title: "确认源码定位结果",
          reason: "源码定位已完成，请检查候选文件、行号和分析依据。",
          sourceRepository: { id: "repo-main", name: "主源码", path: "/src/main" },
          suspects: [{ repoId: "repo-main", file: "App.kt", line: 42, evidence: "stack frame" }],
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "确认源码定位结果（SOURCE_LOCATE_CONFIRM）" })).toBeTruthy();
    expect(screen.getByText("App.kt:42")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "驳回" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "定位合理，继续生成修复方案" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-source-confirm",
          decision: "approve",
        },
      });
    });
  });

  it("G1 可由人工确认方案合理后开始修复", async () => {
    const { bridge, calls } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("修复方案审批（G1）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "已处理，继续下一步" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap1",
          decision: "approve",
          payload: { action: "confirm" },
        },
      });
    });
  });

  it("G1 支持提交人工反馈以进行多轮修复方案讨论", async () => {
    const view: TaskView = {
      ...baseView,
      pending: {
        approvalId: "ap-plan-dialog",
        gate: "G1",
        payload: {
          title: "修复方案审批",
          plan: "增加启动空指针保护。",
          revision: 2,
          conversation: [
            { role: "assistant", content: "初始方案：检查启动初始化链路。", revision: 1 },
            { role: "human", content: "请补充回归测试范围。" },
            { role: "assistant", content: "第 2 轮方案：增加空指针保护和回归测试。", revision: 2 },
          ],
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("第 2 轮待确认方案")).toBeTruthy();
    expect(screen.getByText("请补充回归测试范围。")).toBeTruthy();
    const feedback = screen.getByLabelText("对当前修复方案的反馈");
    fireEvent.change(feedback, { target: { value: "请增加低端机启动回归用例。" } });
    fireEvent.click(screen.getByRole("button", { name: "提交反馈，重新生成方案" }));

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-plan-dialog",
          decision: "approve",
          payload: { action: "revise", feedback: "请增加低端机启动回归用例。" },
        },
      });
    });
  });

  it("日志下载决策展示云盘、描述链接和 Jira 附件压缩包", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "ap-log-sources",
        gate: "LOG_DOWNLOAD_DECISION",
        payload: {
          title: "是否下载日志",
          downloadSources: [
            {
              kind: "cloud-share",
              name: "SOC17MT6878NA-21680.zip",
              url: "https://pan.tcl.com/s/HvkmKrEYTq0",
            },
            {
              kind: "description-archive",
              name: "bugtrace.zip",
              url: "https://downloads.example.com/bugtrace.zip",
            },
            {
              kind: "attachment-archive",
              name: "device-logs.zip",
              attachmentId: "attachment-zip",
              size: 2 * 1024 * 1024,
            },
          ],
        },
      },
    };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByLabelText("待下载日志来源")).toBeTruthy();
    expect(screen.getByText(/SOC17MT6878NA-21680\.zip/)).toBeTruthy();
    expect(screen.getByText(/device-logs\.zip/)).toBeTruthy();
    expect(screen.getByText(/2\.0 MB/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "打开下载链接" })[0]?.getAttribute("href")).toBe(
      "https://pan.tcl.com/s/HvkmKrEYTq0",
    );
  });

  it("日志来源可调用通用下载接口并显示实时进度", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "ap-log-url-download",
        gate: "LOG_DOWNLOAD_DECISION",
        payload: {
          title: "下载日志",
          downloadSources: [
            {
              kind: "description-archive",
              url: "https://file-cloud-test-cms-tmp-o.api.leiniao.com/13/cloud-test-cms-tmp/017806949072700000988920199.zip",
            },
          ],
        },
      },
    };
    const calls: Array<{ channel: string; payload: unknown }> = [];
    let progressHandler: ((payload: unknown) => void) | undefined;
    const bridge: IpcBridge = {
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "task.get") return { ok: true, data: view };
        if (channel === "task.timeline.get") {
          return { ok: true, data: { items: [], nextCursor: 0, highWatermark: 0 } };
        }
        if (channel === "download.start") return { ok: true, data: { jobId: "download-zip" } };
        return { ok: true, data: {} };
      },
      on: (topic, handler) => {
        if (topic === "task.progress") progressHandler = handler;
        return () => undefined;
      },
    };
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const downloadButton = await screen.findByRole("button", { name: "下载日志" });
    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "download.start",
        payload: {
          url: "https://file-cloud-test-cms-tmp-o.api.leiniao.com/13/cloud-test-cms-tmp/017806949072700000988920199.zip",
          filename: "017806949072700000988920199.zip",
        },
      });
    });

    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: "下载中…" })).toBeTruthy();
      expect(progressHandler).toBeTypeOf("function");
    });

    await act(async () => {
      progressHandler?.({
        jobId: "download-zip",
        phase: "downloading",
        percent: 55,
        message: "正在分片下载",
      });
    });
    expect(await screen.findByText(/下载中 55%/)).toBeTruthy();
    expect(screen.getByLabelText("下载进度：017806949072700000988920199.zip")).toHaveProperty("value", 55);

    await act(async () => {
      progressHandler?.({
        jobId: "download-zip",
        phase: "done",
        percent: 100,
        message: "/Users/test/Downloads/017806949072700000988920199.zip",
      });
    });
    expect(await screen.findByText(/下载完成：\/Users\/test\/Downloads\/017806949072700000988920199\.zip/)).toBeTruthy();
  });

  it("日志下载决策要求人工确认是否需要日志", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "ap-log-decision",
        gate: "LOG_DOWNLOAD_DECISION",
        payload: {
          title: "是否下载日志",
          reason: "请确认当前问题是否需要下载并分析日志。",
          downloadDir: "/tmp/downloads/MX-1",
          attachmentAdmission: {
            totalBytes: 120 * 1024 ** 2,
            warningCount: 1,
            requiresSecondConfirmation: false,
            inventory: [
              {
                attachmentId: "log-1",
                filename: "device.log",
                sizeBytes: 120 * 1024 ** 2,
                mimeType: "text/plain",
                created: "2026-09-16T00:00:00.000Z",
              },
            ],
          },
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    const { unmount } = render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "是否下载日志（LOG_DOWNLOAD_DECISION）" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "驳回" })).toBeNull();
    expect(screen.getByText(/1 个附件超过提示阈值/)).toBeTruthy();
    expect(screen.getByText(/device\.log/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "已处理，继续下一步" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "下载日志并分析" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-log-decision",
          decision: "approve",
          payload: { mode: "download" },
        },
      });
    });

    unmount();
    const { bridge: skipBridge, calls: skipCalls } = makeBridge(view);
    render(<FlowPage bridge={skipBridge} taskId="t1" onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "已处理，继续下一步" }));
    await vi.waitFor(() => {
      expect(skipCalls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-log-decision",
          decision: "approve",
          payload: { mode: "skip" },
        },
      });
    });
  });

  it("大日志附件要求展示精确清单并二次确认", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "ap-log-confirm",
        gate: "LOG_DOWNLOAD_CONFIRMATION",
        payload: {
          title: "大附件下载二次确认",
          reason: "至少一个日志附件超过二次确认阈值。",
          attachmentAdmission: {
            totalBytes: 600 * 1024 ** 2,
            warningCount: 1,
            requiresSecondConfirmation: true,
            inventory: [
              {
                attachmentId: "log-large",
                filename: "large.log",
                sizeBytes: 600 * 1024 ** 2,
                mimeType: "text/plain",
                created: "2026-09-16T00:00:00.000Z",
              },
            ],
          },
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "大附件下载二次确认（LOG_DOWNLOAD_CONFIRMATION）" })).toBeTruthy();
    expect(screen.getByText(/large\.log/)).toBeTruthy();
    expect(screen.getByText(/需要二次确认的大附件/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认下载这些附件" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-log-confirm",
          decision: "approve",
          payload: { mode: "download" },
        },
      });
    });
  });

  it.each([undefined, false] as const)("无法自动下载时保留手动下载或直接源码定位（agentDownloaded: %s）", async (agentDownloaded) => {
    const view: TaskView = {
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "ap-log-download",
        gate: "LOG_DOWNLOAD",
        payload: {
          title: "日志下载确认",
          reason: "未配置 Jira 实例，未能自动下载日志附件。",
          downloadDir: "/tmp/downloads/MX-1",
          agentDownloaded,
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    const { unmount } = render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "日志下载确认（LOG_DOWNLOAD）" })).toBeTruthy();
    expect(screen.getByText("/tmp/downloads/MX-1")).toBeTruthy();
    expect(screen.getByText("请先在工单详情页手动下载日志到以下目录，再返回此流程点击继续：")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "使用 Agent 已下载日志" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试日志 Agent" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "已处理，继续下一步" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-log-download",
          decision: "approve",
          payload: { mode: "manual" },
        },
      });
    });

    unmount();
    const { bridge: skipBridge, calls: skipCalls } = makeBridge(view);
    render(<FlowPage bridge={skipBridge} taskId="t1" onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "不需要日志，直接源码定位" }));
    await vi.waitFor(() => {
      expect(skipCalls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-log-download",
          decision: "approve",
          payload: { mode: "skip" },
        },
      });
    });
  });

  it("下载失败且未提供目录时不展示空的目录指引", async () => {
    const { bridge } = makeBridge({
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "failed-log-agent",
        gate: "LOG_DOWNLOAD",
        payload: { title: "日志下载 Agent 需要人工处理", reason: "模型调用失败", agentRetry: true },
      },
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("自动下载未完成，可重试日志 Agent，或在工单详情页手动下载日志后继续。")).toBeTruthy();
    expect(screen.queryByText("请先在工单详情页手动下载日志到以下目录，再返回此流程点击继续：")).toBeNull();
    expect(screen.getByRole("button", { name: "重试日志 Agent" })).toBeTruthy();
  });

  it("日志已准备后仍需人工确认是否分析", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "LOGS_DOWNLOADED",
      nodeIndex: 2,
      pending: {
        approvalId: "ap-log-analysis",
        gate: "LOG_ANALYSIS",
        payload: {
          title: "是否分析日志",
          reason: "日志已准备完成。请确认是否使用日志分析。",
          fileCount: 1,
          downloadDir: "/tmp/downloads/MX-1",
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    const { unmount } = render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "是否分析日志（LOG_ANALYSIS）" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "驳回" })).toBeNull();
    expect(screen.getByRole("button", { name: "已处理，继续下一步" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "已处理，继续下一步" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-log-analysis",
          decision: "approve",
          payload: { mode: "analyze" },
        },
      });
    });

    unmount();
    const { bridge: skipBridge, calls: skipCalls } = makeBridge(view);
    render(<FlowPage bridge={skipBridge} taskId="t1" onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "不分析日志，直接源码定位" }));
    await vi.waitFor(() => {
      expect(skipCalls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-log-analysis",
          decision: "approve",
          payload: { mode: "skip" },
        },
      });
    });
  });

  it("ROUTE_CONFIRM 展示自动路由并可确认当前路由", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "ROUTING",
      nodeIndex: 3,
      pending: {
        approvalId: "ap-route-confirm",
        gate: "ROUTE_CONFIRM",
        payload: {
          title: "确认 Agent 路由",
          reason: "自动路由已完成。可确认当前 Agent，或在此检查点人工改派后继续源码定位。",
          route: {
            agents: ["crash-agent", "android-agent"],
            basis: "日志与工单描述命中 Android 启动崩溃能力。",
          },
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "确认 Agent 路由（ROUTE_CONFIRM）" })).toBeTruthy();
    expect(screen.getByText("crash-agent, android-agent")).toBeTruthy();
    expect(screen.getByText("日志与工单描述命中 Android 启动崩溃能力。")).toBeTruthy();
    expect((screen.getByLabelText("改派 Agent ID") as HTMLInputElement).value).toBe(
      "crash-agent, android-agent",
    );

    fireEvent.click(screen.getByRole("button", { name: "确认当前路由" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-route-confirm",
          decision: "approve",
          payload: undefined,
        },
      });
    });
  });

  it("ROUTE_CONFIRM 校验逗号分隔 Agent ID，并在改派后刷新任务", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "ROUTING",
      nodeIndex: 3,
      pending: {
        approvalId: "ap-route-override",
        gate: "ROUTE_CONFIRM",
        payload: {
          title: "确认 Agent 路由",
          reason: "自动路由已完成。",
          route: { agents: ["automatic-agent"], basis: "自动路由理由" },
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const input = await screen.findByLabelText("改派 Agent ID");
    const initialGetCount = calls.filter((call) => call.channel === "task.get").length;
    fireEvent.change(input, { target: { value: "valid-agent, ,other-agent" } });
    fireEvent.click(screen.getByRole("button", { name: "改派并继续" }));
    expect((await screen.findByRole("alert")).textContent).toContain("不能包含空项");
    expect(calls.some((call) => call.channel === "task.overrideRoute")).toBe(false);

    fireEvent.change(input, { target: { value: "manual-agent, android.agent, manual-agent" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "改派并继续" }));
    });
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.overrideRoute",
        payload: { taskId: "t1", agentIds: ["manual-agent", "android.agent"] },
      });
      expect(calls.filter((call) => call.channel === "task.get").length).toBeGreaterThan(
        initialGetCount,
      );
    });
    expect((await screen.findByRole("status")).textContent).toContain("路由已改派，正在继续流程");
  });

  it("ROUTE_CONFIRM 显示主进程改派错误并保留可重试操作", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "ROUTING",
      nodeIndex: 3,
      pending: {
        approvalId: "ap-route-error",
        gate: "ROUTE_CONFIRM",
        payload: {
          title: "确认 Agent 路由",
          reason: "自动路由已完成。",
          route: { agents: ["automatic-agent"], basis: "自动路由理由" },
        },
      },
    };
    const { bridge } = makeBridge(view, (channel) =>
      channel === "task.overrideRoute"
        ? { ok: false, error: { code: "E_TASK_STATE", message: "当前路由检查点已过期" } }
        : undefined,
    );
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "改派并继续" }));
    expect((await screen.findByRole("alert")).textContent).toContain("当前路由检查点已过期");
    expect((screen.getByRole("button", { name: "改派并继续" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("N5 未配置源码时提示配置，并允许重新检测", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "ROUTING",
      nodeIndex: 4,
      pending: {
        approvalId: "ap-source-config",
        gate: "SOURCE_CONFIG",
        payload: { title: "配置源码", reason: "未配置可用的本地源码路径，无法进行源码定位。" },
      },
    };
    const onConfigureSources = vi.fn();
    const { bridge, calls } = makeBridge(view);
    render(
      <FlowPage
        bridge={bridge}
        taskId="t1"
        onBack={vi.fn()}
        onConfigureSources={onConfigureSources}
      />,
    );

    expect(await screen.findByRole("heading", { name: "配置源码（SOURCE_CONFIG）" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "驳回" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "配置源码" }));
    expect(onConfigureSources).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "已处理，继续下一步" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-source-config",
          decision: "approve",
          payload: { mode: "retry" },
        },
      });
    });
  });

  it("N5 配置多个源码时必须选定一个再继续", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "ROUTING",
      nodeIndex: 4,
      pending: {
        approvalId: "ap-source-select",
        gate: "SOURCE_SELECT",
        payload: {
          title: "选择源码",
          repositories: [
            { id: "app", name: "主应用", path: "/src/app" },
            { id: "library", name: "基础库", path: "/src/library" },
          ],
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const continueButton = await screen.findByRole("button", { name: "已处理，继续下一步" });
    expect((continueButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /基础库/ }));
    expect((continueButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(continueButton);
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: {
          taskId: "t1",
          approvalId: "ap-source-select",
          decision: "approve",
          payload: { repositoryId: "library" },
        },
      });
    });
  });

  it.each(["approve", "reject"] as const)("G2 确认提交可%s", async (decision) => {
    const view: TaskView = {
      ...baseView,
      phase: "COMMITTED",
      nodeIndex: 9,
      pending: {
        approvalId: "ap2",
        gate: "G2",
        payload: { title: "确认提交", files: [], diffPreview: "diff" },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: "确认提交（G2）" })).toBeTruthy();
    const button = screen.getByRole("button", { name: decision === "approve" ? "已处理，继续下一步" : "驳回" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "task.approve",
        payload: { taskId: "t1", approvalId: "ap2", decision, payload: undefined },
      });
    });
  });

  it("G2 审批失败时显示错误并允许再次操作", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "COMMITTED",
      nodeIndex: 9,
      pending: { approvalId: "ap2", gate: "G2", payload: { title: "确认提交" } },
    };
    const { bridge } = makeBridge(view, (channel) =>
      channel === "task.approve"
        ? { ok: false, error: { code: "E_GATE_REQUIRED", message: "审批凭证已过期" } }
        : undefined,
    );
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const approve = await screen.findByRole("button", { name: "已处理，继续下一步" });
    fireEvent.click(approve);

    expect(await screen.findByText("审批凭证已过期")).toBeTruthy();
    expect((screen.getByRole("button", { name: "已处理，继续下一步" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect((screen.getByRole("button", { name: "驳回" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("重新进入已保存的只读任务时还原已走节点和审批状态", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "COMMITTED",
      nodeIndex: 9,
      live: false,
      pending: { approvalId: "ap2", gate: "G2", payload: { title: "确认提交" } },
      output: { commit: { hash: "abc123" } },
    };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("已保存的审批状态：确认提交（G2）")).toBeTruthy();
    expect(screen.getByRole("button", { name: /done N9 修复完成/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /waiting N10 确认提交\(G2\)/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /pending N11 提交/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "已处理，继续下一步" })).toBeNull();
  });

  it("G4 走单表单：未选流转时禁止已处理继续", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "TRANSITIONING",
      nodeIndex: 15,
      pending: {
        approvalId: "ap4",
        gate: "G4",
        payload: {
          title: "走单",
          transitions: [
            { id: "21", name: "Resolve" },
            { id: "31", name: "Close" },
          ],
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("走单（G4）")).toBeTruthy();
    const approveBtn = screen.getByRole("button", { name: "已处理，继续下一步" }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("目标流转"), { target: { value: "21" } });
    expect((screen.getByRole("button", { name: "已处理，继续下一步" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "已处理，继续下一步" }));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "task.approve")).toBe(true);
    });
  });

  it("失败的运行中任务重试后立即刷新任务视图", async () => {
    const view: TaskView = { ...baseView, pending: null, phase: "FAILED", status: "RUNNING" };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    await screen.findByRole("button", { name: "重试" });
    const initialGetCount = calls.filter((call) => call.channel === "task.get").length;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({ channel: "task.retry", payload: { taskId: "t1" } });
      expect(calls.filter((call) => call.channel === "task.get").length).toBeGreaterThan(
        initialGetCount,
      );
    });
  });

  it("恢复转人工后提示新建任务且不显示重试", async () => {
    const view: TaskView = {
      ...baseView,
      pending: null,
      phase: "FAILED",
      status: "PAUSED",
      output: { recovery: { state: "manual_required" } },
    };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("需人工核对后新建任务")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("恢复核对中不显示继续或审批操作", async () => {
    const checkingView: TaskView = {
      ...baseView,
      pending: null,
      phase: "ANALYZING",
      status: "PAUSED",
      output: { recovery: { state: "checking" } },
    };
    const { bridge } = makeBridge(checkingView);
    const { rerender } = render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("正在核对任务恢复状态，暂不可继续或审批")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /继续执行/ })).toBeNull();

    const pendingCheckingView: TaskView = {
      ...checkingView,
      pending: baseView.pending,
    };
    const { bridge: pendingBridge } = makeBridge(pendingCheckingView);
    rerender(<FlowPage bridge={pendingBridge} taskId="t1" onBack={vi.fn()} />);

    await screen.findByText("正在核对任务恢复状态，暂不可继续或审批");
    expect(screen.queryByRole("region", { name: "流程人工处理" })).toBeNull();
    expect(screen.queryByRole("button", { name: "已处理，继续下一步" })).toBeNull();
  });

  it("排队中的任务不显示继续执行按钮", async () => {
    const view: TaskView = {
      ...baseView,
      pending: null,
      phase: "QUERYING",
      nodeIndex: 0,
      queueState: "QUEUED",
    };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("排队中")).toBeTruthy();
    expect(screen.getByRole("button", { name: /pending N1 拉取工单/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /继续执行/ })).toBeNull();
  });

  it("用户终止后显示重试，保留记录流并按新一轮检查点显示节点状态", async () => {
    const abortedView: TaskView = {
      ...baseView,
      pending: null,
      phase: "ANALYZING",
      status: "ABORTED",
      nodeIndex: 3,
      lastError: "用户中止",
    };
    const restartedView: TaskView = {
      ...abortedView,
      phase: "FETCHED",
      status: "RUNNING",
      nodeIndex: 1,
      lastError: undefined,
    };
    let restarted = false;
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const bridge: IpcBridge = {
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "task.retry") {
          restarted = true;
          return { ok: true, data: { ok: true } };
        }
        if (channel === "task.get") return { ok: true, data: restarted ? restartedView : abortedView };
        if (channel === "task.timeline.get") {
          const afterId = (payload as { afterId?: number }).afterId;
          const initial = { id: 10, ts: "10:00:00", actor: "system", text: "上一轮记录" };
          const retried = {
            id: 20,
            ts: "10:01:00",
            actor: "human",
            text: "重新开始分析（保留此前记录）",
          };
          const items = restarted
            ? afterId === undefined
              ? [initial, retried]
              : afterId < retried.id
                ? [retried]
                : []
            : afterId === undefined
              ? [initial]
              : [];
          const highWatermark = restarted ? retried.id : initial.id;
          return {
            ok: true,
            data: { items, nextCursor: items.at(-1)?.id ?? afterId ?? highWatermark, highWatermark },
          };
        }
        return { ok: true, data: {} };
      },
      on: () => () => undefined,
    };
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    expect(await screen.findByText("上一轮记录")).toBeTruthy();
    expect(screen.getByText("中止")).toBeTruthy();
    expect(screen.getByRole("button", { name: /aborted N4 路由/ })).toBeTruthy();
    expect(screen.queryByText("用户中止")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => expect(calls).toContainEqual({ channel: "task.retry", payload: { taskId: "t1" } }));
    expect(await screen.findByText("重新开始分析（保留此前记录）")).toBeTruthy();
    expect(screen.getByText("上一轮记录")).toBeTruthy();
    expect(screen.getByRole("button", { name: /done N1 拉取工单/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /running N2 下载日志/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /pending N3 日志分析/ })).toBeTruthy();
  });

  it("重试失败时显示错误而不是静默", async () => {
    const view: TaskView = { ...baseView, pending: null, phase: "FAILED", status: "RUNNING" };
    const { bridge } = makeBridge(view, (channel) =>
      channel === "task.retry"
        ? { ok: false, error: { code: "E_TASK_STATE", message: "仅失败任务可重试" } }
        : undefined,
    );
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect((await screen.findByText("仅失败任务可重试")).className).toBe("error-message");
  });

  it("归档失败任务不显示无法执行的重试按钮", async () => {
    const view: TaskView = { ...baseView, pending: null, phase: "FAILED", live: false };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    await screen.findByText("MX-1 分析流程");
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("未结束的暂停任务显示继续执行并调用恢复 IPC", async () => {
    const view: TaskView = {
      ...baseView,
      pending: null,
      phase: "ANALYZING",
      nodeIndex: 3,
      status: "PAUSED",
      queueState: "PAUSED_BY_USER",
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /继续执行/ }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({ channel: "task.resume", payload: { taskId: "t1" } });
    });
    expect(screen.queryByText("⏸ 暂停")).toBeNull();
  });

  it("运行中且未结束的任务仍显示暂停和中止操作", async () => {
    const view: TaskView = { ...baseView, pending: null, phase: "ANALYZING", nodeIndex: 3 };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("⏸ 暂停")).toBeTruthy();
    expect(screen.getByText("⏹ 中止")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /继续执行/ })).toBeNull();
  });
});


describe("FlowPage Agent Tool Loop 状态", () => {
  it("展示已持久化的运行中、部分完成和回合上限停止状态", async () => {
    const running: TaskView = {
      ...baseView,
      pending: null,
      output: {
        agentToolLoop: { runId: "run-1", state: "running", turns: 2, toolCalls: 2 },
      },
    };
    const { bridge } = makeBridge(running);
    const rendered = render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("Skill 工具运行中")).toBeTruthy();

    const partial: TaskView = {
      ...running,
      output: {
        agentToolLoop: {
          runId: "run-1",
          state: "partial",
          turns: 8,
          toolCalls: 8,
          stopReason: "max_turns",
          stopDetail: { maxTurns: 8 },
        },
      },
    };
    const next = makeBridge(partial);
    rendered.rerender(<FlowPage bridge={next.bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("Skill 部分完成：达到 8 Turn 上限")).toBeTruthy();
  });
});

describe.each(["zh-CN", "en"] as const)("FlowPage log-download Agent (%s)", (language) => {
  const copy = language === "zh-CN" ? {
    title: "日志下载 Agent",
    statuses: {
      running: "Agent 正在运行",
      downloading: "正在下载日志",
      completed: "下载完成",
      manual_required: "需要人工处理",
      cancelled: "已取消",
    },
    attachments: "附件数：2",
    zeroAttachments: "附件数：0",
    reason: "原因：Download authorization expired.",
    ready: "Agent 已下载的日志保存在主机私有目录中，可继续分析。",
    useLogs: "使用 Agent 已下载日志",
    retry: "重试日志 Agent",
    location: "日志路径",
    temporary: "临时目录，分析完成后自动清理",
    cleaned: "临时日志已清理",
  } : {
    title: "Log-download Agent",
    statuses: {
      running: "Agent running",
      downloading: "Downloading logs",
      completed: "Download completed",
      manual_required: "Manual handling required",
      cancelled: "Cancelled",
    },
    attachments: "Attachments: 2",
    zeroAttachments: "Attachments: 0",
    reason: "Reason: Download authorization expired.",
    ready: "Agent-downloaded logs are stored privately on the host and are ready for analysis.",
    useLogs: "Use Agent-downloaded logs",
    retry: "Retry log Agent",
    location: "Log path",
    temporary: "Temporary directory; removed after analysis",
    cleaned: "Temporary logs removed",
  };

  it.each([
    { mode: "automatic", temporary: false },
    { mode: "automatic", temporary: true },
    { mode: "manual", temporary: false },
    { mode: "manual", temporary: true },
    { mode: undefined, temporary: false },
    { mode: undefined, temporary: true },
  ])("shows a $mode log location without Agent metadata (temporary: $temporary)", async ({ mode, temporary }) => {
    await changeAppLanguage(language);
    const directory = "/Users/test/Downloads/Workflow/MX-1/logs";
    const { bridge } = makeBridge({
      ...baseView,
      logLocation: { directory, temporary },
      output: { logDownloadMode: mode },
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const band = await screen.findByRole("status", { name: copy.location });
    expect(band.classList.contains("flow-log-agent")).toBe(true);
    expect(band.classList.contains("card")).toBe(false);
    expect(within(band).getByText(directory).tagName).toBe("CODE");
    expect(screen.getAllByText(directory)).toHaveLength(1);
    expect(screen.queryByText(copy.title)).toBeNull();
    expect(Boolean(within(band).queryByText(copy.temporary))).toBe(temporary);
    expect(screen.queryByText(copy.cleaned)).toBeNull();
  });

  it.each([
    { agentId: "legacy-downloader", status: "completed" },
    { agentId: "log-download-agent", status: "unknown" },
  ])("does not hide a valid location for unsupported Agent metadata: %j", async (logAgent) => {
    await changeAppLanguage(language);
    const directory = "/Users/test/Downloads/Workflow/MX-1/logs";
    const { bridge } = makeBridge({
      ...baseView,
      logLocation: { directory, temporary: false },
      output: { logAgent },
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const band = await screen.findByRole("status", { name: copy.location });
    expect(within(band).getByText(directory)).toBeTruthy();
    expect(screen.queryByText(copy.title)).toBeNull();
  });

  it("shows a completed Agent and its permanent location once without cleanup text", async () => {
    await changeAppLanguage(language);
    const directory = "/Users/test/Downloads/Workflow/MX-1/logs";
    const { bridge } = makeBridge({
      ...baseView,
      logLocation: { directory, temporary: false },
      output: {
        logDownloadMode: "automatic",
        logDownloadStorage: "configured",
        logAgent: { agentId: "log-download-agent", status: "completed", attachmentCount: 2 },
      },
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const band = await screen.findByRole("status", { name: copy.title });
    expect(within(band).getByText(copy.statuses.completed)).toBeTruthy();
    expect(within(band).getByText(copy.attachments)).toBeTruthy();
    expect(within(band).getByText(directory).tagName).toBe("CODE");
    expect(screen.getAllByText(directory)).toHaveLength(1);
    expect(screen.getAllByText(copy.location)).toHaveLength(1);
    expect(screen.queryByRole("status", { name: copy.location })).toBeNull();
    expect(screen.queryByText(copy.temporary)).toBeNull();
    expect(screen.queryByText(copy.cleaned)).toBeNull();
  });

  it.each([false, true])("does not claim configured logs were cleaned (initially available: %s)", async (available) => {
    await changeAppLanguage(language);
    const directory = "/Users/test/Downloads/Workflow/MX-1/logs";
    let current: TaskView = {
      ...baseView,
      logLocation: available ? { directory, temporary: false } : null,
      output: {
        logDownloadMode: "automatic",
        logDownloadStorage: "configured",
        logAgent: { agentId: "log-download-agent", status: "completed" },
      },
    };
    let onStateChanged: ((payload: unknown) => void) | undefined;
    const { bridge } = makeBridge(baseView, (channel) => channel === "task.get" ? { ok: true, data: current } : undefined);
    bridge.on = (topic, handler) => {
      if (topic === "task.state_changed") onStateChanged = handler;
      return () => undefined;
    };
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    await screen.findByRole("status", { name: copy.title });
    if (available) expect(screen.getByText(directory)).toBeTruthy();
    expect(screen.queryByText(copy.cleaned)).toBeNull();

    current = { ...current, logLocation: null };
    await act(async () => { onStateChanged?.({ taskId: "t1" }); });
    expect(screen.queryByText(directory)).toBeNull();
    expect(screen.queryByText(copy.temporary)).toBeNull();
    expect(screen.queryByText(copy.cleaned)).toBeNull();
  });

  it("keeps long paths in the existing wrapping status-band container", async () => {
    await changeAppLanguage(language);
    const directory = `/Users/test/Downloads/${"long-directory-name-".repeat(80)}/logs`;
    const { bridge } = makeBridge({
      ...baseView,
      logLocation: { directory, temporary: false },
      output: {},
    });
    const style = document.createElement("style");
    style.textContent = readFileSync("src/styles.css", "utf8");
    document.head.appendChild(style);
    try {
      render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

      const band = await screen.findByRole("status", { name: copy.location });
      const path = within(band).getByText(directory);
      const location = path.parentElement!;
      expect(path.tagName).toBe("CODE");
      expect(location.classList.contains("flow-log-agent-location")).toBe(true);
      expect(getComputedStyle(band).overflowWrap).toBe("anywhere");
      expect(getComputedStyle(band).flexWrap).toBe("wrap");
      expect(getComputedStyle(location).minWidth).toBe("0");
      expect(band.classList.contains("card")).toBe(false);
    } finally {
      style.remove();
    }
  });

  it.each(["completed", "manual_required"] as const)("shows the downloaded log directory when the Agent is %s", async (status) => {
    await changeAppLanguage(language);
    const directory = "/Users/test/Library/Application Support/Workflow/log-artifacts/jira-log-download-ready";
    const { bridge } = makeBridge({
      ...baseView,
      logLocation: { directory, temporary: true },
      output: { logAgent: { agentId: "log-download-agent", status, attachmentCount: 1 } },
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const band = await screen.findByRole("status", { name: copy.title });
    expect(within(band).getByText(copy.location)).toBeTruthy();
    expect(within(band).getByText(directory).tagName).toBe("CODE");
    expect(within(band).getByText(copy.temporary)).toBeTruthy();
  });

  it("removes the expired directory after automatic log cleanup", async () => {
    await changeAppLanguage(language);
    const directory = "/private/log-artifacts/jira-log-download-cleaned";
    let current: TaskView = {
      ...baseView,
      logLocation: { directory, temporary: true },
      output: { logDownloadMode: "automatic", logAgent: { agentId: "log-download-agent", status: "completed" } },
    };
    let onStateChanged: ((payload: unknown) => void) | undefined;
    const { bridge } = makeBridge(baseView, (channel) => channel === "task.get" ? { ok: true, data: current } : undefined);
    bridge.on = (topic, handler) => {
      if (topic === "task.state_changed") onStateChanged = handler;
      return () => undefined;
    };
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText(directory)).toBeTruthy();

    current = { ...current, logLocation: null };
    await act(async () => { onStateChanged?.({ taskId: "t1" }); });
    expect(await screen.findByText(copy.cleaned)).toBeTruthy();
    expect(screen.queryByText(directory)).toBeNull();
    expect(screen.queryByText(copy.temporary)).toBeNull();
  });

  it.each(["running", "downloading", "completed", "manual_required"] as const)("renders %s in an unframed status band", async (status) => {
    await changeAppLanguage(language);
    const manualRequired = status === "manual_required";
    const { bridge } = makeBridge({
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: null,
      output: {
        logAgent: {
          agentId: "log-download-agent",
          status,
          attachmentCount: status === "running" ? undefined : manualRequired ? 0 : 2,
          reason: manualRequired ? "Download authorization expired." : undefined,
        },
      },
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const band = await screen.findByRole("status", { name: copy.title });
    expect(band.classList.contains("card")).toBe(false);
    const badge = within(band).getByText(copy.statuses[status]);
    expect(badge.classList.contains(`tone-${manualRequired ? "orange" : status === "completed" ? "green" : "blue"}`)).toBe(true);
    expect(screen.getByRole("button", { name: /running N2 下载日志/ })).toBeTruthy();
    if (status === "running") {
      expect(within(band).queryByText(copy.attachments)).toBeNull();
      expect(within(band).queryByText(copy.zeroAttachments)).toBeNull();
    } else {
      expect(within(band).getByText(manualRequired ? copy.zeroAttachments : copy.attachments)).toBeTruthy();
    }
    if (manualRequired) expect(within(band).getByText(copy.reason)).toBeTruthy();
    else expect(within(band).queryByText(copy.reason)).toBeNull();
  });

  it("replaces downloading with a gray cancelled badge and reason after task abort", async () => {
    await changeAppLanguage(language);
    let current: TaskView = {
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: null,
      output: { logAgent: { agentId: "log-download-agent", status: "downloading" } },
    };
    const { bridge } = makeBridge(current, (channel) =>
      channel === "task.get" ? { ok: true, data: current } : undefined,
    );
    let stateChanged: ((payload: unknown) => void) | undefined;
    bridge.on = (topic, handler) => {
      if (topic === "task.state_changed") stateChanged = handler;
      return () => undefined;
    };
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const band = await screen.findByRole("status", { name: copy.title });
    expect(within(band).getByText(copy.statuses.downloading)).toBeTruthy();
    const reason = "Task aborted during download.";
    current = {
      ...current,
      status: "ABORTED",
      output: { logAgent: { agentId: "log-download-agent", status: "cancelled", reason } },
    };
    await act(async () => stateChanged?.({ taskId: "t1" }));

    const badge = await within(band).findByText(copy.statuses.cancelled);
    expect(badge.classList.contains("tone-gray")).toBe(true);
    expect(band.textContent).toContain(reason);
    expect(within(band).queryByText(copy.statuses.downloading)).toBeNull();
    expect(screen.getByRole("button", { name: /aborted N2 下载日志/ })).toBeTruthy();
  });

  it.each(["manual", "skip"] as const)("confirms host-private artifacts with mode %s without a new download", async (mode) => {
    await changeAppLanguage(language);
    const reason = mode === "manual" ? "Agent needs confirmation." : undefined;
    const { bridge, calls } = makeBridge({
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "ap-agent-logs",
        gate: "LOG_DOWNLOAD",
        payload: {
          title: "日志下载确认",
          agentDownloaded: true,
          reason,
          downloadDir: "/host-private/log-artifacts",
        },
      },
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const useLogs = await screen.findByRole("button", { name: copy.useLogs });
    expect(screen.queryByRole("button", { name: copy.retry })).toBeNull();
    expect(screen.getByText(copy.ready)).toBeTruthy();
    if (reason) expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.queryByText("未检测到可分析日志。")).toBeNull();
    expect(screen.queryByText("/host-private/log-artifacts")).toBeNull();
    expect(screen.queryByText("请先在工单详情页手动下载日志到以下目录，再返回此流程点击继续：")).toBeNull();
    expect(screen.queryByText(/系统会校验目录中是否存在/)).toBeNull();
    expect(screen.queryByRole("button", { name: "已处理，继续下一步" })).toBeNull();
    fireEvent.click(mode === "manual" ? useLogs : screen.getByRole("button", { name: "不需要日志，直接源码定位" }));

    await waitFor(() => expect(calls).toContainEqual({
      channel: "task.approve",
      payload: {
        taskId: "t1",
        approvalId: "ap-agent-logs",
        decision: "approve",
        payload: { mode },
      },
    }));
    expect(calls.some(({ channel }) => channel === "download.start")).toBe(false);
  });

  it.each([false, true])("retries only through approval and awaits fresh authorization (agentDownloaded: %s)", async (agentDownloaded) => {
    await changeAppLanguage(language);
    let current: TaskView = {
      ...baseView,
      phase: "FETCHED",
      nodeIndex: 1,
      pending: {
        approvalId: "ap-agent-retry",
        gate: "LOG_DOWNLOAD",
        payload: {
          title: "日志下载确认",
          agentDownloaded,
          agentRetry: true,
        },
      },
    };
    const { bridge, calls } = makeBridge(current, (channel) => {
      if (channel === "task.get") return { ok: true, data: current };
      if (channel === "task.approve") {
        current = {
          ...current,
          pending: {
            approvalId: "ap-fresh-log-decision",
            gate: "LOG_DOWNLOAD_DECISION",
            payload: { title: "是否下载日志" },
          },
        };
        return { ok: true, data: {} };
      }
      return undefined;
    });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    const retry = await screen.findByRole("button", { name: copy.retry });
    expect(screen.getByRole("button", { name: agentDownloaded ? copy.useLogs : "已处理，继续下一步" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "不需要日志，直接源码定位" })).toBeTruthy();
    fireEvent.click(retry);

    expect(await screen.findByRole("heading", { name: "是否下载日志（LOG_DOWNLOAD_DECISION）" })).toBeTruthy();
    expect(calls.filter(({ channel }) => channel === "task.approve")).toEqual([{
      channel: "task.approve",
      payload: {
        taskId: "t1",
        approvalId: "ap-agent-retry",
        decision: "approve",
        payload: { mode: "retry" },
      },
    }]);
    expect(screen.getByRole("button", { name: "下载日志并分析" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.retry })).toBeNull();
    expect(calls.some(({ channel }) => channel === "download.start")).toBe(false);
  });
});
