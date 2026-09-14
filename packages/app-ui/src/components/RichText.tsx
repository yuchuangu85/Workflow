// 富文本描述渲染（UI 分册 §6）：Jira 描述是 HTML 时按净化后的 HTML 渲染，否则按纯文本。
// 安全约定：只渲染 sanitizeJiraHtml 的结果，绝不直接把原始串塞进 dangerouslySetInnerHTML。
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { IpcBridge } from "../bridge";
import { looksLikeHtml, renderMarkdown, sanitizeJiraHtml } from "../rich-text";

function isSafeImageDataUri(value: unknown): value is { dataUri: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { dataUri?: unknown }).dataUri === "string" &&
    /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]+=*$/i.test(
      (value as { dataUri: string }).dataUri,
    )
  );
}

interface Props {
  value: string;
  emptyText: string;
  "aria-label"?: string;
  format?: "auto" | "markdown";
  bridge?: IpcBridge;
}

export function RichText({ value, emptyText, "aria-label": ariaLabel, format = "auto", bridge }: Props): JSX.Element {
  const { t } = useTranslation();
  const [showSource, setShowSource] = useState(false);
  const [imageDataUris, setImageDataUris] = useState<ReadonlyMap<string, string>>(new Map());
  const [failedImageUrls, setFailedImageUrls] = useState<ReadonlySet<string>>(new Set());
  const isHtml = useMemo(() => looksLikeHtml(value), [value]);
  const sourceHtml = useMemo(() => {
    if (isHtml) return value;
    if (format === "markdown") return renderMarkdown(value);
    return "";
  }, [format, isHtml, value]);
  const sourceSanitized = useMemo(() => sanitizeJiraHtml(sourceHtml), [sourceHtml]);
  const sourceImages = sourceSanitized.images;
  const sanitized = useMemo(
    () => sanitizeJiraHtml(sourceHtml, { imageDataUris, failedImageUrls }),
    [failedImageUrls, imageDataUris, sourceHtml],
  );
  const isRenderedMarkdown = format === "markdown" && !isHtml;

  useEffect(() => {
    setImageDataUris(new Map());
    setFailedImageUrls(new Set());
  }, [sourceHtml]);

  useEffect(() => {
    if (sourceImages.length === 0) return;
    if (!bridge) {
      setFailedImageUrls(new Set(sourceImages.map((image) => image.url)));
      return;
    }
    let active = true;
    const imagesByUrl = new Map(sourceImages.map((image) => [image.url, image]));
    void Promise.all(
      [...imagesByUrl.values()].map(async (image) => {
        try {
          const result = await bridge.invoke("ticket.image.fetch", { url: image.url });
          if (!active) return;
          const imageResult = result.data;
          if (result.ok && isSafeImageDataUri(imageResult)) {
            setImageDataUris((previous) => new Map(previous).set(image.url, imageResult.dataUri));
          } else {
            setFailedImageUrls((previous) => new Set(previous).add(image.url));
          }
        } catch {
          if (active) setFailedImageUrls((previous) => new Set(previous).add(image.url));
        }
      }),
    );
    return () => {
      active = false;
    };
  }, [bridge, sourceHtml]);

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
          dangerouslySetInnerHTML={{ __html: sanitized.html }}
        />
      )}
    </div>
  );
}
