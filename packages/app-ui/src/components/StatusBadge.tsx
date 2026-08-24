// 双徽标底色（UI 分册 §8.1 颜色规范）：Jira 状态 + 本地任务状态。
export type BadgeTone =
  "green" | "yellow" | "red" | "gray" | "blue" | "indigo" | "purple" | "cyan" | "orange";

export function StatusBadge(props: { text: string; tone: BadgeTone }): JSX.Element {
  return <span className={`status-badge tone-${props.tone}`}>{props.text}</span>;
}
