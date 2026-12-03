// Jira 富文本渲染（UI 分册 §6 描述区）：工单描述常是 Jira 存下来的 HTML 片段。
// 安全约定：HTML 一律经 DOMPurify 白名单净化后才交给 dangerouslySetInnerHTML；
// 同时剥掉 Jira 带来的内联 style（写死白底黑字，会和应用主题打架）。
import DOMPurify from "dompurify";

/** 允许的标签：结构 + 基础排版 + 表格 + 图片链接，脚本/表单/iframe 一律不留。 */
const ALLOWED_TAGS = [
  "p",
  "br",
  "hr",
  "div",
  "span",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "s",
  "del",
  "ins",
  "sub",
  "sup",
  "code",
  "pre",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "colgroup",
  "col",
  "a",
  "img",
];

/** 图片加载占位图；真正的 Jira 图片由主进程鉴权后替换为 data URI。 */
const IMAGE_PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
const IMAGE_SOURCE_ATTR = "data-mx-image-url";

/** 允许的属性：不含 style（内联样式统一剥离）、不含 on* 事件。 */
// class 不放行：否则工单内容能套用应用自身的 CSS 类，伪装界面元素。
// target/rel 由 afterSanitizeAttributes 钩子在净化后统一设置，无需放行。
const ALLOWED_ATTR = [
  "href",
  "title",
  "src",
  "alt",
  "width",
  "height",
  "colspan",
  "rowspan",
  IMAGE_SOURCE_ATTR,
];

/** DOMPurify 解析片段时生成的包装容器，不计入"被过滤标签"提示。 */
const WRAPPER_TAGS = new Set(["html", "head", "body"]);

