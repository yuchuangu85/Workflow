// 内置 7 Agent 的 System Prompt 正文（简化版；完整版见 docs/architecture/builtin-agents-prompts.md P2-10 契约）。
import type { AgentDescriptor } from "../types";

export interface BuiltinAgentSpec {
  descriptor: Omit<AgentDescriptor, "manifestVersion">;
  prompt: string;
}

const base =
  "你是 Jira 故障自愈客户端的分析 Agent。任务：对工单做故障分析，形成根因假设、定位源码嫌疑点、给出修复方案草稿。全部只读；不确定就降低置信度并说明。输出中文。";

export const BUILTIN_SPECS: BuiltinAgentSpec[] = [
  {
    descriptor: {
      id: "crash",
      name: "崩溃分析 Agent",
      version: "1.0.0",
      category: ["crash"],
      description: "崩溃/闪退/tombstone",
      match: {
        anyOf: [
          {
            field: "exceptionType",
            in: ["NullPointerException", "IndexOutOfBoundsException", "SIGSEGV", "SIGABRT"],
          },
          { field: "keyword", in: ["FATAL", "crash", "tombstone", "backtrace"] },
        ],
      },
      tools: {
        allow: [
          "jira.getIssue",
          "source.locate",
          "source.readFile",
          "logs.query",
          "git.blame",
          "memory.caseSearch",
        ],
      },
      parallelizable: true,
      handoff: { accepts: ["anr"], emits: ["network", "memory", "business"] },
      model: { temperature: 0.1 },
    },
    prompt:
      base +
      "\n【领域】优先读堆栈顶帧源码；混淆包名先尝试人工还原并标注；关注空指针/越界/生命周期回调/并发。若根因在别的域则发起 handoff。",
  },
  {
    descriptor: {
      id: "anr",
      name: "卡顿分析 Agent",
      version: "1.0.0",
      category: ["anr"],
      description: "ANR/主线程阻塞",
      match: {
        anyOf: [
          { field: "keyword", in: ["ANR", "Input dispatching timed out", "main thread", "卡顿"] },
        ],
      },
      tools: { allow: ["source.locate", "logs.query", "logs.timeline", "git.blame"] },
      parallelizable: true,
      handoff: { accepts: ["perf"], emits: ["crash", "network"] },
      model: { temperature: 0.1 },
    },
    prompt:
      base +
      "\n【领域】读 ANR trace 的 main 线程栈：找锁等待/主线程 IO/Binder 阻塞/死锁/消息队列积压。",
  },
  {
    descriptor: {
      id: "memory",
      name: "内存分析 Agent",
      version: "1.0.0",
      category: ["oom", "memory"],
      description: "OOM/内存泄漏",
      match: {
        anyOf: [
          { field: "exceptionType", in: ["OutOfMemoryError"] },
          { field: "keyword", in: ["OOM", "GC_FOR_ALLOC", "内存泄漏", "内存溢出"] },
        ],
      },
      tools: { allow: ["source.locate", "logs.query", "git.blame"] },
      parallelizable: true,
      handoff: { accepts: ["crash", "perf"], emits: [] },
      model: { temperature: 0.1 },
    },
    prompt:
      base +
      "\n【领域】区分瞬时大内存与泄漏；关注 GC 频次上升、内存水位下降、静态集合持有 Activity、未注销监听器、Bitmap 未回收。",
  },
  {
    descriptor: {
      id: "network",
      name: "网络分析 Agent",
      version: "1.0.0",
      category: ["network"],
      description: "请求失败/超时/弱网",
      match: {
        anyOf: [
          {
            field: "keyword",
            in: [
              "timeout",
              "ConnectException",
              "SocketTimeout",
              "502",
              "503",
              "DNS",
              "超时",
              "弱网",
            ],
          },
          { field: "errorCode", in: ["ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND"] },
        ],
      },
      tools: { allow: ["jira.getIssue", "jira.search", "logs.query", "source.locate"] },
      parallelizable: true,
      handoff: { accepts: ["crash", "anr", "perf"], emits: ["business"] },
      model: { temperature: 0.1 },
    },
    prompt:
      base +
      "\n【领域】按层定位：DNS/连接/TLS/读超时/服务端 5xx；关注超时配置、重试风暴、连接池耗尽、主线程网络。",
  },
  {
    descriptor: {
      id: "perf",
      name: "性能分析 Agent",
      version: "1.0.0",
      category: ["perf"],
      description: "启动慢/掉帧/耗电",
      match: {
        anyOf: [
          {
            field: "keyword",
            in: ["启动耗时", "掉帧", "jank", "耗电", "wakelock", "batterystats", "性能回归"],
          },
        ],
      },
      tools: { allow: ["source.locate", "logs.timeline", "git.log", "git.blame"] },
      parallelizable: true,
      handoff: { accepts: ["anr"], emits: ["memory", "network"] },
      model: { temperature: 0.1 },
    },
    prompt:
      base +
      "\n【领域】启动按阶段拆解；掉帧找主线程 >16ms 操作；耗电找唤醒锁/后台任务/传感器常开；结合 blame 找回归点。",
  },
  {
    descriptor: {
      id: "business",
      name: "业务逻辑 Agent",
      version: "1.0.0",
      category: ["business"],
      description: "逻辑错误/状态错误",
      match: {
        anyOf: [{ field: "keyword", in: ["逻辑错误", "状态错误", "数据不一致", "显示异常"] }],
      },
      tools: { allow: ["jira.getIssue", "jira.search", "jira.getTransitions", "source.locate"] },
      parallelizable: true,
      handoff: { accepts: ["network", "crash"], emits: [] },
      model: { temperature: 0.1 },
    },
    prompt:
      base +
      "\n【领域】梳理业务状态机与数据流，对照日志找状态迁移异常；关注边界条件、并发下单、缓存不一致、版本兼容。",
  },
  {
    descriptor: {
      id: "general",
      name: "通用兜底 Agent",
      version: "1.0.0",
      category: ["general"],
      description: "兜底排障",
      match: {},
      tools: {},
      parallelizable: true,
      handoff: { accepts: [], emits: [] },
      model: { temperature: 0.2 },
    },
    prompt:
      base +
      "\n【领域】通用排障方法论：现象→证据→假设→验证→结论；分类不明给 2 条跨域假设并明确置信度；无法定位时如实说明并给人工排查建议。",
  },
];
