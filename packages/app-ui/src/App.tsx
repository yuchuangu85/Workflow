// UI 壳（S15~S17）：全局布局 + 双域搜索 + 工单列表/详情 + 分析流程可视化 + MCP 管理页。
import { useEffect, useState } from "react";
import { createBridge } from "./bridge";
import type { IpcBridge } from "./bridge";
import { AppLayout } from "./components/AppLayout";
import { TicketChatPanel } from "./components/TicketChatPanel";
import { AgentPage } from "./pages/AgentPage";
import { ArchivePage } from "./pages/ArchivePage";
import { FlowPage } from "./pages/FlowPage";
import { McpPage } from "./pages/McpPage";
import { LogViewerPage } from "./pages/LogViewerPage";
import { LogManagementPage } from "./pages/LogManagementPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SkillPage } from "./pages/SkillPage";
import { TaskCenterPage } from "./pages/TaskCenterPage";
import { TicketDetailPage } from "./pages/TicketDetailPage";
import { TicketListPage } from "./pages/TicketListPage";
import { useTranslation } from "react-i18next";
import "./i18n";
import { isMemoryDegradedAlert } from "./memory-pressure";
import { readMenuLabelsPreference } from "./navigation-preference";

export function App({ bridge: bridgeOverride }: { bridge?: IpcBridge } = {}): JSX.Element {
  return <AppContent bridgeOverride={bridgeOverride} />;
}

function AppContent({ bridgeOverride }: { bridgeOverride?: IpcBridge }): JSX.Element {
  const { t } = useTranslation();
  const [bridge] = useState(() => bridgeOverride ?? createBridge());
  const [page, setPage] = useState("工单中心");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [flowTaskId, setFlowTaskId] = useState<string | null>(null);
  const [flowChatContext, setFlowChatContext] = useState<{
    taskId: string;
    ticketKey: string | undefined;
  } | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [showMenuLabels, setShowMenuLabels] = useState(readMenuLabelsPreference);
  const [aiConnectionsRevision, setAiConnectionsRevision] = useState(0);
  const [settingsModule, setSettingsModule] = useState<"source" | undefined>(undefined);
  const [returnToFlowFromSettings, setReturnToFlowFromSettings] = useState(false);
  const [memoryDegraded, setMemoryDegraded] = useState(false);

  useEffect(
    () =>
      bridge.on("scheduler.alert", (payload) => {
        const degraded = isMemoryDegradedAlert(payload);
        if (degraded !== null) setMemoryDegraded(degraded);
      }),
    [bridge],
  );
  // 流程页/详情页的来源页：从任务中心进去再返回，要回任务中心而不是工单中心。
  const [origin, setOrigin] = useState("工单中心");

  const openTicket = (key: string, from = page): void => {
    setOpenKey(key);
    setOrigin(from === "工单详情" || from === "分析流程" ? origin : from);
    setPage("工单详情");
  };

  const openFlow = (taskId: string, from = page): void => {
    if (page !== "分析流程" || taskId !== flowTaskId) setFlowChatContext(null);
    setFlowTaskId(taskId);
    setOrigin(from === "工单详情" || from === "分析流程" ? origin : from);
    setPage("分析流程");
  };

  const chatTicketKey =
    page === "工单详情"
      ? (openKey ?? undefined)
      : page === "分析流程" && flowChatContext?.taskId === flowTaskId
        ? flowChatContext.ticketKey
        : undefined;

  return (
    <AppLayout
      bridge={bridge}
      active={page}
      showMenuLabels={showMenuLabels}
      ticketChat={{
        open: chatOpen,
        onToggle: () => setChatOpen((open) => !open),
        panel: chatOpen ? (
          <TicketChatPanel
            bridge={bridge}
            ticketKey={chatTicketKey}
            connectionsRevision={aiConnectionsRevision}
            onClose={() => setChatOpen(false)}
          />
        ) : null,
      }}
      onNavigate={(item) => {
        setOpenKey(null);
        setFlowTaskId(null);
        setSettingsModule(undefined);
        setReturnToFlowFromSettings(false);
        setOrigin(item);
        setPage(item);
      }}
      onSearchSelect={(key) => openTicket(key)}
      onQueueBadgeClick={() => {
        setOpenKey(null);
        setFlowTaskId(null);
        setOrigin("任务中心");
        setPage("任务中心");
      }}
    >
      {/*
       * 工单列表常驻挂载，切换导航只隐藏不卸载：查询结果、查询条件、勾选和拉取进度
       * 都是组件内部状态，一旦卸载就会被销毁，切回工单中心会变成空列表。
       */}
      <div hidden={page !== "工单中心"}>
        <TicketListPage
          bridge={bridge}
          onOpen={openTicket}
          onStartTask={openFlow}
          memoryDegraded={memoryDegraded}
          active={page === "工单中心"}
        />
      </div>
      {page === "工单中心" ? null : page === "工单详情" ? (
        openKey && (
          <TicketDetailPage
            bridge={bridge}
            key={openKey}
            ticketKey={openKey}
            onBack={() => setPage(origin)}
            onOpenFlow={(taskId) => openFlow(taskId)}
          />
        )
      ) : page === "任务中心" ? (
        <TaskCenterPage
          bridge={bridge}
          onOpenFlow={(taskId) => openFlow(taskId, "任务中心")}
          onOpenTicket={(key) => openTicket(key, "任务中心")}
        />
      ) : page === "历史归档" ? (
        <ArchivePage bridge={bridge} onOpenTicket={(key) => openTicket(key, "历史归档")} />
      ) : page === "日志查看" ? (
        <LogViewerPage
          bridge={bridge}
          memoryDegraded={memoryDegraded}
          onOpenTask={(taskId) => openFlow(taskId, "日志查看")}
        />
      ) : page === "MCP 管理" ? (
        <McpPage bridge={bridge} />
      ) : page === "Skill 管理" ? (
        <SkillPage bridge={bridge} />
      ) : page === "Agent 管理" ? (
        <AgentPage bridge={bridge} />
      ) : page === "日志管理" ? (
        <LogManagementPage bridge={bridge} />
      ) : page === "设置" ? (
        <SettingsPage
          bridge={bridge}
          initialModule={settingsModule}
          showMenuLabels={showMenuLabels}
          onMenuLabelsChanged={setShowMenuLabels}
          onAiConnectionsChanged={() => setAiConnectionsRevision((value) => value + 1)}
          onNavigate={setPage}
          onBackToFlow={
            returnToFlowFromSettings && flowTaskId
              ? () => {
                  setReturnToFlowFromSettings(false);
                  setPage("分析流程");
                }
              : undefined
          }
        />
      ) : page === "分析流程" && flowTaskId ? (
        <FlowPage
          bridge={bridge}
          key={flowTaskId}
          taskId={flowTaskId}
          onTicketContextChange={setFlowChatContext}
          onBack={() => setPage(origin)}
          onConfigureSources={() => {
            setFlowChatContext(null);
            setSettingsModule("source");
            setReturnToFlowFromSettings(true);
            setPage("设置");
          }}
        />
      ) : (
        <section className="page">
          <div className="page-toolbar">
            <h2>{page}</h2>
          </div>
          <div className="empty-state">
            <p>{t("此功能正在建设中")}</p>
          </div>
        </section>
      )}
    </AppLayout>
  );
}
