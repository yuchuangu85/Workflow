// 富文本描述渲染（UI 分册 §6）：Jira 描述是 HTML 时按净化后的 HTML 渲染，否则按纯文本。
// 安全约定：只渲染 sanitizeJiraHtml 的结果，绝不直接把原始串塞进 dangerouslySetInnerHTML。
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { looksLikeHtml, renderMarkdown, sanitizeJiraHtml } from "../rich-text";

interface Props {
  value: string;
  /** 空值时展示的占位文案。 */
  emptyText: string;
  "aria-label"?: string;
  /** 将内容按 Markdown 渲染；若内容本身是 HTML，仍按安全 HTML 片段渲染。 */
  format?: "auto" | "markdown";
}

export function RichText({ value, emptyText, "aria-label": ariaLabel, format = "auto" }: Props): JSX.Element {
  const { t } = useTranslation();
  const [showSource, setShowSource] = useState(false);
  const isHtml = useMemo(() => looksLikeHtml(value), [value]);
  const sanitized = useMemo(() => {
    if (isHtml) return sanitizeJiraHtml(value);
    if (format === "markdown") return sanitizeJiraHtml(renderMarkdown(value));
    return { html: "", removed: [] };
  }, [format, isHtml, value]);
  const isRenderedMarkdown = format === "markdown" && !isHtml;

  if (!value.trim()) return <p className="muted">{emptyText}</p>;

  if (!isHtml && !isRenderedMarkdown) {
    return (
      <p style={{ whiteSpace: "pre-wrap" }} aria-label={ariaLabel}>
        {value}
      </p>
    );
  }

  if (isRenderedMarkdown) {
    return <div className="rich-text" aria-label={ariaLabel} dangerouslySetInnerHTML={{ __html: sanitized.html }} />;
  }

  return (
    <div className="rich-text-block">
      <div className="rich-text-toolbar">
        <button
          type="button"
          className="link-button"
          aria-label={t("切换描述原文")}
          onClick={() => setShowSource((prev) => !prev)}
        >
          {showSource ? t("显示渲染结果") : t("查看 HTML 原文")}
        </button>
        {sanitized.removed.length > 0 && (
          <span className="caption" role="note">
            {t("已过滤不安全标签：{{tags}}", { tags: sanitized.removed.join("、") })}
          </span>
        )}
      </div>
      {showSource ? (
        <pre className="rich-text-source">{value}</pre>
      ) : (
        <div
          className="rich-text"
          aria-label={ariaLabel}
          // 内容已经过 DOMPurify 白名单净化（剥 style/on*/script），此处渲染是安全的。
          dangerouslySetInnerHTML={{ __html: sanitized.html }}
        />
      )}
    </div>
  );
}
