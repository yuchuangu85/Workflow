// SkillStore（主设计 §12.4 + UI 分册 §10）：内置/用户级/项目级三级覆盖、热加载、软删除回收站、设默认。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";
import { createLogger } from "@jira/shared-telemetry";
import { BUILTIN_SKILLS } from "./builtin";
import { assertValidManifest } from "./validate";
import { LEVEL_PRIORITY } from "./types";
import type { SkillBindTo, SkillEntry, SkillLevel, SkillManifest } from "./types";

const log = createLogger("skill.store");

interface StateEntry {
  level: SkillLevel;
  enabled: boolean;
  deleted: boolean;
  deletedAt?: number;
}

interface SkillRef {
  id: string;
  level: SkillLevel;
}

interface PersistedState {
  version: 2;
  entries: Record<string, StateEntry>;
  /** bindTo → 精确默认 skill scope（每节点唯一）。 */
  defaults: Record<string, SkillRef>;
}

interface LegacyPersistedState {
  version: 1;
  entries: Record<string, StateEntry>;
  defaults: Record<string, string>;
}

const BUILTIN_DEFAULTS: Record<string, SkillRef> = {
  "n12.commit": { id: "commit.conventional", level: "builtin" },
  "n16.transition": { id: "transition.default", level: "builtin" },
};

function stateKey(id: string, level: SkillLevel): string {
  return level + ":" + id;
}

function sameRef(ref: SkillRef | undefined, id: string, level: SkillLevel): boolean {
  return ref?.id === id && ref.level === level;
}

export interface SkillStoreOptions {
  /** 用户级技能目录（~/.mx-jira-agent/skills/）。 */
  userDir: string;
  /** 项目级技能目录（<workspace>/.mx-jira-agent/skills/），可空。 */
  projectDir?: string;
  /** 状态持久化文件（启用/回收站/默认设置）。 */
  stateFile: string;
  now?: () => number;
  /** 热加载回调（保存/删除/恢复/设默认即触发）。 */
  onChanged?: () => void;
  /** 当前显式允许的 LLM provider id；配置后 manifest provider 必须命中。 */
  providerIds?: () => readonly string[];
}

export class SkillStore {
  private state: PersistedState;

  constructor(private readonly opts: SkillStoreOptions) {
    this.state = this.loadState();
  }

