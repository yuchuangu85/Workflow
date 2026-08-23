// UI 壳（S15）：全局布局 + 双域搜索；业务页在 S16/S17 接入。
import { AppLayout } from "./components/AppLayout";
import { createBridge } from "./bridge";

export function App(): JSX.Element {
  const bridge = createBridge();
  return (
    <AppLayout bridge={bridge}>
      <h2>工单中心</h2>
      <p>S15 骨架：双域搜索已可用（顶部）；工单列表与详情在 S16 接入。</p>
    </AppLayout>
  );
}
