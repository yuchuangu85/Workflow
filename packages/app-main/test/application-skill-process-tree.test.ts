import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationSkillProcessTree } from "../src/application-skill-process-tree";
import type { ApplicationSkillToolProcess } from "../src/application-skill-tool-runner";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

const owned = 7001;
const child = { pid: owned, kill: vi.fn() } as ApplicationSkillToolProcess;
const birth = "Fri Oct 30 01:00:00 2026";
const replacement = "Fri Oct 30 01:00:01 2026";
function row(pid: number, parent: number, group: number, start = birth): string {
  return `${pid} ${parent} ${group} ${start}`;
}
function observations(rows: string[]): void {
  vi.mocked(spawnSync).mockReturnValue({
    pid: 0,
    output: [],
    stdout: [row(process.pid, 1, process.pid), ...rows].join("\n"),
    stderr: "",
    status: 0,
    signal: null,
  });
}
function trackedTree(rows = [row(owned, process.pid, owned)]) {
  observations(rows);
  const tree = applicationSkillProcessTree("darwin", true);
  tree.track?.(child);
  return tree;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("POSIX owned process identity proof", () => {
  it("releases its polling timer and cannot recapture state after release", () => {
    vi.useFakeTimers();
    const tree = trackedTree();
    expect(vi.getTimerCount()).toBe(1);
    tree.release?.(child);
    expect(vi.getTimerCount()).toBe(0);
    const calls = vi.mocked(spawnSync).mock.calls.length;
    tree.capture?.(child);
    vi.advanceTimersByTime(100);
    expect(vi.mocked(spawnSync).mock.calls).toHaveLength(calls);
  });

  it("bounds each signal phase and reports unknown when its inspection budget is exhausted", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const tree = trackedTree();
    try {
      vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(201);
      tree.terminate(child);
      expect(kill).not.toHaveBeenCalled();
      observations([]);
      expect(tree.settled?.(child)).toBe(false);
    } finally {
      tree.release?.(child);
    }
  });

  it("never adopts a root whose initial identity was unavailable, even when that PID later reappears", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const tree = trackedTree([]);
    try {
      observations([row(owned, process.pid, owned)]);
      tree.terminate(child);
      tree.force?.(child);
      expect(kill).not.toHaveBeenCalled();
      expect(tree.settled?.(child)).toBe(false);
    } finally {
      tree.release?.(child);
    }
  });

  it("does not signal a reused root PID or inherit its new descendants", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const tree = trackedTree();
    try {
      observations([row(owned, process.pid, owned, replacement), row(7002, owned, owned)]);
      tree.terminate(child);
      tree.force?.(child);
      expect(kill).not.toHaveBeenCalled();
      expect(tree.settled?.(child)).toBe(false);
    } finally {
      tree.release?.(child);
    }
  });

  it("skips a reused descendant and never signals an unrelated process or a whole group", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const tree = trackedTree([row(owned, process.pid, owned), row(7002, owned, owned)]);
    try {
      observations([
        row(owned, process.pid, owned),
        row(7002, 1, 7002, replacement),
        row(9999, 1, 9999),
      ]);
      tree.terminate(child);
      expect(kill.mock.calls).toEqual([[owned, "SIGTERM"]]);
      expect(tree.settled?.(child)).toBe(false);
    } finally {
      tree.release?.(child);
    }
  });

  it("treats permission failures as unknown and never leaves a process SIGSTOPped", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    const tree = trackedTree();
    try {
      tree.terminate(child);
      tree.force?.(child);
      observations([]);
      expect(tree.settled?.(child)).toBe(false);
      expect(kill.mock.calls).toEqual([
        [owned, "SIGTERM"],
        [owned, "SIGKILL"],
      ]);
    } finally {
      tree.release?.(child);
    }
  });

  it("cannot claim settlement from a failed or truncated process observation", () => {
    const tree = trackedTree();
    try {
      vi.mocked(spawnSync).mockReturnValue({
        pid: 0,
        output: [],
        stdout: "",
        stderr: "",
        status: 0,
        signal: null,
      });
      expect(tree.settled?.(child)).toBe(false);
    } finally {
      tree.release?.(child);
    }
  });

  it("retains and kills an observed orphan after the root exits, but refuses an unanchored group", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const tree = trackedTree([row(owned, process.pid, owned), row(7002, owned, owned)]);
    try {
      observations([row(7002, 1, owned)]);
      tree.terminate(child);
      expect(kill.mock.calls).toEqual([[7002, "SIGTERM"]]);
      observations([]);
      expect(tree.settled?.(child)).toBe(true);
    } finally {
      tree.release?.(child);
    }
    const uncertain = trackedTree();
    try {
      observations([row(7003, 1, owned)]);
      uncertain.terminate(child);
      expect(kill.mock.calls).toEqual([[7002, "SIGTERM"]]);
      expect(uncertain.settled?.(child)).toBe(false);
    } finally {
      uncertain.release?.(child);
    }
  });

  it("does not adopt a child of the current app as a Skill root unless it owns the promised group", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const tree = trackedTree([row(owned, process.pid, 9999)]);
    try {
      tree.terminate(child);
      expect(kill).not.toHaveBeenCalled();
      expect(tree.settled?.(child)).toBe(false);
    } finally {
      tree.release?.(child);
    }
  });
});
