import * as fs from "node:fs";

/** JSON-safe, exact filesystem ID; safe values retain the legacy numeric representation. */
export type LogIdentity = number | string;

export function isLogIdentity(value: unknown): value is LogIdentity {
  return typeof value === "number"
    ? Number.isSafeInteger(value) && value >= 0
    : typeof value === "string" && /^(0|[1-9][0-9]*)(?![\s\S])/.test(value);
}

/** Normalize only bigint stats: converting a rounded numeric stat cannot recover its identity. */
export function logIdentityFromStat(stat: Pick<fs.BigIntStats, "dev" | "ino">): {
  dev: LogIdentity;
  ino: LogIdentity;
} {
  const exact = (value: bigint): LogIdentity =>
    value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString(10);
  return { dev: exact(stat.dev), ino: exact(stat.ino) };
}

/** lstat never follows a final symlink; an fd is inspected directly rather than reopened. */
export function logFileIdentity(pathOrFd: fs.PathLike | number): {
  dev: LogIdentity;
  ino: LogIdentity;
} {
  return logIdentityFromStat(typeof pathOrFd === "number"
    ? fs.fstatSync(pathOrFd, { bigint: true })
    : fs.lstatSync(pathOrFd, { bigint: true }));
}
