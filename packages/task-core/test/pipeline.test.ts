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

  it("unsafe 节点即使配置 retries 也不盲重试", async () => {
    const fsm = new TaskFSM(createTask("MX-UNSAFE"));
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
    expect(attempts).toBe(1);
  });

  it("仅 retrySafe 节点按显式 retries 重试", async () => {
    const fsm = new TaskFSM(createTask("MX-SAFE"));
    let attempts = 0;
    const pipeline = new Pipeline(fsm, {
      nodes: [
        {
          name: "N1",
          retries: 2,
          retrySafe: true,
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

  it("unsafe 节点失败时不因并发暂停请求变成可 resume 重放", async () => {
    const fsm = new TaskFSM(createTask("MX-UNSAFE-PAUSE"));
    let paused = false;
    let rejectNode!: (error: Error) => void;
    const nodeResult = new Promise<never>((_resolve, reject) => {
      rejectNode = reject;
    });
    let attempts = 0;
    const pipeline = new Pipeline(fsm, {
      nodes: [{
        name: "N1",
        retries: 3,
        run: async () => {
          attempts += 1;
          return nodeResult;
        },
      }],
      isPaused: () => paused,
    });

    const running = pipeline.run();
    await Promise.resolve();
    paused = true;
    rejectNode(new Error("response lost"));
    const state = await running;

    expect(attempts).toBe(1);
    expect(state.phase).toBe("FAILED");
    expect(state.status).toBe("RUNNING");
    expect(state.nodeIndex).toBe(0);
  });

  it("节点尝试返回错误后优先落实并发中止请求", async () => {
    const fsm = new TaskFSM(createTask("MX-ABORT-ERROR"));
    let aborted = false;
    let rejectNode!: (error: Error) => void;
    const nodeResult = new Promise<never>((_resolve, reject) => {
      rejectNode = reject;
    });
    const pipeline = new Pipeline(fsm, {
      nodes: [{ name: "N1", run: async () => nodeResult }],
      isAborted: () => aborted,
    });

    const running = pipeline.run();
    await Promise.resolve();
    aborted = true;
    rejectNode(new Error("aborted after completion"));
    const state = await running;

    expect(state.phase).toBe("QUERYING");
    expect(state.status).toBe("ABORTED");
    expect(state.nodeIndex).toBe(0);
  });

  it("等待人工节点挂起且保留当前门禁索引，由调用方决定何时推进", async () => {
    const fsm = new TaskFSM(createTask("MX-1"));
    const finished: string[] = [];
    const waiting: string[] = [];
    const pipeline = new Pipeline(fsm, {
      nodes: [
        { name: "N1", run: async () => ({ nextPhase: "FETCHED" }) },
        { name: "N2", run: async () => ({ waitingHuman: true }) },
      ],
      events: {
        onNodeFinished: (node) => finished.push(node),
        onWaitingHuman: (node) => waiting.push(node),
      },
    });
    const state = await pipeline.run();
    expect(state.phase).toBe("FETCHED");
    expect(fsm.state.nodeIndex).toBe(1);
    expect(finished).toEqual(["N1"]);
    expect(waiting).toEqual(["N2"]);
  });

  it("并发 run/resume 共用同一个 in-flight Promise 且节点只执行一次", async () => {
    const fsm = new TaskFSM(createTask("MX-SINGLE-FLIGHT"));
    let attempts = 0;
    let resolveNode!: () => void;
    const nodeResult = new Promise<void>((resolve) => {
      resolveNode = resolve;
    });
    const pipeline = new Pipeline(fsm, {
      nodes: [{
        name: "N1",
        run: async () => {
          attempts += 1;
          await nodeResult;
          return { waitingHuman: true };
        },
      }],
    });

    const first = pipeline.run();
    await Promise.resolve();
    const second = pipeline.run();
    const resumed = pipeline.resume();

    expect(second).toBe(first);
    expect(resumed).toBe(first);
    expect(attempts).toBe(1);

    resolveNode();
    await first;
    expect(attempts).toBe(1);
  });

  it("运行中请求暂停时完成当前节点并在下一节点前暂停", async () => {
    const fsm = new TaskFSM(createTask("MX-PAUSE-BOUNDARY"));
    let paused = false;
    let resolveNode!: () => void;
    const nodeResult = new Promise<void>((resolve) => {
      resolveNode = resolve;
    });
    const order: string[] = [];
    const pipeline = new Pipeline(fsm, {
      nodes: [
        {
          name: "N1",
          run: async () => {
            order.push("N1");
            await nodeResult;
            return { nextPhase: "FETCHED" };
          },
        },
        { name: "N2", run: async () => { order.push("N2"); } },
      ],
      isPaused: () => paused,
    });

    const running = pipeline.run();
    await Promise.resolve();
    paused = true;
    resolveNode();
    const state = await running;

    expect(order).toEqual(["N1"]);
    expect(state.phase).toBe("FETCHED");
    expect(state.nodeIndex).toBe(1);
    expect(state.status).toBe("PAUSED");
  });

  it("等待人工节点仍在边界观察暂停且不推进门禁索引", async () => {
    const fsm = new TaskFSM(createTask("MX-WAITING-PAUSE"));
    let paused = false;
    let resolveNode!: () => void;
    const nodeResult = new Promise<void>((resolve) => {
      resolveNode = resolve;
    });
    const waiting: string[] = [];
    const pipeline = new Pipeline(fsm, {
      nodes: [{
        name: "N1",
        run: async () => {
          await nodeResult;
          return { nextPhase: "FETCHED", waitingHuman: true };
        },
      }],
      isPaused: () => paused,
      events: { onWaitingHuman: (node) => waiting.push(node) },
    });

    const running = pipeline.run();
    await Promise.resolve();
    paused = true;
    resolveNode();
    const state = await running;

    expect(state.phase).toBe("FETCHED");
    expect(state.nodeIndex).toBe(0);
    expect(state.status).toBe("PAUSED");
    expect(waiting).toEqual(["N1"]);
  });

  it("运行中请求中止时完成当前节点并在下一节点前中止", async () => {
    const fsm = new TaskFSM(createTask("MX-ABORT-BOUNDARY"));
    let aborted = false;
    let resolveNode!: () => void;
    const nodeResult = new Promise<void>((resolve) => {
      resolveNode = resolve;
    });
    const order: string[] = [];
    const pipeline = new Pipeline(fsm, {
      nodes: [
        {
          name: "N1",
          run: async () => {
            order.push("N1");
            await nodeResult;
            return { nextPhase: "FETCHED" };
          },
        },
        { name: "N2", run: async () => { order.push("N2"); } },
      ],
      isAborted: () => aborted,
    });

    const running = pipeline.run();
    await Promise.resolve();
    aborted = true;
    resolveNode();
    const state = await running;

    expect(order).toEqual(["N1"]);
    expect(state.phase).toBe("FETCHED");
    expect(state.nodeIndex).toBe(1);
    expect(state.status).toBe("ABORTED");
  });

  it.each(["pause", "abort"] as const)("最终节点完成为 DONE 时忽略迟到的 %s 请求", async (request) => {
    const fsm = new TaskFSM({
      ...createTask("MX-DONE-RACE"),
      phase: "TRANSITIONING",
      nodeIndex: 0,
    });
    let requested = false;
    let resolveNode!: () => void;
    const nodeResult = new Promise<void>((resolve) => {
      resolveNode = resolve;
    });
    const pipeline = new Pipeline(fsm, {
      nodes: [{
        name: "N1",
        run: async () => {
          await nodeResult;
          return { nextPhase: "DONE" };
        },
      }],
      isPaused: () => request === "pause" && requested,
      isAborted: () => request === "abort" && requested,
    });

    const running = pipeline.run();
    await Promise.resolve();
    requested = true;
    resolveNode();
    const state = await running;

    expect(state.phase).toBe("DONE");
    expect(state.status).toBe("RUNNING");
    expect(state.nodeIndex).toBe(1);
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
