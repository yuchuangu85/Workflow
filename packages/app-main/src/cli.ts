// CLI 形态入口（S0 空壳）：仅打印版本横幅。
// 命令体系（mcp/skill/report/logs/diag/eval）在对应 S 步骤接入。
import * as pkg from "../package.json";

export function banner(): string {
  return `${pkg.name} v${pkg.version}（S0 空壳：三形态骨架已就绪）`;
}

if (typeof require !== "undefined" && require.main === module) {
  console.log(banner());
}
