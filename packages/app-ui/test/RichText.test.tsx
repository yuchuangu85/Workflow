import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { RichText } from "../src/components/RichText";
import type { IpcBridge } from "../src/bridge";

describe("RichText 图片预览", () => {
  it("通过主进程 IPC 将 Jira 图片替换为 data URI", async () => {
    const bridge: IpcBridge = {
      invoke: async (channel, payload) => {
        expect(channel).toBe("ticket.image.fetch");
        expect(payload).toEqual({ url: "https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1" });
        return { ok: true, data: { mimeType: "image/png", dataUri: "data:image/png;base64,iVBORw0KGgo=" } };
      },
      on: () => () => undefined,
    };
    render(
      <RichText
        bridge={bridge}
        value={'<p><img src="https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1" alt="截图"></p>'}
        emptyText="—"
        aria-label="测试富文本"
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "截图" }).getAttribute("src")).toBe(
        "data:image/png;base64,iVBORw0KGgo=",
      ),
    );
  });
});
