import { describe, expect, it } from "vitest";
import { adfToText, toAdf } from "../src/adf";
import type { AdfDocument } from "../src/adf";

describe("toAdf", () => {
  it("converts plain Unicode text into paragraphs and hard breaks", () => {
    expect(toAdf("第一行\nsecond 😀\n\n下一段")).toEqual({
      version: 1,
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "第一行" },
            { type: "hardBreak" },
            { type: "text", text: "second 😀" },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "下一段" }] },
      ],
    });
    expect(toAdf("")).toEqual({ version: 1, type: "doc", content: [] });
  });

  it("validates and deeply clones documents without mutating unknown nodes or marks", () => {
    const source: AdfDocument = {
      version: 1,
      type: "doc",
      content: [
        {
          type: "futurePanel",
          attrs: { mode: "future", nested: { enabled: true } },
          content: [
            {
              type: "text",
              text: "kept",
              marks: [{ type: "futureMark", attrs: { token: "x" } }],
            },
          ],
        },
      ],
    };

    const copied = toAdf(source);
    expect(copied).toEqual(source);
    expect(copied).not.toBe(source);
    expect(copied.content[0]).not.toBe(source.content[0]);
    expect(copied.content[0]?.marks).toBeUndefined();
    expect(copied.content[0]?.content?.[0]?.marks?.[0]).not.toBe(
      source.content[0]?.content?.[0]?.marks?.[0],
    );

    (copied.content[0]?.attrs?.nested as { enabled: boolean }).enabled = false;
    expect((source.content[0]?.attrs?.nested as { enabled: boolean }).enabled).toBe(true);
  });

  it("rejects malformed roots, malformed nodes, excessive depth, nodes, and bytes", () => {
    expect(() => toAdf({ type: "doc", version: 2, content: [] } as never)).toThrow(
      /Invalid ADF document/,
    );
    expect(() => toAdf({ type: "doc", version: 1, content: [{ content: [] }] } as never)).toThrow(
      /node must have a non-empty type/,
    );

    let deep: Record<string, unknown> = { type: "text", text: "bottom" };
    for (let index = 0; index < 70; index += 1) {
      deep = { type: "future", content: [deep] };
    }
    expect(() => toAdf({ type: "doc", version: 1, content: [deep] } as never)).toThrow(
      /maximum depth/,
    );

    expect(() =>
      toAdf({
        type: "doc",
        version: 1,
        content: Array.from({ length: 10_001 }, () => ({ type: "paragraph" })),
      } as never),
    ).toThrow(/maximum node count/);

    expect(() =>
      toAdf({
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(1_100_000) }] }],
      }),
    ).toThrow(/maximum byte size/);
  });
});

describe("adfToText", () => {
  it("renders standard ADF blocks as practical readable Markdown", () => {
    const document: AdfDocument = {
      version: 1,
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            {
              type: "text",
              text: "Jira",
              marks: [{ type: "link", attrs: { href: "https://jira.example" } }],
            },
            { type: "hardBreak" },
            { type: "mention", attrs: { text: "Ada" } },
          ],
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }],
            },
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [{ type: "text", text: "two" }] }],
            },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "ts" },
          content: [{ type: "text", text: "const ok = true;" }],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Key" }] }],
                },
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Value" }] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "A" }] }],
                },
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "B" }] }],
                },
              ],
            },
          ],
        },
      ],
    };

    const rendered = adfToText(document);
    expect(rendered).toContain("See [Jira](https://jira.example)\n@Ada");
    expect(rendered).toContain("- one\n- two");
    expect(rendered).toContain("```ts\nconst ok = true;\n```");
    expect(rendered).toContain("| Key | Value |\n| --- | --- |\n| A | B |");
    expect(rendered).not.toContain("[object Object]");
  });

  it("traverses unknown nodes and ignores unknown marks without losing their text", () => {
    expect(
      adfToText({
        version: 1,
        type: "doc",
        content: [
          {
            type: "futureContainer",
            content: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "still readable", marks: [{ type: "futureMark" }] },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe("still readable");
  });

  it("treats HTML and script-like values as inert text and never generates HTML wrappers", () => {
    const attack = '<img src=x onerror=alert(1)><script>alert("x")</script>';
    const rendered = adfToText(toAdf(attack));
    expect(rendered).toBe(attack);
    expect(rendered).not.toContain("<p>");
    expect(rendered).not.toContain("&lt;");

    expect(
      adfToText({
        version: 1,
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "do not link",
                marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }],
              },
            ],
          },
        ],
      }),
    ).toBe("do not link");
  });

  it("returns an empty string for malformed or unsupported input objects", () => {
    expect(adfToText(null)).toBe("");
    expect(adfToText({ type: "doc", version: 1, content: [{ type: 7 }] })).toBe("");
  });
});
