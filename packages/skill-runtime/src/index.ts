/**
 * Application Skill catalog, validation, and immutable snapshot primitives.
 *
 * This package intentionally excludes Electron IPC and subprocess execution.
 * The app-main layer owns trust grants, prepared environments, Python runners,
 * audit wiring, and process-tree cancellation.
 */
export * from "./schema";
export * from "./catalog";
export * from "./activation";
