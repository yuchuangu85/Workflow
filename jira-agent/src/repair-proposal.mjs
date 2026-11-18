import { requireValue as must } from "./evidence-io.mjs";
// Shared, non-executing input contract. A syntactically valid proposal is not authorization.
export function validateRepairProposal({rootCause, patch}) {
  // Standalone has always accepted unified-only diffs; Git (not a hosted-only
  // parser/size cap) decides their applicability there. The managed caller adds its own policy.
  must(typeof rootCause === "string" && typeof patch === "string" && !!patch.trim(), "修复需要补丁与原因字段");
}

export function generateRepairDiff(file, before, after) {
  const a = before.slice(0, -1).split("\n"),
    b = after.slice(0, -1).split("\n");
  let start = 0,
    end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const context = Math.max(0, start - 3),
    tail = Math.min(end, 3);
  const ac = a.length - end - context + tail,
    bc = b.length - end - context + tail;
  return (
    [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      `@@ -${context + 1},${ac} +${context + 1},${bc} @@`,
      ...a.slice(context, start).map((x) => " " + x),
      ...a.slice(start, a.length - end).map((x) => "-" + x),
      ...b.slice(start, b.length - end).map((x) => "+" + x),
      ...a.slice(a.length - end, a.length - end + tail).map((x) => " " + x),
    ].join("\n") + "\n"
  );
}
// Restricted text diff parser: verify hunk counts, old and new offsets and every old line
// against the approved base. Git itself applies the patch independently, then blobs are compared.
export async function inspectRepairDiff(patch, allow, blob) {
  must(
    Buffer.byteLength(patch) <= 256 * 1024 &&
      !patch.includes("\r") &&
      !patch.includes("\0") &&
      patch.endsWith("\n"),
    "Unsupported patch encoding",
  );
  const lines = patch.slice(0, -1).split("\n");
  let i = 0;
  const outputs = new Map();
  while (i < lines.length) {
    const hdr = /^diff --git a\/(\S+) b\/(\S+)$/.exec(lines[i++]);
    must(
      hdr && hdr[1] === hdr[2] && allow.has(hdr[1]) && !outputs.has(hdr[1]),
      "Patch path, mode or identity rejected",
    );
    const file = hdr[1];
    if (/^index [0-9a-f]{4,40}\.\.[0-9a-f]{4,40}(?: 100644)?$/.test(lines[i])) i++;
    must(
      lines[i++] === `--- a/${file}` && lines[i++] === `+++ b/${file}`,
      "Cannot create, delete, move or change mode",
    );
    const original = await blob(file),
      old = original.slice(0, -1).split("\n"),
      result = [];
    let pos = 0,
      changes = 0,
      hunks = 0;
    while (i < lines.length && !lines[i].startsWith("diff --git ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(lines[i++]);
      must(m, "Invalid patch hunk");
      hunks++;
      const n = Number(m[2] ?? 1),
        k = Number(m[4] ?? 1),
        from = Number(m[1]) - (n ? 1 : 0),
        to = Number(m[3]) - (k ? 1 : 0);
      must(
        from >= pos && from <= old.length && n <= old.length - from && k <= 262144,
        "Invalid hunk coordinates",
      );
      for (let j=pos; j<from; j++) result.push(old[j]);
      pos = from;
      must(result.length === to, "Inconsistent new hunk location");
      let read = 0,
        written = 0;
      while (read < n || written < k) {
        const line = lines[i++];
        must(typeof line === "string" && /^[ +-]/.test(line), "Incomplete patch hunk");
        const op = line[0],
          text = line.slice(1);
        if (op !== "+") {
          must(read < n && old[pos++] === text, "Patch does not match exact base");
          read++;
        }
        if (op !== "-") {
          must(written < k, "Invalid hunk lengths");
          result.push(text);
          written++;
        }
        if (op !== " ") changes++;
      }
    }
    const text = [...result, ...old.slice(pos)].join("\n") + "\n";
    must(
      changes && hunks && text !== original && Buffer.byteLength(text) <= 256 * 1024,
      "Empty or excessive change",
    );
    outputs.set(file, text);
  }
  must(outputs.size > 0 && outputs.size <= 32, "Invalid patch scope");
  return outputs;
}
