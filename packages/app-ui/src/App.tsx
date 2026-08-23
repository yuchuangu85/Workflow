// UI 壳（S15/S16）：全局布局 + 双域搜索 + MCP 管理页。
import { useState } from "react";
import { createBridge } from "./bridge";
import { AppLayout } from "./components/AppLayout";
import { McpPage } from "./pages/McpPage";

export function App(): JSX.Element {
  const bridge = createBridge();
  const [page, setPage] = useState("工单中心");
  return (
    <AppLayout bridge={bridge} active={page} onNavigate={setPage}>
      {page === "MCP 管理" ? (
        <McpPage bridge={bridge} />
      ) : page === "工单中心" ? (
        <>
          <h2>工单中心</h2>
          <p>S15 骨架：双域搜索已可用（顶部）；工单列表与详情在 S16 接入。</p>
        </>
      ) : (
        <h2>{page}</h2>
      )}
    </AppLayout>
  );
}
