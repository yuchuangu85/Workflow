import * as path from "node:path";
import { SkillRootStore } from "@jira/core-config";
import { ApplicationSkillActivationService } from "@jira/skill-runtime";
import { ApplicationSkillRuntimeService } from "./application-skill-runtime";
import { ApplicationSkillToolRunner } from "./application-skill-tool-runner";

/** Host-owned services shared by every entry point, independent of model configuration. */
export function createApplicationSkillServices(configFile: string, snapshotsRoot: string) {
  const root = path.dirname(configFile);
  const roots = new SkillRootStore(configFile);
  const activation = new ApplicationSkillActivationService(roots, snapshotsRoot);
  const runtime = new ApplicationSkillRuntimeService(
    roots,
    snapshotsRoot,
    path.join(root, "application-skill-trust-grants.json"),
    path.join(root, "application-skill-environments"),
  );
  const runner = new ApplicationSkillToolRunner(runtime, path.join(root, "task-artifacts"));
  return { roots, activation, runtime, runner };
}

export type ApplicationSkillServices = ReturnType<typeof createApplicationSkillServices>;
