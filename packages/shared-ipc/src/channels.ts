// IPC 契约 §5/§6 的 channel 与事件主题常量（v1 全集）。

export const CHANNELS = {
  protocol: { version: "protocol.version" },
  app: {
    getState: "app.getState",
    openPath: "app.openPath",
    notify: "app.notify",
  },
  config: {
    get: "config.get",
    set: "config.set",
    test: "config.test",
  },
  vault: {
    set: "vault.set",
    delete: "vault.delete",
    list: "vault.list",
  },
  ticket: {
    pull: "ticket.pull",
    searchLocal: "ticket.searchLocal",
    searchJira: "ticket.searchJira",
    import: "ticket.import",
    get: "ticket.get",
    refreshStatus: "ticket.refreshStatus",
    attachmentDownload: "ticket.attachment.download",
    transition: "ticket.transition",
    comment: "ticket.comment",
    duplicateFind: "ticket.duplicate.find",
    duplicateConfirm: "ticket.duplicate.confirm",
    clone: "ticket.clone",
  },
  task: {
    create: "task.create",
    queue: "task.queue",
    list: "task.list",
    get: "task.get",
    pause: "task.pause",
    abort: "task.abort",
    resume: "task.resume",
    retry: "task.retry",
    approve: "task.approve",
    overrideRoute: "task.overrideRoute",
  },
  filter: {
    save: "filter.save",
    list: "filter.list",
    delete: "filter.delete",
    export: "filter.export",
    import: "filter.import",
  },
  mcp: {
    list: "mcp.list",
    add: "mcp.add",
    update: "mcp.update",
    remove: "mcp.remove",
    test: "mcp.test",
    enableTool: "mcp.enableTool",
    disableTool: "mcp.disableTool",
  },
  skill: {
    list: "skill.list",
    save: "skill.save",
    delete: "skill.delete",
    restore: "skill.restore",
    import: "skill.import",
    export: "skill.export",
    setDefault: "skill.setDefault",
    testRender: "skill.testRender",
  },
  report: { export: "report.export" },
  repo: {
    list: "repo.list",
    add: "repo.add",
    remove: "repo.remove",
    sync: "repo.sync",
  },
  index: {
    build: "index.build",
    status: "index.status",
  },
  logs: {
    streamSubscribe: "logs.stream.subscribe",
    streamUnsubscribe: "logs.stream.unsubscribe",
    query: "logs.query",
  },
  diag: { export: "diag.export" },
} as const;

export const TOPICS = {
  taskStateChanged: "task.state_changed",
  taskNode: "task.node",
  taskWaitingHuman: "task.waiting_human",
  taskProgress: "task.progress",
  taskDone: "task.done",
  queueChanged: "queue.changed",
  ticketPulled: "ticket.pulled",
  mcpStatusChanged: "mcp.status_changed",
  logsEntry: "logs.entry",
  filterApplied: "filter.applied",
} as const;

export const CHANNEL_NAME_PATTERN = /^[a-z][a-zA-Z0-9_]*\.[a-zA-Z0-9_.]+$/;
