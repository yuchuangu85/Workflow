// Skill 类型（config-schema-spec §6 skillManifest + 主设计 §12.4 三级覆盖）。

export type SkillBindTo =
  "n2.log-download" | "n3.log-analysis" | "n8.code-fix" | "n12.commit" | "n16.transition";

export interface SkillRule {
  field: string;
  pattern?: string;
  required?: boolean;
  in?: string[];
  maxLen?: number;
  error?: string;
}

export interface SkillModel {
  temperature?: number;
  maxTokens?: number;
  provider?: string;
}

export interface SkillDefaults {
  targetStatus?: string;
  resolution?: string;
  fixVersionSource?: "ticket" | "fixed" | "none";
}

/** 导入 Skill 文件夹中随附的只读 Python 源文件；运行时不会自动执行。 */
export interface SkillScript {
  path: string;
  language: "python";
  content: string;
  sha256: string;
  size: number;
}

export interface SkillManifest {
  skillManifest: 1;
  id: string;
  name: string;
  version: string;
  bindTo: SkillBindTo;
  prompt?: string;
  /** 上下文变量绑定表：别名 → 变量目录路径（$ticket.key）。 */
  variables?: Record<string, string>;
  rules?: SkillRule[];
  defaults?: SkillDefaults;
  commentTemplate?: string;
  model?: SkillModel;
  scripts?: SkillScript[];
  requiresApproval?: boolean;
}

export type SkillLevel = "builtin" | "user" | "project";
export type SkillStatus = "enabled" | "disabled" | "trashed";

export interface SkillEntry {
  id: string;
  name: string;
  bindTo: string;
  version: string;
  level: SkillLevel;
  status: SkillStatus;
  isDefault: boolean;
  /** 当前是否可被 resolve 选中（enabled 且未进回收站）。 */
  effective: boolean;
  manifest: SkillManifest;
}

/** 三级覆盖顺序（project > user > builtin，主设计 §12.4）。 */
export const LEVEL_PRIORITY: Record<SkillLevel, number> = {
  builtin: 0,
  user: 1,
  project: 2,
};

export function isSkillBindTo(v: unknown): v is SkillBindTo {
  return (
    v === "n2.log-download" ||
    v === "n3.log-analysis" ||
    v === "n8.code-fix" ||
    v === "n12.commit" ||
    v === "n16.transition"
  );
}
