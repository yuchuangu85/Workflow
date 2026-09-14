// 测试用 mock 服务器脚本（stdio 内联脚本，经 process.execPath -e 启动）。
export const STDIO_MOCK_SCRIPT = `
const fs = require("fs");
const rl = require("readline").createInterface({ input: process.stdin });
const countFile = process.env.MOCK_COUNT_FILE;
if (countFile) {
  const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
  fs.writeFileSync(countFile, String(n + 1));
}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } } }));
    return;
  }
  if (msg.method === "tools/list") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_issue", description: "mock 工具", inputSchema: { type: "object", properties: {}, additionalProperties: true } }] } }));
    return;
  }
  if (msg.method === "tools/call") {
    if (process.env.MOCK_TOOL_ERROR === "1") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "boom" }] } }));
      return;
    }
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "mcp-ok " + msg.params.name }] } }));
    return;
  }
  if (!("id" in msg)) return;
  console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
});
`;
