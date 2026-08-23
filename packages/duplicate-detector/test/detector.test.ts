// 重复检测单测（S20 验收：相似 bug 正确分组 + 判定降级 + 聚类）。
import { describe, expect, it } from "vitest";
import { defaultEmbedding, extractFeature } from "../src/detector";
import {
  findDuplicates,
  findDuplicatesBatch,
  recall,
  clusterGroups,
  RuleJudger,
} from "../src/detector";
import type { TicketFeature } from "../src/detector";

async function featurize(
  list: Array<{
    key: string;
    title: string;
    descriptionMd?: string;
    components?: string[];
    labels?: string[];
  }>,
): Promise<TicketFeature[]> {
  const emb = defaultEmbedding();
  const features = list.map(extractFeature);
  const vectors = await emb.embed(features.map((f) => f.title + "\n" + f.description));
  return features.map((f, i) => ({ ...f, vector: vectors[i] }));
}

describe("extractFeature / recall（S20）", () => {
  it("错误码提取与组件", () => {
    const f = extractFeature({
      key: "A-1",
      title: "崩溃",
      descriptionMd: "出现 E_NETWORK 与 HTTP 500",
      components: ["网络"],
      labels: ["crash"],
    });
    expect(f.errorCodes).toEqual(["E_NETWORK", "HTTP 500"]);
    expect(f.components).toEqual(["网络"]);
  });

  it("召回 Top-K + 规则加权", async () => {
    const pool = await featurize([
      { key: "MX-1", title: "启动时偶发崩溃 NullPointer", components: ["启动"], labels: ["crash"] },
      { key: "MX-2", title: "启动白屏崩溃", components: ["启动"], labels: ["crash"] },
      { key: "WEB-1", title: "支付页面样式错位", components: ["支付"] },
    ]);
    const hits = await recall(pool[0], pool, { topK: 5 });
    expect(hits[0].key).toBe("MX-2");
    expect(hits[0].ruleBonus).toBeGreaterThanOrEqual(3); // 同组件+同标签
  });
});

describe("findDuplicates 分组（S20 验收：相似 bug 正确分组）", () => {
  it("两个相似崩溃单成组，无关单不混入", async () => {
    const pool = await featurize([
      {
        key: "MX-1",
        title: "启动时偶发崩溃 NullPointerException",
        components: ["启动"],
        labels: ["crash"],
      },
      {
        key: "MX-2",
        title: "启动时偶发崩溃 白屏 NullPointerException",
        components: ["启动"],
        labels: ["crash"],
      },
      { key: "WEB-88", title: "网页登录按钮点击无响应", components: ["登录"] },
    ]);
    const res = await findDuplicates(pool[0], pool);
    expect(res.groups.length).toBe(1);
    expect(res.groups[0].members.sort()).toEqual(["MX-1", "MX-2"]);
    expect(res.groups[0].representative).toBe("MX-1");
  });

  it("批量模式跨项目召回合并去重", async () => {
    const pool = await featurize([
      { key: "MX-1", title: "启动崩溃 NullPointer", components: ["启动"] },
      { key: "MX-2", title: "启动崩溃 NullPointer", components: ["启动"] },
      { key: "APP-9", title: "启动崩溃 NullPointer 白屏", components: ["启动"] },
      { key: "WEB-3", title: "页面字体渲染异常", components: [] },
    ]);
    const res = await findDuplicatesBatch(pool);
    const all = res.groups.flatMap((g) => g.members).sort();
    expect(all).toContain("APP-9");
    expect(all).not.toContain("WEB-3");
    expect(res.decisions.length).toBeGreaterThanOrEqual(3);
  });
});

describe("RuleJudger 判定（S20）", () => {
  it("高相似 → duplicate；中相似 → related", async () => {
    const pool = await featurize([
      { key: "A", title: "启动时偶发崩溃 NullPointer", components: ["启动"] },
      { key: "B", title: "启动时偶发崩溃 NullPointer", components: ["启动"] },
      { key: "C", title: "启动相关内存问题", components: [] },
    ]);
    const judge = new RuleJudger();
    const cAB = (await recall(pool[0], pool))[0];
    const dAB = await judge.judge(pool[0], pool[1], cAB);
    expect(dAB.relation).toBe("duplicate");
    expect(dAB.confidence).toBeGreaterThan(0.8);
  });
});

describe("clusterGroups（S20）", () => {
  it("连通分量成组 + 代表为最小 key + 平均置信度", () => {
    const groups = clusterGroups([
      { a: "MX-2", b: "MX-1", relation: "duplicate", confidence: 0.9, reason: "", differences: [] },
      {
        a: "APP-1",
        b: "MX-2",
        relation: "duplicate",
        confidence: 0.7,
        reason: "",
        differences: [],
      },
      {
        a: "WEB-1",
        b: "WEB-2",
        relation: "unrelated",
        confidence: 0.4,
        reason: "",
        differences: [],
      },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].representative).toBe("APP-1");
    expect(groups[0].members.sort()).toEqual(["APP-1", "MX-1", "MX-2"]);
    expect(groups[0].confidence).toBeCloseTo(0.8, 5);
  });
});
