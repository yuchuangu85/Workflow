// UI 壳（S0 空壳）：布局与业务页在 S15~S17 接入。
export function App(): JSX.Element {
  return (
    <div style={{ fontFamily: "sans-serif", padding: 24 }}>
      <h1>Jira 故障自愈 Agent 客户端</h1>
      <p>S0 空壳：桌面（Electron）/ CLI / Web 三形态骨架已就绪。</p>
    </div>
  );
}
