import { afterEach, describe, expect, it } from "vitest";
import { AuditWriter, currentAuditActor, runWithAuditActor } from "../src/audit";
import { openDatabase, type Db } from "../src/db";

let db: Db | undefined;
afterEach(() => db?.close());

describe("trusted external audit caller context", () => {
  it("isolates concurrent callers and never relabels system or Agent events", async () => {
    db = openDatabase(":memory:");
    const audit = new AuditWriter(db);
    await Promise.all(
      (["cli", "mcp"] as const).map((actor) =>
        runWithAuditActor(actor, async () => {
          await new Promise((resolve) => setTimeout(resolve, actor === "cli" ? 2 : 1));
          expect(currentAuditActor()).toBe(actor);
          audit.append({ actor: "human", action: `${actor}.approval` });
          audit.append({ actor: "system", action: `${actor}.system` });
          audit.append({ actor: "agent", action: `${actor}.agent` });
        }),
      ),
    );
    expect(currentAuditActor()).toBeUndefined();
    expect(audit.query({ action: "cli.approval" })[0].actor).toBe("cli");
    expect(audit.query({ action: "mcp.approval" })[0].actor).toBe("mcp");
    expect(audit.query({ action: "cli.system" })[0].actor).toBe("system");
    expect(audit.query({ action: "mcp.agent" })[0].actor).toBe("agent");
    expect(audit.append({ actor: "human", action: "desktop.approval" }).actor).toBe("human");
  });
});
