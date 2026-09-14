// Git Service（主设计 §12：分支/apply/commit/push）：写操作数组化、禁 --force、禁 reset 远端。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";
import { createLogger } from "@jira/shared-telemetry";
import { execGit } from "./git";

const log = createLogger("source.git");

export class GitService {
  constructor(private readonly workDir: string) {}

  private assertRepo(): void {
    if (!fs.existsSync(path.join(this.workDir, ".git"))) {
      throw new TypedError("E_VALIDATION", "不是 git 工作副本: " + this.workDir);
    }
  }

  async createFixBranch(branch: string): Promise<void> {
    this.assertRepo();
    await execGit(this.workDir, ["checkout", "-b", branch]);
    log.debug({ branch }, "fix 分支已建");
  }

  async applyPatch(diffText: string): Promise<void> {
    this.assertRepo();
    const patchFile = path.join(this.workDir, ".mx-patch.diff");
    fs.writeFileSync(patchFile, diffText);
    try {
      await execGit(this.workDir, ["apply", "--whitespace=nowarn", patchFile]);
    } finally {
      fs.unlinkSync(patchFile);
    }
  }

  async commit(message: string): Promise<string> {
    this.assertRepo();
    await execGit(this.workDir, ["add", "-A"]);
    await execGit(this.workDir, ["commit", "-m", message]);
    const hash = await execGit(this.workDir, ["rev-parse", "HEAD"]);
    return hash;
  }

  async push(remote: string, branch: string): Promise<void> {
    this.assertRepo();
    // 禁 force（主设计 §14.2）；调用方如需 force 会在此被拒。
    await execGit(this.workDir, ["push", remote, branch]);
    log.debug({ remote, branch }, "已推送");
  }

  async resetHard(baseSha: string): Promise<void> {
    this.assertRepo();
    await execGit(this.workDir, ["reset", "--hard", baseSha]);
  }

  async currentBranch(): Promise<string> {
    return (await execGit(this.workDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  }
}
