import { IPC_CHANNEL_ALLOWLIST, TypedError } from "@jira/shared-ipc";
import { EXTERNAL_OPERATIONS } from "./external-operations";
import type { attachDesktopHost } from "./external-host";
import type { IpcMainHandlePort } from "./ipc-security";

/** Install behind the trusted-renderer/envelope guard, never expose arbitrary host calls. */
export function registerAttachedHostIpcHandlers(
  port: IpcMainHandlePort,
  attachment: Awaited<ReturnType<typeof attachDesktopHost>>,
  localChannels: ReadonlySet<string>,
): void {
  const available = new Set(attachment.operations.map((operation) => operation.name));
  const catalog = new Map(EXTERNAL_OPERATIONS.map((operation) => [operation.name, operation]));
  for (const channel of IPC_CHANNEL_ALLOWLIST) {
    if (localChannels.has(channel)) continue;
    const operation = catalog.get(channel);
    port.handle(channel, (_event, payload) => {
      if (!operation) {
        throw new TypedError("E_CHANNEL_UNKNOWN", `共享宿主未公开此 GUI 操作: ${channel}`);
      }
      if (!available.has(operation.name)) {
        throw new TypedError("E_PERMISSION", `共享宿主未注册此操作或未授予 desktop ${operation.grant} 权限: ${channel}`);
      }
      // The name comes from the local catalog and the host's authorized, registered list.
      return attachment.client.call(operation.name, payload as Record<string, unknown>);
    });
  }
}
