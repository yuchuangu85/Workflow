export function StatusBadge(props: {
  text: string;
  tone: "green" | "yellow" | "red" | "gray";
}): JSX.Element {
  const color = { green: "#2e7d32", yellow: "#f9a825", red: "#c62828", gray: "#9e9e9e" }[
    props.tone
  ];
  return (
    <span
      style={{
        display: "inline-block",
        padding: "1px 8px",
        borderRadius: 999,
        fontSize: 12,
        color: "#fff",
        background: color,
      }}
    >
      {props.text}
    </span>
  );
}
