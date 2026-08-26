// SkillStore（主设计 §12.4 + UI 分册 §10）：内置/用户级/项目级三级覆盖、热加载、软删除回收站、设默认。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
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

interface PersistedState {
  version: 1;
  entries: Record<string, StateEntry>;
  /** bindTo → 默认 skill id（每节点唯一）。 */
  defaults: Record<string, string>;
}

const BUILTIN_DEFAULTS: Record<string, string> = {
  "n12.commit": "commit.conventional",
  "n16.transition": "transition.default",
};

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
}

export class SkillStore {
  private state: PersistedState;

  constructor(private readonly opts: SkillStoreOptions) {
    this.state = this.loadState();
  }

  // —— 状态持久化 ——
  private loadState(): PersistedState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.stateFile, "utf8")) as PersistedState;
      if (raw?.version === 1 && raw.entries && raw.defaults) return raw;
    } catch {
      // 首次运行/文件损坏：回退默认状态。
    }
    return {
      version: 1,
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

  private entryOf(id: string): StateEntry {
    let e = this.state.entries[id];
    if (!e) {
      e = { level: "builtin", enabled: true, deleted: false };
      this.state.entries[id] = e;
    }
    return e;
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
        assertValidManifest(raw);
        const m = raw as SkillManifest;
        out.set(m.id, m);
      } catch (err) {
        log.warn({ file: f, err }, "跳过非法 skill 清单");
      }
    }
    void level;
    return out;
  }

  private merged(): Map<string, { manifest: SkillManifest; level: SkillLevel }> {
    const merged = new Map<string, { manifest: SkillManifest; level: SkillLevel }>();
    const put = (manifest: SkillManifest, level: SkillLevel): void => {
      const existing = merged.get(manifest.id);
      if (existing && LEVEL_PRIORITY[existing.level] >= LEVEL_PRIORITY[level]) return;
      merged.set(manifest.id, { manifest, level });
    };
    for (const b of BUILTIN_SKILLS) put(b, "builtin");
    for (const [, m] of this.loadDir(this.opts.userDir, "user")) put(m, "user");
    if (this.opts.projectDir) {
      for (const [, m] of this.loadDir(this.opts.projectDir, "project")) put(m, "project");
    }
    return merged;
  }

  // —— 视图 ——
  list(): SkillEntry[] {
    const merged = this.merged();
    const entries: SkillEntry[] = [];
    for (const [id, { manifest, level }] of merged) {
      const st = this.entryOf(id);
      // 软删除的文件可能已不存在：内置在合并视图恒在；自定义被 purge 后从 merged 消失。
      entries.push({
        id,
        name: manifest.name,
        bindTo: manifest.bindTo,
        version: manifest.version,
        level,
        status: st.deleted ? "trashed" : st.enabled ? "enabled" : "disabled",
        isDefault: this.state.defaults[manifest.bindTo] === id,
        effective: !st.deleted && st.enabled,
        manifest,
      });
    }
    return entries;
  }

  /** 解析节点生效 skill：指定 id → 该节点默认 → 第一个启用（UI §10.4 回退语义）。 */
  resolve(bindTo: string, id?: string): SkillManifest | null {
    const entries = this.list();
    const target = id ?? this.state.defaults[bindTo];
    if (target) {
      const hit = entries.find((e) => e.id === target && e.bindTo === bindTo && e.effective);
      if (hit) return hit.manifest;
    }
    return entries.find((e) => e.bindTo === bindTo && e.effective)?.manifest ?? null;
  }

  get(id: string): SkillEntry | undefined {
    return this.list().find((e) => e.id === id);
  }

  // —— 写操作（保存即热加载）——
  save(manifest: SkillManifest, level: SkillLevel): { id: string } {
    assertValidManifest(manifest);
    if (level === "builtin") {
      throw new TypedError("E_PERMISSION", "内置 skill 不可覆盖，请另存为用户/项目级");
    }
    const previousBindTo = this.get(manifest.id)?.bindTo;
    const dir = level === "project" ? this.opts.projectDir : this.opts.userDir;
    if (!dir) throw new TypedError("E_VALIDATION", "未配置对应级别技能目录");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, manifest.id + ".json"), JSON.stringify(manifest, null, 2));
    const isNew = !this.state.entries[manifest.id];
    const st = this.entryOf(manifest.id);
    if (isNew) {
      // 新创建 skill 默认「禁用」，人工启用后生效（UI §10.2）。
      st.enabled = false;
    }
    st.level = level;
    st.deleted = false;
    st.deletedAt = undefined;
    if (previousBindTo && previousBindTo !== manifest.bindTo && this.state.defaults[previousBindTo] === manifest.id) {
      delete this.state.defaults[previousBindTo];
    }
    this.persist();
    return { id: manifest.id };
  }

  /**
   * 将已添加的用户级或项目级 Skill 移到另一个流程节点。
   * 若原节点默认指向该 Skill，会清除旧节点的默认配置，避免遗留无效默认项。
   */
  rebind(id: string, bindTo: SkillBindTo): { id: string; bindTo: SkillBindTo } {
    const entry = this.get(id);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    if (entry.level === "builtin") throw new TypedError("E_PERMISSION", "内置 skill 不可修改导入节点");
    if (entry.bindTo !== bindTo) this.save({ ...entry.manifest, bindTo }, entry.level);
    return { id, bindTo };
  }

  /** 软删除：进回收站（内置不物理删除；UI 层负责二次确认）。 */
  delete(id: string): void {
    const entry = this.get(id);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    const st = this.entryOf(id);
    st.deleted = true;
    st.deletedAt = this.opts.now?.() ?? Date.now();
    // 若为节点默认 → 清除默认（回退到下一可用 skill）。
    for (const bindTo of Object.keys(this.state.defaults)) {
      if (this.state.defaults[bindTo] === id) delete this.state.defaults[bindTo];
    }
    this.persist();
  }

  /** 恢复：内置还原启用态与默认设置；自定义恢复为禁用态待人工启用（UI §10.4）。 */
  restore(id: string): void {
    const entry = this.get(id);
    if (!entry || entry.status !== "trashed") {
      throw new TypedError("E_TASK_STATE", "仅回收站 skill 可恢复: " + id);
    }
    const st = this.entryOf(id);
    st.deleted = false;
    st.deletedAt = undefined;
    st.enabled = entry.level === "builtin";
    // 内置恢复时还原默认设置（若无其他默认）。
    if (entry.level === "builtin" && !this.state.defaults[entry.bindTo]) {
      this.state.defaults[entry.bindTo] = id;
    }
    this.persist();
  }

  /** 永久删除（仅自定义 skill）。 */
  purge(id: string): void {
    const entry = this.get(id);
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
    delete this.state.entries[id];
    for (const bindTo of Object.keys(this.state.defaults)) {
      if (this.state.defaults[bindTo] === id) delete this.state.defaults[bindTo];
    }
    this.persist();
  }

  setDefault(bindTo: string, id: string): void {
    const entry = this.get(id);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    if (entry.bindTo !== bindTo) {
      throw new TypedError("E_VALIDATION", "skill 未绑定该节点: " + bindTo);
    }
    if (entry.status !== "enabled") {
      throw new TypedError("E_TASK_STATE", "仅启用状态 skill 可设为默认");
    }
    this.state.defaults[bindTo] = id;
    this.persist();
  }

  setEnabled(id: string, enabled: boolean): void {
    const entry = this.get(id);
    if (!entry) throw new TypedError("E_NOT_FOUND", "skill 不存在: " + id);
    const st = this.entryOf(id);
    st.enabled = enabled;
    // 禁用默认 skill → 清除默认（回退下一可用）。
    if (!enabled && this.state.defaults[entry.bindTo] === id) {
      delete this.state.defaults[entry.bindTo];
    }
    this.persist();
  }

  // —— 导入导出（UI §10.3 + CLI 同源）——
  export(id: string): string {
    const entry = this.get(id);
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
    assertValidManifest(parsed);
    const manifest = parsed as SkillManifest;
    const existing = this.get(manifest.id);
    if (existing && existing.status !== "trashed") {
      return { imported: 0, conflicts: [{ id: manifest.id }] };
    }
    this.save(manifest, "user");
    return { imported: 1, conflicts: [] };
  }
}
