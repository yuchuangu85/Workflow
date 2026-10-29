import * as path from "node:path";
import { agentHome, workspacePaths, type VaultKeyProtector } from "@jira/core-config";
import { TypedError } from "@jira/shared-ipc";
import { registerIpcHandlers, type IpcRegistrationOptions } from "./handlers";
import { claimApplicationHost, type HostGrants } from "./external-host";
import { ExternalOperationRegistry, parseExternalGrants } from "./external-operations";
import { LocalAgentService } from "./local-agent-service";
import { registerLocalAgentIpcHandlers } from "./local-agent-ipc";
import { registerSkillRootIpcHandlers } from "./skill-root-ipc";
import { registerApplicationSkillActivationIpcHandlers } from "./application-skill-activation-ipc";
import { registerApplicationSkillRuntimeIpcHandlers } from "./application-skill-runtime-ipc";
import { registerApplicationSkillToolIpcHandlers } from "./application-skill-tool-ipc";

const lockedHeadlessVault: VaultKeyProtector = {
  name: "headless-vault-disabled",
  protect() {
    throw new TypedError(
      "E_AUTH",
      "无窗口宿主默认不创建文件主密钥；请使用 GUI 安全存储，或明确指定 --allow-file-vault",
    );
  },
  unprotect() {
    throw new TypedError(
      "E_AUTH",
      "此宿主无法解锁 GUI 系统安全存储保护的 Vault；GUI 附着不会解锁，请安全停止 headless 宿主后以 GUI owner 启动，禁止替换或降级主密钥",
    );
  },
};

export interface HeadlessHostOptions {
  grants?: HostGrants;
  allowFileVault?: boolean;
  runtimeOptions?: IpcRegistrationOptions;
  onStop?: () => void;
}

/** Persistent runtime: individual CLI commands and MCP sessions never create TaskRegistry instances. */
export async function startHeadlessHost(options: HeadlessHostOptions = {}) {
  const home = agentHome();
  const paths = workspacePaths(home);
  const grants: HostGrants = {
    ...options.grants,
    desktop: options.grants?.desktop ?? parseExternalGrants(process.env.MX_AGENT_DESKTOP_GRANTS),
  };
  const owner = claimApplicationHost(home, "headless", grants);
  let runtime: ReturnType<typeof registerIpcHandlers> | undefined;
  let closeFlight: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closeFlight) return closeFlight;
    closeFlight = (async () => {
      await owner.close();
      await runtime?.close();
      await owner.release();
    })();
    return closeFlight;
  };
  try {
    const port = new ExternalOperationRegistry();
    const localAgents = new LocalAgentService({
      storageFile: path.join(paths.root, "local-agents.json"),
    });
    const active =
      parseExternalGrants(grants.cli).includes("control") ||
      parseExternalGrants(grants.mcp).includes("control") ||
      parseExternalGrants(grants.desktop).includes("control");
    runtime = registerIpcHandlers(port, () => undefined, {
      ...options.runtimeOptions,
      background: active,
      vaultKeyProtector:
        options.runtimeOptions?.vaultKeyProtector ??
        (options.allowFileVault ? undefined : lockedHeadlessVault),
      localAgentSourcePreflight: options.runtimeOptions?.localAgentSourcePreflight ?? {
        check: () => localAgents.preflight(),
      },
      onAuditReady: (audit) => port.setAudit(audit),
    });
    registerSkillRootIpcHandlers(port, paths.userConfigFile);
    registerLocalAgentIpcHandlers(port, {
      storageFile: path.join(paths.root, "local-agents.json"),
      service: localAgents,
    });
    registerApplicationSkillActivationIpcHandlers(port, paths.userConfigFile, paths.workspaces);
    registerApplicationSkillRuntimeIpcHandlers(
      port,
      paths.userConfigFile,
      paths.workspaces,
      path.join(paths.root, "application-skill-trust-grants.json"),
      path.join(paths.root, "application-skill-environments"),
    );
    registerApplicationSkillToolIpcHandlers(
      port,
      paths.userConfigFile,
      paths.workspaces,
      path.join(paths.root, "application-skill-trust-grants.json"),
      path.join(paths.root, "application-skill-environments"),
      path.join(paths.root, "task-artifacts"),
    );
    await owner.listen(port, options.onStop);
    return { close, status: () => ({ ...owner.status(), background: active }) };
  } catch (error) {
    await close();
    throw error;
  }
}
