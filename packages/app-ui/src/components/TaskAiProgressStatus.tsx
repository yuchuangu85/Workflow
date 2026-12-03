import type { TaskAiProgress } from "@jira/shared-ipc";
import { useTranslation } from "react-i18next";

export function TaskAiProgressStatus({ progress }: { progress: TaskAiProgress }): JSX.Element {
  const { t } = useTranslation();
  const label = (stage: string): string => t(`flow.activity.step.${stage}`, { defaultValue: t("flow.activity.unknown") });
  return (
    <div className="task-ai-progress" role="status" aria-atomic="true">
      <span>{t("flow.analysis.stage")}：<strong>{label(progress.stage)}</strong></span>
      {progress.previousStage && <span className="muted">{t("flow.activity.previous")}：{label(progress.previousStage)}</span>}
    </div>
  );
}
