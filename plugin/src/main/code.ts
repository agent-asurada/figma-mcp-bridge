import type { PluginMessage, UiMessage } from "../shared/protocol";
import { dispatch } from "./dispatch";
import { jumpToNode } from "./session/jumpToNode";

let cachedFallbackFileKey: string | null = null;

const generateFallbackFileKey = (): string => {
  const random = Math.random().toString(36).slice(2, 10);
  return `unsaved-${Date.now().toString(36)}-${random}`;
};

const getFileKey = (): string => {
  // figma.fileKey is available for saved files; otherwise we generate a
  // session-scoped fallback so unsaved files (and files with duplicate names)
  // still get a stable, unique identifier for this plugin instance.
  try {
    if (typeof figma.fileKey === "string" && figma.fileKey) {
      return figma.fileKey;
    }
  } catch {
    // fileKey may not be available in all contexts
  }
  if (!cachedFallbackFileKey) {
    cachedFallbackFileKey = generateFallbackFileKey();
    console.warn(
      `[figma-mcp-bridge] figma.fileKey unavailable for "${figma.root.name}". ` +
        `Using session fallback key "${cachedFallbackFileKey}". ` +
        `If you encounter this in a built plugin, please report at ` +
        `https://github.com/gethopp/figma-mcp-bridge/issues with steps to reproduce.`
    );
  }
  return cachedFallbackFileKey;
};

const sendStatus = () => {
  // Wait until the persisted instance id and server URL are loaded, so the UI
  // never connects with a temporary identity or the wrong server.
  if (!connectionSettingsLoaded) return;
  figma.ui.postMessage({
    type: "plugin-status",
    payload: {
      fileName: figma.root.name,
      fileKey: getFileKey(),
      selectionCount: figma.currentPage.selection.length,
      instanceId,
      serverUrl,
    },
  } satisfies PluginMessage);
};

const INSTANCE_ID_KEY = "bridge-instance-id";
const SERVER_URL_KEY = "bridge-server-url";
/** Empty means: use the build-time default (VITE_FIGMA_BRIDGE_WS or ws://localhost:1994/ws). */
const DEFAULT_SERVER_URL = "";

let instanceId = "";
let serverUrl = DEFAULT_SERVER_URL;
let connectionSettingsLoaded = false;

const generateInstanceId = (): string => {
  const part = () => Math.random().toString(36).slice(2, 10);
  return `inst-${Date.now().toString(36)}-${part()}${part()}`;
};

/**
 * Accepts ws:// or wss:// URLs. A bare host:port gets ws:// and /ws added.
 * Returns null when the value is not a usable WebSocket URL.
 */
