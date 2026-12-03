import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isLogIdentity, logFileIdentity, logIdentityFromStat } from "../src/log-file-identity";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
describe("exact log file identities", () => {
  it("keeps safe numbers and every bit of large NTFS IDs", () => {
    expect(logIdentityFromStat({ dev: 0n, ino: BigInt(Number.MAX_SAFE_INTEGER) }))
      .toEqual({ dev: 0, ino: Number.MAX_SAFE_INTEGER });
    expect(Number(1179661627394537866n)).toBe(Number(1179661627394537867n));
    expect(logIdentityFromStat({ dev: 1179661627394537866n, ino: 1179661627394537867n }))
      .toEqual({ dev: "1179661627394537866", ino: "1179661627394537867" });
  });
  it.each([0, 42, Number.MAX_SAFE_INTEGER, "0", "42", "1179661627394537866"])(
    "accepts exact JSON identity %s", (value) => expect(isLogIdentity(value)).toBe(true),
  );
  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, 1n, null, undefined,
    "", "00", "01", "-1", "+1", "1.0", "1e3", " 1", "1 ", "1\n", "1\r"])(
    "rejects noncanonical identity %s", (value) => expect(isLogIdentity(value)).toBe(false),
  );
  it("reads matching exact path/fd identities from the real filesystem", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "log-identity-"));
    roots.push(root);
    const file = path.join(root, "device.log");
    fs.writeFileSync(file, "FATAL exact identity");
    const fd = fs.openSync(file, "r");
    try {
      const raw = fs.fstatSync(fd, { bigint: true });
      const identity = logFileIdentity(fd);
      expect(logFileIdentity(file)).toEqual(identity);
      expect(BigInt(identity.dev)).toBe(raw.dev);
      expect(BigInt(identity.ino)).toBe(raw.ino);
      expect(JSON.parse(JSON.stringify(identity))).toEqual(identity);
    } finally { fs.closeSync(fd); }
  });
});
