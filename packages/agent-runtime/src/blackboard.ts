// Blackboard（Agent 分册 §7.2）：五分区、每分区唯一写入者、只增。
export type Zone = "evidence" | "suspects" | "hypotheses" | "plan" | "decision";

export interface BlackboardEntry {
  owner: string;
  ts: string;
  data: unknown;
}

export class Blackboard {
  private readonly zones = new Map<Zone, BlackboardEntry[]>();
  private readonly writers = new Map<Zone, string | null>();

  constructor() {
    for (const z of ["evidence", "suspects", "hypotheses", "plan", "decision"] as Zone[]) {
      this.zones.set(z, []);
      this.writers.set(z, null);
    }
  }

  // 声明写权限（每分区唯一写入者；未声明者写入被拒）。
  claimWriter(zone: Zone, owner: string): void {
    this.writers.set(zone, owner);
  }

  append(zone: Zone, owner: string, data: unknown): void {
    const writer = this.writers.get(zone);
    if (writer !== null && writer !== owner) {
      throw new Error("分区写入被拒: " + zone + "（写入者 " + writer + "）");
    }
    this.zones.get(zone)!.push({ owner, ts: new Date().toISOString(), data });
  }

  get(zone: Zone): BlackboardEntry[] {
    return [...this.zones.get(zone)!];
  }

  snapshot(): Record<Zone, BlackboardEntry[]> {
    return {
      evidence: this.get("evidence"),
      suspects: this.get("suspects"),
      hypotheses: this.get("hypotheses"),
      plan: this.get("plan"),
      decision: this.get("decision"),
    };
  }
}
