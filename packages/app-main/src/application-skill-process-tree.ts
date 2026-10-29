import { spawnSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import type {
  ApplicationSkillProcessTreeTerminator,
  ApplicationSkillToolProcess,
} from "./application-skill-tool-runner";

/** Best-effort owned-process termination, not an OS containment boundary.
 * POSIX ancestry polling cannot see a rapid double-fork escape. Darwin's ps
 * birth timestamp is second-resolution and check/signal are not atomic: this
 * must not be used as a security boundary for untrusted local Skills.
 */
export function applicationSkillProcessTree(
  platform: NodeJS.Platform,
  ownedProcessGroup: boolean,
  taskkill: (pid: number) => boolean = (pid) => {
    const command = path.win32.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    const result = spawnSync(command, ["/PID", String(pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      timeout: 2_000,
      stdio: "ignore",
    });
    return !result.error && result.status === 0;
  },
): ApplicationSkillProcessTreeTerminator {
  // A caller-injected spawn is not proof that a PID belongs to this host.
  if (!ownedProcessGroup)
    return {
      terminate: (child) => {
        child.kill("SIGTERM");
      },
      force: (child) => {
        child.kill("SIGKILL");
      },
    };
  if (platform === "win32") {
    const confirmed = new WeakSet<ApplicationSkillToolProcess>();
    return {
      // Windows has no equivalent of POSIX TERM. /T /F terminates the complete tree
      // while the root is still live, rather than losing ownership by killing it first.
      terminate: (child) => {
        if (child.pid && taskkill(child.pid)) confirmed.add(child);
      },
      force: () => {
        /* Never retry a PID after the root may have exited/reused it. */
      },
      settled: (child) => confirmed.has(child),
    };
  }
  interface Identity {
    pid: number;
    parent: number;
    group: number;
    start: string;
  }
  interface Tracking {
    root: number;
    identities: Map<number, Identity>;
    escaped: boolean;
    uncertain: boolean;
    timer?: ReturnType<typeof setInterval>;
  }
  const tracked = new WeakMap<ApplicationSkillToolProcess, Tracking>();
  const snapshot = (): Map<number, Identity> => {
    const result = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,lstart="], {
      encoding: "utf8",
      shell: false,
      timeout: 200,
      maxBuffer: 4 * 1024 * 1024,
      env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
    });
    if (result.error || result.status !== 0)
      throw new Error("Process identity snapshot unavailable");
    const values = new Map<number, Identity>();
    for (const line of result.stdout.split("\n")) {
      const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!found) continue;
      const pid = Number(found[1]);
      let start = found[4]!;
      let parent = Number(found[2]);
      let group = Number(found[3]);
      // Linux exposes a monotonic, tick-resolution birth identity; do not rely
      // on ps's second-resolution timestamp when /proc is available.
      if (platform === "linux") {
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
          start = fields[19]!;
          parent = Number(fields[1]);
          group = Number(fields[2]);
          if (!/^\d+$/.test(start) || !Number.isSafeInteger(parent) || !Number.isSafeInteger(group))
            throw new Error("Process identity malformed");
        } catch (error) {
          if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
          throw error;
        }
      }
      values.set(pid, { pid, parent, group, start });
    }
    if (!values.has(process.pid)) throw new Error("Process identity snapshot incomplete");
    return values;
  };
  const capture = (
    child: ApplicationSkillToolProcess,
    initial = false,
  ): Map<number, Identity> | undefined => {
    const state = tracked.get(child);
    if (!state) return undefined;
    let current: Map<number, Identity>;
    try {
      current = snapshot();
    } catch {
      state.uncertain = true;
      return undefined;
    }
    const root = current.get(state.root);
    const knownRoot = state.identities.get(state.root);
    // Admit the root only at spawn time. If that observation failed, a later
    // occurrence of the same PID is not proof that we still own that process.
    if (initial && root?.parent === process.pid && root.group === state.root)
      state.identities.set(root.pid, root);
    else if (initial) state.uncertain = true;
    // A reused root PID is never adopted, signalled or used as an ancestry anchor.
    if (knownRoot && root && knownRoot.start !== root.start) state.uncertain = true;
    const groupAnchored = [...state.identities.values()].some((known) => {
      const live = current.get(known.pid);
      return live?.start === known.start && live.group === state.root;
    });
    let added = true;
    while (added) {
      added = false;
      for (const identity of current.values()) {
        if (state.identities.has(identity.pid)) continue;
        const parent = state.identities.get(identity.parent);
        const liveParent = current.get(identity.parent);
        if (
          (parent && liveParent?.start === parent.start) ||
          (groupAnchored && identity.group === state.root)
        ) {
          state.identities.set(identity.pid, identity);
          added = true;
          if (identity.group !== state.root) state.escaped = true;
        }
      }
    }
    // An unanchored group may contain an unobserved child or be a reused group.
    // Do not signal it or claim that its workload has been settled.
    if (!groupAnchored && [...current.values()].some((value) => value.group === state.root))
      state.uncertain = true;
    for (const known of state.identities.values()) {
      const now = current.get(known.pid);
      if (now && now.start !== known.start) state.uncertain = true;
      if (now?.start === known.start && now.group !== state.root) state.escaped = true;
    }
    return current;
  };
  const track = (child: ApplicationSkillToolProcess): void => {
    if (!child.pid || tracked.has(child)) return;
    const state: Tracking = {
      root: child.pid,
      identities: new Map(),
      escaped: false,
      uncertain: false,
    };
    tracked.set(child, state);
    capture(child, true);
    state.timer = setInterval(() => {
      capture(child);
    }, 30);
    state.timer.unref();
  };
  const signal = (child: ApplicationSkillToolProcess, value: NodeJS.Signals): void => {
    track(child);
    const state = tracked.get(child);
    if (!state) {
      try {
        child.kill(value);
      } catch {
        /* No adopted PID. */
      }
      return;
    }
    if (!capture(child)) return;
    // Stop descendants before their root; preserve their observed birth identity
    // even if the root exits and the OS reparents them. Never SIGSTOP a process:
    // a failed subsequent observation/permission check must not leave it frozen.
    // Bound synchronous inspection work so large trees cannot defeat watchdogs.
    const deadline = performance.now() + 200;
    const targets = [...state.identities.values()].sort(
      (left, right) => Number(left.pid === state.root) - Number(right.pid === state.root),
    );
    for (const identity of targets) {
      if (performance.now() >= deadline) {
        state.uncertain = true;
        break;
      }
      let live: Identity | undefined;
      try {
        live = snapshot().get(identity.pid);
      } catch {
        state.uncertain = true;
        continue;
      }
      if (!live) continue;
      if (live.start !== identity.start) {
        state.uncertain = true;
        continue;
      }
      try {
        process.kill(identity.pid, value);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") state.uncertain = true;
      }
    }
  };
  return {
    track,
    capture: (child) => {
      capture(child);
    },
    release: (child) => {
      const state = tracked.get(child);
      if (state) clearInterval(state.timer);
      tracked.delete(child);
    },
    terminate: (child) => signal(child, "SIGTERM"),
    force: (child) => signal(child, "SIGKILL"),
    settled: (child) => {
      const state = tracked.get(child);
      if (!state) return !child.pid;
      const current = capture(child);
      if (!current || state.uncertain || state.escaped) return false;
      return [...state.identities.values()].every(
        (identity) => current.get(identity.pid)?.start !== identity.start,
      );
    },
  };
}