  // —— 状态持久化 ——
  private loadState(): PersistedState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.stateFile, "utf8")) as
        PersistedState | LegacyPersistedState;
      if (raw?.version === 2 && raw.entries && raw.defaults) return raw;
      if (raw?.version === 1 && raw.entries && raw.defaults) {
        const entries: Record<string, StateEntry> = {};
        for (const [id, entry] of Object.entries(raw.entries)) {
          entries[stateKey(id, entry.level)] = entry;
        }
        const defaults: Record<string, SkillRef> = {};
        for (const [bindTo, id] of Object.entries(raw.defaults)) {
          defaults[bindTo] = { id, level: raw.entries[id]?.level ?? "builtin" };
        }
        return { version: 2, entries, defaults };
      }
    } catch {
      // 首次运行/文件损坏：回退默认状态。
    }
    return {
      version: 2,
      entries: {},
      defaults: { ...BUILTIN_DEFAULTS },
    };
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.opts.stateFile), { recursive: true });
      fs.writeFileSync(this.opts.stateFile, JSON.stringify(this.state, null, 2));
    } catch (err) {
      log.warn({ err }, "技能状态持久化失败");
    }
    this.opts.onChanged?.();
  }

  private entryOf(id: string, level: SkillLevel): StateEntry {
    const key = stateKey(id, level);
    let e = this.state.entries[key];
    if (!e) {
      e = { level, enabled: level === "builtin", deleted: false };
      this.state.entries[key] = e;
    }
    return e;
  }

  private validationOptions(): { providerIds?: string[] } {
    const providerIds = this.opts.providerIds?.();
    return providerIds === undefined ? {} : { providerIds: [...providerIds] };
  }

  // —— 三级清单加载与合并（project > user > builtin，同 id 高优先级生效）——
  private loadDir(dir: string, level: SkillLevel): Map<string, SkillManifest> {
    const out = new Map<string, SkillManifest>();
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      return out;
    }
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as unknown;
        assertValidManifest(raw, this.validationOptions());
        const m = raw as SkillManifest;
        out.set(m.id, m);
      } catch (err) {
        log.warn({ file: f, err }, "跳过非法 skill 清单");
      }
    }
    void level;
    return out;
  }

  private sources(): Array<{ manifest: SkillManifest; level: SkillLevel }> {
    const sources: Array<{ manifest: SkillManifest; level: SkillLevel }> = BUILTIN_SKILLS.map(
      (manifest) => ({ manifest, level: "builtin" }),
    );
    for (const [, manifest] of this.loadDir(this.opts.userDir, "user")) {
      sources.push({ manifest, level: "user" });
    }
    if (this.opts.projectDir) {
      for (const [, manifest] of this.loadDir(this.opts.projectDir, "project")) {
        sources.push({ manifest, level: "project" });
      }
    }
    return sources;
  }

  private winners(
    sources: Array<{ manifest: SkillManifest; level: SkillLevel }>,
  ): Map<string, SkillLevel> {
    const winners = new Map<string, SkillLevel>();
    for (const { manifest, level } of sources) {
      const current = winners.get(manifest.id);
      if (!current || LEVEL_PRIORITY[level] > LEVEL_PRIORITY[current])
        winners.set(manifest.id, level);
    }
    return winners;
  }

  // —— 视图 ——
  list(): SkillEntry[] {
    const sources = this.sources();
    const winners = this.winners(sources);
    return sources.map(({ manifest, level }) => {
      const st = this.entryOf(manifest.id, level);
      const selected = winners.get(manifest.id) === level;
      return {
        id: manifest.id,
        name: manifest.name,
        bindTo: manifest.bindTo,
        version: manifest.version,
        level,
        status: st.deleted ? "trashed" : st.enabled ? "enabled" : "disabled",
        isDefault: sameRef(this.state.defaults[manifest.bindTo], manifest.id, level),
        effective: selected && !st.deleted && st.enabled,
        manifest,
      };
    });
  }

  /** 解析节点生效 skill：指定 id → 该节点默认 → 第一个启用（UI §10.4 回退语义）。 */
  resolve(bindTo: string, id?: string): SkillManifest | null {
    const entries = this.list();
    if (id) {
      return (
        entries.find((entry) => entry.id === id && entry.bindTo === bindTo && entry.effective)
          ?.manifest ?? null
      );
    }
    const defaultRef = this.state.defaults[bindTo];
    if (defaultRef) {
      const hit = entries.find(
        (entry) =>
          entry.id === defaultRef.id &&
          entry.level === defaultRef.level &&
          entry.bindTo === bindTo &&
          entry.effective,
      );
      if (hit) return hit.manifest;
    }
    return entries.find((entry) => entry.bindTo === bindTo && entry.effective)?.manifest ?? null;
  }

  get(id: string, level?: SkillLevel): SkillEntry | undefined {
    const matches = this.list().filter(
      (entry) => entry.id === id && (!level || entry.level === level),
    );
    return matches.sort((a, b) => LEVEL_PRIORITY[b.level] - LEVEL_PRIORITY[a.level])[0];
  }

  // —— 写操作（保存即热加载）——
  save(manifest: SkillManifest, level: SkillLevel): { id: string } {
    assertValidManifest(manifest, this.validationOptions());
    if (level === "builtin") {
      throw new TypedError("E_PERMISSION", "内置 skill 不可覆盖，请另存为用户/项目级");
    }
    const previousBindTo = this.get(manifest.id, level)?.bindTo;
    const dir = level === "project" ? this.opts.projectDir : this.opts.userDir;
    if (!dir) throw new TypedError("E_VALIDATION", "未配置对应级别技能目录");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, manifest.id + ".json"), JSON.stringify(manifest, null, 2));
    const key = stateKey(manifest.id, level);
    const isNew = !this.state.entries[key];
    const st = this.entryOf(manifest.id, level);
    if (isNew) {
      // 新创建 skill 默认「禁用」，人工启用后生效（UI §10.2）。
      st.enabled = false;
    }
    st.level = level;
    st.deleted = false;
    st.deletedAt = undefined;
    if (
      previousBindTo &&
      previousBindTo !== manifest.bindTo &&
      sameRef(this.state.defaults[previousBindTo], manifest.id, level)
    ) {
      delete this.state.defaults[previousBindTo];
    }
    this.persist();
    return { id: manifest.id };
  }

  /**
   * 将已添加的用户级或项目级 Skill 移到另一个流程节点。
   * 若原节点默认指向该 Skill，会清除旧节点的默认配置，避免遗留无效默认项。
   */
  rebind(id: string, bindTo: SkillBindTo, level?: SkillLevel): { id: string; bindTo: SkillBindTo } {
    const entry = this.get(id, level);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    if (entry.level === "builtin")
      throw new TypedError("E_PERMISSION", "内置 skill 不可修改导入节点");
    if (entry.bindTo !== bindTo) this.save({ ...entry.manifest, bindTo }, entry.level);
    return { id, bindTo };
  }

  /** 软删除：进回收站（内置不物理删除；UI 层负责二次确认）。 */
  delete(id: string, level?: SkillLevel): void {
    const entry = this.get(id, level);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    const st = this.entryOf(id, entry.level);
    st.deleted = true;
    st.deletedAt = this.opts.now?.() ?? Date.now();
    // 若为节点默认 → 清除默认（回退到下一可用 skill）。
    for (const bindTo of Object.keys(this.state.defaults)) {
      if (sameRef(this.state.defaults[bindTo], id, entry.level)) delete this.state.defaults[bindTo];
    }
    this.persist();
  }

  /** 恢复：内置还原启用态与默认设置；自定义恢复为禁用态待人工启用（UI §10.4）。 */
  restore(id: string, level?: SkillLevel): void {
    const entry = this.get(id, level);
    if (!entry || entry.status !== "trashed") {
      throw new TypedError("E_TASK_STATE", "仅回收站 skill 可恢复: " + id);
    }
    const st = this.entryOf(id, entry.level);
    st.deleted = false;
    st.deletedAt = undefined;
    st.enabled = entry.level === "builtin";
    // 内置恢复时还原默认设置（若无其他默认）。
    if (entry.level === "builtin" && !this.state.defaults[entry.bindTo]) {
      this.state.defaults[entry.bindTo] = { id, level: entry.level };
    }
    this.persist();
  }

  /** 永久删除（仅自定义 skill）。 */
  purge(id: string, level?: SkillLevel): void {
    const entry = this.get(id, level);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    if (entry.level === "builtin") {
      throw new TypedError("E_PERMISSION", "内置 skill 不可永久删除");
    }
    const dir = entry.level === "project" ? this.opts.projectDir : this.opts.userDir;
    const file = path.join(dir ?? "", id + ".json");
    try {
      if (dir && fs.existsSync(file)) fs.unlinkSync(file);
    } catch (err) {
      log.warn({ id, err }, "清理 skill 文件失败");
    }
    delete this.state.entries[stateKey(id, entry.level)];
    for (const bindTo of Object.keys(this.state.defaults)) {
      if (sameRef(this.state.defaults[bindTo], id, entry.level)) delete this.state.defaults[bindTo];
    }
    this.persist();
  }

  setDefault(bindTo: string, id: string, level?: SkillLevel): void {
    const entry = this.get(id, level);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    if (entry.bindTo !== bindTo) {
      throw new TypedError("E_VALIDATION", "skill 未绑定该节点: " + bindTo);
    }
    if (entry.status !== "enabled") {
      throw new TypedError("E_TASK_STATE", "仅启用状态 skill 可设为默认");
    }
    this.state.defaults[bindTo] = { id, level: entry.level };
    this.persist();
  }

  setEnabled(id: string, enabled: boolean, level?: SkillLevel): void {
    const entry = this.get(id, level);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    const st = this.entryOf(id, entry.level);
    st.enabled = enabled;
    // 禁用默认 skill → 清除默认（回退下一可用）。
    if (!enabled && sameRef(this.state.defaults[entry.bindTo], id, entry.level)) {
      delete this.state.defaults[entry.bindTo];
    }
    this.persist();
  }

  // —— 导入导出（UI §10.3 + CLI 同源）——
  export(id: string, level?: SkillLevel): string {
    const entry = this.get(id, level);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    return JSON.stringify(entry.manifest, null, 2);
  }

  import(content: string): { imported: number; conflicts: Array<{ id: string }> } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new TypedError("E_VALIDATION", "skill 备份格式无效");
    }
    assertValidManifest(parsed, this.validationOptions());
    const manifest = parsed as SkillManifest;
    const existing = this.get(manifest.id, "user");
    if (existing && existing.status !== "trashed") {
      return { imported: 0, conflicts: [{ id: manifest.id }] };
    }
    this.save(manifest, "user");
    return { imported: 1, conflicts: [] };
  }
}
