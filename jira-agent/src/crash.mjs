import fs from "node:fs";
import readline from "node:readline";

/** Locate fatal-event windows without interpreting incidental errors as root causes. */
export async function crashContext(artifacts, { radius = 30, maxEvents = 100 } = {}) {
  const events = [];
  const markers = /FATAL EXCEPTION|Fatal signal\s+\d+|Abort message:|>>> .* <<<|\*\*\* \*\*\* \*\*\*|java\.lang\.OutOfMemoryError/;
  for (const artifact of artifacts.filter(item => item.kind === "log")) {
    const input = fs.createReadStream(artifact.path);
    const closed = new Promise(resolve => input.once("close", resolve));
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    const before = [];
    let current;
    let number = 0;
    try {
      for await (const line of lines) {
        number++;
        if (Buffer.byteLength(line) > 64 * 1024) throw new Error("Crash 日志单行超出上下文预算");
        if (markers.test(line)) {
          if (events.length >= maxEvents) return { events: events.map(({ lines, ...event }) => ({ ...event, quote: lines.join("\n") })), truncated: true, note: "事件达到上限，其余日志未扫描；候选事件不等于根因" };
          current = { path: artifact.path, markerLine: number, startLine: before[0]?.number ?? number, endLine: number, lines: [...before.map(item => item.line), line] };
          events.push(current);
        } else if (current && number <= current.markerLine + radius) {
          current.endLine = number;
          current.lines.push(line);
        }
        before.push({ number, line });
        if (before.length > radius) before.shift();
      }
    } finally { lines.close(); input.destroy(); await closed; }
  }
  return { events: events.map(({ lines, ...event }) => ({ ...event, quote: lines.join("\n") })), truncated: false, note: "仅定位 fatal 候选；应由 jira-crash 核对进程、时间、完整异常链与实际退出事件" };
}
