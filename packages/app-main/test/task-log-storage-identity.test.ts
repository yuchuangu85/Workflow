import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeLogArtifacts, logFileIdentity, verifyLogArtifacts } from "@jira/task-core";
import { savedTaskLogLocation, saveTaskLogFiles } from "../src/task-log-storage";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
describe("task log storage exact filesystem identities", () => {
  it("describes, saves, and verifies a JSON roundtrip on the system temp volume", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "task-log-identity-")));
    roots.push(root);
    if (process.platform === "win32") expect(path.parse(root).root.toLowerCase()).toBe("c:\\");
    const source = path.join(root, "source");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "device.log"), "FATAL exact NTFS identity");
    const artifact = describeLogArtifacts(source);
    const raw = fs.lstatSync(source, { bigint: true });
    expect(BigInt(artifact.ino)).toBe(raw.ino);
    if (raw.ino > BigInt(Number.MAX_SAFE_INTEGER)) expect(typeof artifact.ino).toBe("string");
    verifyLogArtifacts(JSON.parse(JSON.stringify(artifact)));
    const saved = await saveTaskLogFiles({ ticketKey: "MX-42",
      artifact: JSON.parse(JSON.stringify(artifact)), downloadRoot: path.join(root, "downloads") });
    const fileIno = fs.lstatSync(path.join(source, "device.log"), { bigint: true }).ino;
    if (fileIno > BigInt(Number.MAX_SAFE_INTEGER)) {
      const forgedFile = { ...artifact, files: [{ ...artifact.files[0], ino: (fileIno + 1n).toString() }] };
      expect(() => verifyLogArtifacts(forgedFile)).toThrow();
      await expect(saveTaskLogFiles({ ticketKey: "MX-42", artifact: forgedFile,
        downloadRoot: path.join(root, "downloads") })).rejects.toMatchObject({ code: "E_VALIDATION" });
    }
    const restored = JSON.parse(JSON.stringify(saved));
    verifyLogArtifacts(restored);
    expect(restored).toEqual(describeLogArtifacts(saved.directory));
    expect(savedTaskLogLocation(restored)).toEqual({ directory: saved.directory, temporary: false });
    expect(saved.files[0].sha256).toBe(artifact.files[0].sha256);
    expect(saved.files[0]).toMatchObject(logFileIdentity(path.join(saved.directory, "device.log")));
    if (raw.ino > BigInt(Number.MAX_SAFE_INTEGER)) {
      const forged = { ...artifact, ino: (raw.ino + 1n).toString() };
      await expect(saveTaskLogFiles({ ticketKey: "MX-42", artifact: forged,
        downloadRoot: path.join(root, "downloads") })).rejects.toMatchObject({ code: "E_VALIDATION" });
      expect(savedTaskLogLocation({ ...restored, ino: (BigInt(saved.ino) + 1n).toString() })).toBeNull();
      expect(() => verifyLogArtifacts({ ...artifact, ino: Number(raw.ino) })).toThrow();
    }
  });
});
