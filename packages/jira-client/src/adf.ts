export interface AdfMark extends Record<string, unknown> {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface AdfNode extends Record<string, unknown> {
  type: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  marks?: AdfMark[];
  text?: string;
}

export interface AdfDocument extends Record<string, unknown> {
  version: 1;
  type: "doc";
  content: AdfNode[];
}

export type JiraRichText = string | AdfDocument;

const MAX_ADF_DEPTH = 64;
const MAX_ADF_NODES = 10_000;
const MAX_ADF_BYTES = 1_048_576;

interface ValidationState {
  nodes: number;
  ancestors: Set<object>;
}

function invalidAdf(reason: string): TypeError {
  return new TypeError(`Invalid ADF document: ${reason}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson(value: unknown, depth: number, state: ValidationState): unknown {
  if (depth > MAX_ADF_DEPTH) throw invalidAdf("maximum depth exceeded");
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidAdf("non-finite number");
    return value;
  }
  if (typeof value !== "object") throw invalidAdf("contains a non-JSON value");
  if (state.ancestors.has(value)) throw invalidAdf("contains a cycle");

  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => cloneJson(entry, depth + 1, state));
    }

    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = cloneJson(entry, depth + 1, state);
    }
    return copy;
  } finally {
    state.ancestors.delete(value);
  }
}

function cloneMark(value: unknown, depth: number, state: ValidationState): AdfMark {
  if (!isRecord(value) || typeof value.type !== "string" || value.type.length === 0) {
    throw invalidAdf("mark must have a non-empty type");
  }
  if (value.attrs !== undefined && !isRecord(value.attrs)) {
    throw invalidAdf("mark attrs must be an object");
  }
  return cloneJson(value, depth, state) as AdfMark;
}

function cloneNode(value: unknown, depth: number, state: ValidationState): AdfNode {
  if (depth > MAX_ADF_DEPTH) throw invalidAdf("maximum depth exceeded");
  if (!isRecord(value) || typeof value.type !== "string" || value.type.length === 0) {
    throw invalidAdf("node must have a non-empty type");
  }
  state.nodes += 1;
  if (state.nodes > MAX_ADF_NODES) throw invalidAdf("maximum node count exceeded");
  if (value.attrs !== undefined && !isRecord(value.attrs)) {
    throw invalidAdf("node attrs must be an object");
  }
  if (value.text !== undefined && typeof value.text !== "string") {
    throw invalidAdf("node text must be a string");
  }
  if (value.content !== undefined && !Array.isArray(value.content)) {
    throw invalidAdf("node content must be an array");
  }
  if (value.marks !== undefined && !Array.isArray(value.marks)) {
    throw invalidAdf("node marks must be an array");
  }
  if (state.ancestors.has(value)) throw invalidAdf("contains a cycle");

  state.ancestors.add(value);
  try {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "content") {
        copy.content = (entry as unknown[]).map((child) => cloneNode(child, depth + 1, state));
      } else if (key === "marks") {
        copy.marks = (entry as unknown[]).map((mark) => cloneMark(mark, depth + 1, state));
      } else {
        copy[key] = cloneJson(entry, depth + 1, state);
      }
    }
    return copy as AdfNode;
  } finally {
    state.ancestors.delete(value);
  }
}

function cloneDocument(value: unknown): AdfDocument {
  if (!isRecord(value)) throw invalidAdf("root must be an object");
  if (value.type !== "doc" || value.version !== 1 || !Array.isArray(value.content)) {
    throw invalidAdf('root must be { type: "doc", version: 1, content: [] }');
  }
  if (value.text !== undefined || value.marks !== undefined) {
    throw invalidAdf("root cannot contain text or marks");
  }

  const state: ValidationState = { nodes: 1, ancestors: new Set([value]) };
  try {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] =
        key === "content"
          ? (entry as unknown[]).map((child) => cloneNode(child, 1, state))
          : cloneJson(entry, 1, state);
    }
    const document = copy as AdfDocument;
    if (Buffer.byteLength(JSON.stringify(document), "utf8") > MAX_ADF_BYTES) {
      throw invalidAdf("maximum byte size exceeded");
    }
    return document;
  } finally {
    state.ancestors.delete(value);
  }
}

function textToAdf(value: string): AdfDocument {
  if (value.length === 0) return { version: 1, type: "doc", content: [] };

  const normalized = value.replace(/\r\n?/g, "\n");
  const paragraphs: AdfNode[] = [];
  let lines: string[] = [];

  const flush = (): void => {
    if (lines.length === 0) return;
    const content: AdfNode[] = [];
    lines.forEach((line, index) => {
      if (index > 0) content.push({ type: "hardBreak" });
      if (line.length > 0) content.push({ type: "text", text: line });
    });
    paragraphs.push({ type: "paragraph", content });
    lines = [];
  };

  for (const line of normalized.split("\n")) {
    if (line.length === 0) {
      flush();
      if (paragraphs.length === 0 || paragraphs.at(-1)?.content?.length === 0) {
        paragraphs.push({ type: "paragraph", content: [] });
      }
    } else {
      lines.push(line);
    }
  }
  flush();

  return cloneDocument({ version: 1, type: "doc", content: paragraphs });
}

export function toAdf(value: JiraRichText): AdfDocument {
  return typeof value === "string" ? textToAdf(value) : cloneDocument(value);
}

function attrsOf(node: AdfNode | AdfMark): Record<string, unknown> {
  return isRecord(node.attrs) ? node.attrs : {};
}

function stringAttr(node: AdfNode | AdfMark, ...names: string[]): string | undefined {
  const attrs = attrsOf(node);
  for (const name of names) {
    if (typeof attrs[name] === "string") return attrs[name];
  }
  return undefined;
}

function isSafeLinkTarget(value: string): boolean {
  return /^(?:https?:|mailto:)/i.test(value) || value.startsWith("/") || value.startsWith("#");
}

function applyMarks(text: string, marks: AdfMark[] | undefined): string {
  if (!marks || text.length === 0) return text;
  return marks.reduce((rendered, mark) => {
    if (mark.type === "link") {
      const href = stringAttr(mark, "href");
      return href && isSafeLinkTarget(href) ? `[${rendered}](${href})` : rendered;
    }
    if (mark.type === "code") return `\`${rendered}\``;
    if (mark.type === "strong") return `**${rendered}**`;
    if (mark.type === "em") return `_${rendered}_`;
    if (mark.type === "strike") return `~~${rendered}~~`;
    return rendered;
  }, text);
}

