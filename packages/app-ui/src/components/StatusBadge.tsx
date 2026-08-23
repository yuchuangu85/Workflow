// 双徽标底色（UI 分册 §8.1 颜色规范）：Jira 状态 + 本地任务状态。
export type BadgeTone =
  "green" | "yellow" | "red" | "gray" | "blue" | "indigo" | "purple" | "cyan" | "orange";

const COLORS: Record<BadgeTone, string> = {
  green: "#2e7d32",
  yellow: "#f9a825",
  red: "#c62828",
  gray: "#9e9e9e",
  blue: "#1565c0",
  indigo: "#283593",
  purple: "#6a1b9a",
  cyan: "#00838f",
  orange: "#ef6c00",
};

export function StatusBadge(props: { text: string; tone: BadgeTone }): JSX.Element {
  return (
    <span
      style={{
        display: "inline-block",
        padding: "1px 8px",
        borderRadius: 999,
        fontSize: 12,
        color: "#fff",
        background: COLORS[props.tone],
      }}
    >
      {props.text}
    </span>
  );
}
