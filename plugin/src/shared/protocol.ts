/** A tool call relayed from the MCP server by the UI's WebSocket; `dispatch` checks it. */
export type ServerRequest = {
  type: string;
  requestId: string;
  nodeIds?: unknown;
  params?: unknown;
};

export type PluginResponse = {
  type: string;
  requestId: string;
  data?: unknown;
  error?: string;
};

export type PluginStatus = {
  fileName: string;
  fileKey: string;
  selectionCount: number;
  /** Stable per-user, per-machine id so several plugin instances of one file can stay connected. */
  instanceId: string;
  /** WebSocket URL of the bridge server this plugin connects to. */
  serverUrl: string;
};

/** Messages the UI posts to the plugin sandbox. */
export type UiMessage =
  | { type: "jump-to-node"; nodeId: string }
  | { type: "ui-ready" }
  | { type: "request-ui-state" }
  | { type: "set-ui-collapsed"; collapsed: boolean }
  | { type: "server-request"; payload: ServerRequest }
  | { type: "set-server-url"; url: string };

/** Messages the plugin sandbox posts to the UI. */
export type PluginMessage =
  | { type: "plugin-status"; payload: PluginStatus }
  | { type: "ui-collapse-state"; payload: { collapsed: boolean } }
  | { type: "jump-result"; error?: string }
  | { type: "server-url-result"; error?: string; url?: string }
  | PluginResponse;