/** 判断一段文本是否是 HTML 片段（含成对标签或自闭合标签）。 */
export function looksLikeHtml(value: string): boolean {
  return (
    /<([a-z][a-z0-9]*)\b[^>]*>/i.test(value) && /<\/[a-z][a-z0-9]*>|<(br|img|hr)\b/i.test(value)
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function markdownInline(value: string): string {
  const code: string[] = [];
  // Keep inline code opaque to emphasis and link parsing, without colliding with source text.
  let html = escapeHtml(value).replace(/\uE000/g, "&#xE000;").replace(/`([^`\n]+)`/g, (_match, content: string) => {
    const token = `\uE000${code.length}\uE000`;
    code.push(`<code>${content}</code>`);
    return token;
  });
  html = html.replace(
    /\[([^\]]+)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g,
    (_match, label: string, href: string) => `<a href="${href}">${label}</a>`,
  );
  html = html
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/_([^_\n]+)_/g, "<em>$1</em>");
  return html.replace(/\uE000(\d+)\uE000/g, (_match, index: string) => code[Number(index)] ?? "");
}

/** 将常用 Markdown 块转换为 HTML；原文先转义，最终仍经过 DOMPurify 白名单净化。 */
export function renderMarkdown(input: string): string {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let codeBlock: string[] | null = null;

  const flushParagraph = (): void => {
    if (paragraph.length > 0) {
      blocks.push(`<p>${paragraph.map(markdownInline).join("<br>")}</p>`);
      paragraph = [];
    }
  };
  const flushList = (): void => {
    if (!list) return;
    const tag = list.ordered ? "ol" : "ul";
    blocks.push(`<${tag}>${list.items.map((item) => `<li>${markdownInline(item)}</li>`).join("")}</${tag}>`);
    list = null;
  };
  const flushCode = (): void => {
    if (codeBlock === null) return;
    blocks.push(`<pre><code>${escapeHtml(codeBlock.join("\n"))}</code></pre>`);
    codeBlock = null;
  };

  for (const line of lines) {
    if (codeBlock !== null) {
      if (/^```/.test(line.trim())) flushCode();
      else codeBlock.push(line);
      continue;
    }
    if (/^```/.test(line.trim())) {
      flushParagraph();
      flushList();
      codeBlock = [];
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      blocks.push(`<h${level}>${markdownInline(heading[2])}</h${level}>`);
      continue;
    }
    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      const orderedList = Boolean(ordered);
      if (!list || list.ordered !== orderedList) {
        flushList();
        list = { ordered: orderedList, items: [] };
      }
      list.items.push((ordered ?? unordered)![1]);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  flushCode();
  flushParagraph();
  flushList();
  return blocks.join("");
}

export interface SanitizedImage {
  url: string;
  alt: string;
}

export interface SanitizeJiraHtmlOptions {
  imageDataUris?: ReadonlyMap<string, string>;
  failedImageUrls?: ReadonlySet<string>;
}

function isSafeImageDataUri(value: string | undefined): value is string {
  return /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]+=*$/i.test(value ?? "");
}

export interface SanitizeResult {
  html: string;
  /** 净化过程中被丢弃的标签名（去重，供界面提示"部分内容已过滤"）。 */
  removed: string[];
  images: SanitizedImage[];
}

/**
 * 净化 Jira HTML 片段：白名单标签/属性，剥离内联 style，外链强制 target=_blank + noreferrer。
 * 相对协议以外的 href/src 只允许 http(s)/mailto/data:image。
 */
export function sanitizeJiraHtml(input: string, options: SanitizeJiraHtmlOptions = {}): SanitizeResult {
  const removed = new Set<string>();
  const images: SanitizedImage[] = [];
  const purify = DOMPurify as unknown as typeof DOMPurify & {
    addHook: (name: string, cb: (node: Element, data?: unknown) => void) => void;
    removeHook: (name: string) => void;
  };
  const onRemove = (data: unknown): void => {
    const node = (data as { tagName?: string; element?: { tagName?: string } } | undefined) ?? {};
    const tag = node.tagName ?? node.element?.tagName;
    if (typeof tag === "string" && tag.length > 0) removed.add(tag.toLowerCase());
  };
  purify.addHook("uponSanitizeElement", (_node, data) => {
    const d = data as { tagName?: string; allowedTags?: Record<string, boolean> } | undefined;
    const tag = d?.tagName;
    // #text/#comment 是节点名不是标签；html/head/body 是 DOMPurify 解析时的包装容器，
    // 两类都不算"被过滤的不安全标签"，否则每段描述都会误报。
    if (
      tag &&
      !tag.startsWith("#") &&
      !WRAPPER_TAGS.has(tag) &&
      d?.allowedTags &&
      d.allowedTags[tag] !== true
    ) {
      onRemove({ tagName: tag });
    }
  });
  purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "IMG") {
      const src = node.getAttribute("src") ?? "";
      if (src) {
        const alt = node.getAttribute("alt") ?? "";
        if (isSafeImageDataUri(src)) return;
        const dataUri = options.imageDataUris?.get(src);
        if (isSafeImageDataUri(dataUri)) {
          node.setAttribute("src", dataUri);
          node.removeAttribute(IMAGE_SOURCE_ATTR);
        } else if (options.failedImageUrls?.has(src)) {
          const doc = node.ownerDocument;
          if (doc && node.parentNode) {
            const link = doc.createElement("a");
            link.setAttribute("href", src);
            link.setAttribute("target", "_blank");
            link.setAttribute("rel", "noopener noreferrer");
            link.textContent = alt.trim() ? `🖼 ${alt}` : "🖼 在浏览器中打开图片";
            node.parentNode.replaceChild(link, node);
          }
        } else {
          node.setAttribute("src", `${IMAGE_PLACEHOLDER}#mx-${images.length}`);
          node.setAttribute(IMAGE_SOURCE_ATTR, src);
          images.push({ url: src, alt });
        }
      }
    }
    if (node.tagName === "A") {
      const href = node.getAttribute("href") ?? "";
      // 外链走系统浏览器（main 进程 setWindowOpenHandler 拦截后 openExternal）。
      if (href) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    }
  });
  const html = purify.sanitize(input, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|tel:|data:image\/(?:png|jpe?g|gif|webp);|#|\/|\.)/i,
    // 保留 body 内容，不生成完整文档。
    WHOLE_DOCUMENT: false,
    RETURN_DOM: false,
    RETURN_DOM_FRAGMENT: false,
  }) as unknown as string;
  purify.removeHook("uponSanitizeElement");
  purify.removeHook("afterSanitizeAttributes");
  return { html, removed: [...removed].sort(), images };
}
