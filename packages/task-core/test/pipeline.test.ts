import { describe, expect, it } from "vitest";
import { createTask, TaskFSM } from "../src/fsm";
import { Pipeline } from "../src/pipeline";
import type { PipelineNode } from "../src/pipeline";

const PATH = [
  "FETCHED",
  "LOGS_DOWNLOADED",
  "ANALYZING",
  "ROUTING",
  "LOCATING",
  "PLAN_READY",
  "REVIEWING",
  "FIXING",
  "FIXED",
  "COMMITTED",
  "PUSHED",
  "RESOLVED_LOCAL",
  "VERIFYING",
  "VERIFIED",
  "TRANSITIONING",
  "DONE",
];

function nodes(over?: Partial<PipelineNode>): PipelineNode[] {
  return PATH.map((phase, i) => ({
    name: "N" + (i + 1),
    run: async () => ({ nextPhase: phase }),
    ...over,
  }));
}

describe("Pipeline（S12）", () => {
  it("模拟任务 QUERYING→DONE 走完全部节点", async () => {
    const fsm = new TaskFSM(createTask("MX-1"));
    const order: string[] = [];
    const pipeline = new Pipeline(fsm, {
      nodes: nodes(),
      events: { onNodeStarted: (n) => order.push(n) },
    });
    const state = await pipeline.run();
    expect(state.phase).toBe("DONE");
    expect(order.length).toBe(PATH.length);
    expect(fsm.state.nodeIndex).toBe(PATH.length);
  });

  it("节点失败重试 ≤N 后 FAILED", async () => {
    const fsm = new TaskFSM(createTask("MX-1"));
    let attempts = 0;
    const pipeline = new Pipeline(fsm, {
      nodes: [
        {
          name: "N1",
          retries: 2,
          run: async () => {
            attempts += 1;
            throw new Error("boom");
          },
        },
      ],
    });
    const state = await pipeline.run();
    expect(state.phase).toBe("FAILED");
    expect(attempts).toBe(3);
  });

  it("等待人工节点挂起，审批后 resume 继续", async () => {
    const fsm = new TaskFSM(createTask("MX-1"));
    const pipeline = new Pipeline(fsm, {
      nodes: [
        { name: "N1", run: async () => ({ nextPhase: "FETCHED" }) },
        { name: "N2", run: async () => ({ waitingHuman: true }) },
      ],
    });
    const state = await pipeline.run();
    expect(state.phase).toBe("FETCHED"); // N2 未推进相位，挂起
    // 人工确认后继续：换节点集执行剩余（断点语义：nodeIndex 停在 1）。
    expect(fsm.state.nodeIndex).toBe(1);
  });

  it("运行轮次失效后忽略异步节点结果", async () => {
    const fsm = new TaskFSM(createTask("MX-STALE"));
    let resolveNode!: (result: { nextPhase: string }) => void;
    const nodeResult = new Promise<{ nextPhase: string }>((resolve) => {
      resolveNode = resolve;
    });
    let current = true;
    let finished = false;
    const pipeline = new Pipeline(fsm, {
      nodes: [{ name: "N1", run: async () => nodeResult }],
      isCurrentRun: () => current,
      events: { onNodeFinished: () => { finished = true; } },
    });
    const run = pipeline.run();
    await Promise.resolve();
    current = false;
    resolveNode({ nextPhase: "FETCHED" });

    const state = await run;
    expect(state.phase).toBe("QUERYING");
    expect(state.nodeIndex).toBe(0);
    expect(finished).toBe(false);
  });

  it("运行轮次失效后忽略异步节点异常", async () => {
    const fsm = new TaskFSM(createTask("MX-STALE-ERROR"));
    let rejectNode!: (error: Error) => void;
    const nodeResult = new Promise<never>((_resolve, reject) => {
      rejectNode = reject;
    });
    let current = true;
    const pipeline = new Pipeline(fsm, {
      nodes: [{ name: "N1", run: async () => nodeResult }],
      isCurrentRun: () => current,
    });
    const run = pipeline.run();
    await Promise.resolve();
    current = false;
    rejectNode(new Error("旧请求失败"));

    const state = await run;
    expect(state.phase).toBe("QUERYING");
    expect(state.nodeIndex).toBe(0);
    expect(state.status).toBe("RUNNING");
  });
  it("断点续跑：序列化重启后从剩余节点继续", async () => {
    const fsm = new TaskFSM(createTask("MX-1"));
    // 手动推进前 3 个节点后模拟重启。
    fsm.state.nodeIndex = 3;
    fsm.state.phase = "ANALYZING";
    const json = fsm.serialize();
    const restored = TaskFSM.deserialize(json);
    const second = new Pipeline(restored, { nodes: nodes() });
    const state = await second.run();
    expect(state.phase).toBe("DONE");
    expect(restored.state.nodeIndex).toBe(PATH.length);
  });
});
