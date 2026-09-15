import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { openDatabase, TicketDao } from "@jira/core-storage";
import type { TypedError } from "@jira/shared-ipc";
import { createTicketHandlers } from "../src/handlers";

describe("Jira 内嵌图片 IPC", () => {
  it("仅返回 data URI，不返回 Jira 请求地址或凭证", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-image-"));
    const handlers = createTicketHandlers({
      tickets: new TicketDao(openDatabase(path.join(dir, "storage.db"))),
      imageFetch: async (url) => {
        expect(url).toBe("https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1");
        return { mimeType: "image/png", bytes: Buffer.from([137, 80, 78, 71]) };
      },
    });
    await expect(
      handlers.imageFetch({ url: "https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1" }),
    ).resolves.toEqual({ mimeType: "image/png", dataUri: "data:image/png;base64,iVBORw==" });
  });

  it("拒绝缺少图片地址和未配置 Jira 访问", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-image-"));
    const handlers = createTicketHandlers({
      tickets: new TicketDao(openDatabase(path.join(dir, "storage.db"))),
    });
    await expect(handlers.imageFetch({})).rejects.toMatchObject({ code: "E_VALIDATION" } satisfies Partial<TypedError>);
    await expect(handlers.imageFetch({ url: "https://jira.example.invalid/image.png" })).rejects.toMatchObject({
      code: "E_AUTH",
    } satisfies Partial<TypedError>);
  });
});
