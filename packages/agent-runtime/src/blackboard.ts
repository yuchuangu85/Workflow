// Blackboard（Agent 分册 §7.2）：五分区、每分区唯一写入者、只增。
import { deepCloneAndFreeze } from "./context";

export type Zone = "evidence" | "suspects" | "hypotheses" | "plan" | "decision";

export interface BlackboardEntry {
  owner: string;
  ts: string;
  data: unknown;
}

const ZONES: Zone[] = ["evidence", "suspects", "hypotheses", "plan", "decision"];

export class Blackboard {
  private readonly zones = new Map<Zone, BlackboardEntry[]>();
  private readonly writers = new Map<Zone, string | null>();

  constructor() {
    for (const zone of ZONES) {
      this.zones.set(zone, []);
      this.writers.set(zone, null);
    }
  }

  // 声明写权限（每分区唯一写入者；同 owner 可幂等重试，禁止替换）。
  claimWriter(zone: Zone, owner: string): void {
    const writer = this.writers.get(zone);
    if (writer === owner) return;
    if (writer !== null) {
      throw new Error(`分区已被声明: ${zone}（写入者 ${writer}）`);
    }
    this.writers.set(zone, owner);
  }

  append(zone: Zone, owner: string, data: unknown): void {
    const writer = this.writers.get(zone);
    if (writer === null) throw new Error(`分区未声明写入者: ${zone}`);
    if (writer !== owner) {
      throw new Error(`分区写入被拒: ${zone}（写入者 ${writer}）`);
    }
    this.zones.get(zone)!.push(
      deepCloneAndFreeze({ owner, ts: new Date().toISOString(), data }),
    );
  }

  get(zone: Zone): BlackboardEntry[] {
    return Object.freeze([...this.zones.get(zone)!]) as BlackboardEntry[];
  }

  snapshot(): Record<Zone, BlackboardEntry[]> {
    return deepCloneAndFreeze({
      evidence: this.get("evidence"),
      suspects: this.get("suspects"),
      hypotheses: this.get("hypotheses"),
      plan: this.get("plan"),
      decision: this.get("decision"),
    });
  }
}
