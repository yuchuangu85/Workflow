import { describe, expect, it, vi } from "vitest";
import { JiraRestClient } from "../src/client";

describe("JiraRestClient 图片读取", () => {
  it("仅使用同源 Jira 图片端点，并验证图片响应", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
        headers: { "content-type": "image/png" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new JiraRestClient({ baseUrl: "https://jira.example.invalid", tokenProvider: async () => "pat-secret" });
    await expect(
      client.fetchImage("https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1"),
    ).resolves.toEqual(expect.objectContaining({ mimeType: "image/png" }));
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer pat-secret" }) }),
    );
    await expect(client.fetchImage("https://example.invalid/image.png")).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(client.fetchImage("https://jira.example.invalid/rest/api/3/issue/MX-1")).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(
      client.fetchImage("https://jira.example.invalid/plugins/servlet/jeditor_file_provider_evil/image.png"),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    vi.unstubAllGlobals();
  });

  it("跟随受控同源重定向并识别通用二进制 MIME", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "/secure/attachment/1/image.png" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
          headers: { "content-type": "application/octet-stream" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new JiraRestClient({ baseUrl: "https://jira.example.invalid/jira", tokenProvider: async () => "pat-secret" });
    await expect(client.fetchImage("/plugins/servlet/jeditor_file_provider?imgId=1")).resolves.toMatchObject({
      mimeType: "image/png",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("拒绝跨域图片重定向", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://evil.invalid/image.png" } })),
    );
    const client = new JiraRestClient({ baseUrl: "https://jira.example.invalid", tokenProvider: async () => "pat-secret" });
    await expect(
      client.fetchImage("https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1"),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    vi.unstubAllGlobals();
  });

  it("拒绝非图片 MIME", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>no</html>", { headers: { "content-type": "text/html" } })),
    );
    const client = new JiraRestClient({ baseUrl: "https://jira.example.invalid", tokenProvider: async () => "pat-secret" });
    await expect(
      client.fetchImage("https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1"),
    ).rejects.toMatchObject({ code: "E_SERVER" });
    vi.unstubAllGlobals();
  });
});