export const normalizeServerUrl = (raw: string): string | null => {
  let value = raw.trim();
  if (!value) return DEFAULT_SERVER_URL;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `ws://${value}`;
  value = value.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  const match = /^(wss?):\/\/([^\s/?#]+)(\/[^\s?#]*)?$/i.exec(value);
  if (!match) return null;
  const path = match[3] && match[3] !== "/" ? match[3] : "/ws";
  return `${match[1].toLowerCase()}://${match[2]}${path}`;
};

const loadConnectionSettings = async (): Promise<void> => {
  // clientStorage is shared by every file this user opens with the plugin, so the
  // id is stored per file. Otherwise one user with the plugin open in two files
  // would present the same instanceId for both, and the second file's connection
  // would replace the first one's on the server.
  const instanceKey = INSTANCE_ID_KEY + ":" + getFileKey();
  try {
    const stored = await figma.clientStorage.getAsync(instanceKey);
    if (typeof stored === "string" && stored) {
      instanceId = stored;
    } else {
      instanceId = generateInstanceId();
      await figma.clientStorage.setAsync(instanceKey, instanceId);
    }
  } catch {
    if (!instanceId) instanceId = generateInstanceId();
  }
  try {
    const stored = await figma.clientStorage.getAsync(SERVER_URL_KEY);
    if (typeof stored === "string") serverUrl = normalizeServerUrl(stored) ?? DEFAULT_SERVER_URL;
  } catch {
    serverUrl = DEFAULT_SERVER_URL;
  }
  connectionSettingsLoaded = true;
};

const UI_WIDTH = 320;
const UI_EXPANDED_HEIGHT = 320;
/** Just the status bar: the collapsed ("minimized") window. */
const UI_COLLAPSED_HEIGHT = 36;
const UI_COLLAPSED_KEY = "ui-collapsed";

let uiCollapsed = false;

const applyUiSize = () => {
  figma.ui.resize(UI_WIDTH, uiCollapsed ? UI_COLLAPSED_HEIGHT : UI_EXPANDED_HEIGHT);
};

const postUiCollapseState = () => {
  figma.ui.postMessage({
    type: "ui-collapse-state",
    payload: { collapsed: uiCollapsed },
  } satisfies PluginMessage);
};

// Start hidden so the window never flashes at full height before the stored
// collapsed state is restored. The iframe still loads and runs while hidden.
figma.showUI(__html__, { width: UI_WIDTH, height: UI_EXPANDED_HEIGHT, visible: false });

figma.clientStorage
  .getAsync(UI_COLLAPSED_KEY)
  .then((stored) => {
    uiCollapsed = stored === true;
  })
  .catch(() => {
    uiCollapsed = false;
  })
  .then(() => {
    applyUiSize();
    postUiCollapseState();
    figma.ui.show();
  });
void loadConnectionSettings().then(() => {
  sendStatus();
});

figma.on("selectionchange", () => {
  sendStatus();
});

figma.ui.onmessage = async (message: UiMessage) => {
  if (message.type === "ui-ready") {
    sendStatus();
    return;
  }

  if (message.type === "request-ui-state") {
    postUiCollapseState();
    // The UI may mount after the initial status broadcast; resend it so the
    // UI learns its instanceId and server URL and can connect.
    sendStatus();
    return;
  }

  if (message.type === "set-ui-collapsed") {
    uiCollapsed = message.collapsed === true;
    applyUiSize();
    figma.clientStorage.setAsync(UI_COLLAPSED_KEY, uiCollapsed).catch(() => {
      // Persisting the preference is best-effort; the window is already resized.
    });
    return;
  }

  if (message.type === "set-server-url") {
    const normalized = normalizeServerUrl(message.url);
    if (normalized === null) {
      figma.ui.postMessage({
        type: "server-url-result",
        error: "Enter a ws:// or wss:// URL, e.g. ws://192.168.1.10:1994/ws",
      } satisfies PluginMessage);
      return;
    }
    serverUrl = normalized;
    try {
      if (normalized) {
        await figma.clientStorage.setAsync(SERVER_URL_KEY, normalized);
      } else {
        await figma.clientStorage.deleteAsync(SERVER_URL_KEY);
      }
    } catch {
      // Persisting is best-effort; the current session still uses the new URL.
    }
    figma.ui.postMessage({ type: "server-url-result", url: normalized } satisfies PluginMessage);
    sendStatus();
    return;
  }

  if (message.type === "jump-to-node") {
    try {
      await jumpToNode(message.nodeId);
      figma.ui.postMessage({ type: "jump-result" } satisfies PluginMessage);
    } catch (err) {
      figma.ui.postMessage({
        type: "jump-result",
        error: err instanceof Error ? err.message : "Unable to jump to this node.",
      } satisfies PluginMessage);
    }
    return;
  }

  if (message.type === "server-request") {
    const response = await dispatch(message.payload);
    try {
      figma.ui.postMessage(response);
    } catch (err) {
      figma.ui.postMessage({
        type: response.type,
        requestId: response.requestId,
        error: err instanceof Error ? err.message : String(err),
      } satisfies PluginMessage);
    }
  }
};