function inlineText(node: AdfNode): string {
  if (node.type === "text") return applyMarks(node.text ?? "", node.marks);
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") {
    const label = stringAttr(node, "text", "displayName", "id") ?? "mention";
    return label.startsWith("@") ? label : `@${label}`;
  }
  if (node.type === "emoji") return stringAttr(node, "text", "shortName", "id") ?? "";
  if (node.type === "inlineCard") return stringAttr(node, "url") ?? "";
  if (node.type === "date") return stringAttr(node, "timestamp") ?? "";
  if (node.content) return node.content.map(inlineText).join("");
  return node.text ?? "";
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line, index) =>
      index === 0 ? `${prefix}${line}` : `${" ".repeat(prefix.length)}${line}`,
    )
    .join("\n");
}

function renderList(node: AdfNode, ordered: boolean): string {
  const startValue = attrsOf(node).order;
  const start = typeof startValue === "number" && Number.isInteger(startValue) ? startValue : 1;
  return (node.content ?? [])
    .map((item, index) => {
      const body = renderChildren(item.content ?? []).trim();
      return indent(body, ordered ? `${start + index}. ` : "- ");
    })
    .join("\n");
}

function tableCell(node: AdfNode): string {
  return renderChildren(node.content ?? [])
    .replace(/\|/g, "\\|")
    .replace(/\n+/g, " / ")
    .trim();
}

function renderTable(node: AdfNode): string {
  const rows = (node.content ?? []).map((row) => (row.content ?? []).map(tableCell));
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const normalized = rows.map((row) => [...row, ...Array<string>(width - row.length).fill("")]);
  const line = (cells: string[]): string => `| ${cells.join(" | ")} |`;
  return [
    line(normalized[0] ?? []),
    line(Array<string>(width).fill("---")),
    ...normalized.slice(1).map(line),
  ].join("\n");
}

function renderNode(node: AdfNode): string {
  switch (node.type) {
    case "paragraph":
      return (node.content ?? []).map(inlineText).join("");
    case "heading": {
      const levelValue = attrsOf(node).level;
      const level = typeof levelValue === "number" ? Math.min(6, Math.max(1, levelValue)) : 1;
      return `${"#".repeat(level)} ${(node.content ?? []).map(inlineText).join("")}`;
    }
    case "bulletList":
      return renderList(node, false);
    case "orderedList":
      return renderList(node, true);
    case "listItem":
      return renderChildren(node.content ?? []);
    case "blockquote":
      return renderChildren(node.content ?? [])
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    case "codeBlock": {
      const language = stringAttr(node, "language") ?? "";
      const code = (node.content ?? []).map(inlineText).join("");
      return `\`\`\`${language}\n${code}\n\`\`\``;
    }
    case "rule":
      return "---";
    case "table":
      return renderTable(node);
    case "tableRow":
    case "tableHeader":
    case "tableCell":
      return renderChildren(node.content ?? []);
    case "mediaSingle":
    case "mediaGroup":
      return renderChildren(node.content ?? []);
    case "media":
      return stringAttr(node, "alt", "filename", "id") ?? "";
    default:
      return node.content ? renderChildren(node.content) : inlineText(node);
  }
}

function renderChildren(content: AdfNode[]): string {
  return content
    .map(renderNode)
    .filter((part) => part.length > 0)
    .join("\n\n");
}

export function adfToText(value: unknown): string {
  if (typeof value === "string") return value;
  let document: AdfDocument;
  try {
    document = cloneDocument(value);
  } catch {
    return "";
  }
  return renderChildren(document.content);
}
