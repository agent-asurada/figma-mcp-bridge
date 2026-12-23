import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { ParamlessToolName, PluginParamsMap, PluginToolName } from "./schema.js";
import type { BridgeRequest, BridgeResponse, ConnectedFile } from "./types.js";
import { currentCallScope, type CallScope } from "./callScope.js";

interface PendingRequest {
  resolve: (resp: BridgeResponse) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  ws: WebSocket;
}

interface ConnectionEntry {
  ws: WebSocket;
  instanceId: string;
  fileKey: string;
  fileName: string;
  isAlive: boolean;
  connectedAt: number;
}

/** Which plugin instance a request should be sent to. */
export interface RouteTarget {
  fileKey?: string;
  instanceId?: string;
}

/** Plugins built before instanceId existed are keyed by their file, as before. */
export const LEGACY_INSTANCE_PREFIX = "legacy:";

const MAX_ID_LENGTH = 256;

function normalizeParam(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_ID_LENGTH);
}

function describeInstances(entries: ConnectionEntry[]): string {
  return entries
    .map((e) => `"${e.fileName}" (fileKey: ${e.fileKey}, instanceId: ${e.instanceId})`)
    .join(", ");
}

function hasNodeIds(nodeIds: string[] | undefined): boolean {
  return nodeIds !== undefined && nodeIds.length > 0;
}

/**
 * Whether a request's result depends on the plugin instance's own state
 * (its current selection or current page) rather than only on the document.
 */
export function dependsOnInstanceState(
  requestType: string,
  nodeIds: string[] | undefined
): boolean {
  switch (requestType) {
    case "get_selection":
    case "get_design_context":
    // These read the plugin instance's current page, which differs per user.
    case "get_document":
    case "get_metadata":
      return true;
    case "get_screenshot":
      return !hasNodeIds(nodeIds);
    case "get_prototype_connections":
      // Without a nodeId the plugin scans its current page.
      return !hasNodeIds(nodeIds);
    default:
      return false;
  }
}

export class Bridge {
  private wss: WebSocketServer;
  /** Keyed by plugin instanceId, so several instances of one file can stay connected. */
  private connections = new Map<string, ConnectionEntry>();
  private pending = new Map<string, PendingRequest>();
  private counter = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private pingIntervalMs: number = 30_000) {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("error", (err) => {
      console.error("WebSocketServer error:", err);
    });

    this.pingTimer = setInterval(() => {
      for (const [instanceId, entry] of this.connections) {
        if (!entry.isAlive) {
          entry.ws.terminate();
          // Only remove this exact socket; a newer socket for the same instance stays.
          if (this.connections.get(instanceId)?.ws === entry.ws) {
            this.connections.delete(instanceId);
          }
          console.error(
            `Plugin dead (no pong): ${entry.fileName} (${entry.fileKey}, instance ${instanceId})`
          );
          continue;
        }
        entry.isAlive = false;
        entry.ws.ping();
      }
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (request.url == undefined) {
      console.error("Plugin connected without url, rejecting");
      socket.destroy();
      return;
    }

    const url = new URL(request.url, "http://localhost");
    const fileKey = normalizeParam(url.searchParams.get("fileKey") ?? undefined);
    const fileName = url.searchParams.get("fileName") || "Unknown";
    const rawInstanceId = normalizeParam(url.searchParams.get("instanceId") ?? undefined);

    if (!fileKey) {
      console.error("Plugin connected without fileKey, rejecting");
      socket.destroy();
      return;
    }

    const instanceId = rawInstanceId ?? `${LEGACY_INSTANCE_PREFIX}${fileKey}`;

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.handleConnection(ws, instanceId, fileKey, fileName);
    });
  }

  private handleConnection(
    ws: WebSocket,
    instanceId: string,
    fileKey: string,
    fileName: string
  ): void {
    // Only a reconnect of the same plugin instance replaces its own old socket.
    // Other instances of the same file stay connected.
    const existing = this.connections.get(instanceId);
    if (existing && existing.ws !== ws) {
      existing.ws.close();
    }
    this.connections.set(instanceId, {
      ws,
      instanceId,
      fileKey,
      fileName,
      isAlive: true,
      connectedAt: Date.now(),
    });
    console.error(`Plugin connected: ${fileName} (${fileKey}, instance ${instanceId})`);

    ws.on("pong", () => {
      const entry = this.connections.get(instanceId);
      if (entry && entry.ws === ws) entry.isAlive = true;
    });

    ws.on("message", (data) => {
      try {
        const resp: BridgeResponse = JSON.parse(data.toString());
        const pending = this.pending.get(resp.requestId);
        // A response is only accepted from the socket the request was sent to.
        if (pending && pending.ws === ws) {
          clearTimeout(pending.timeout);
          this.pending.delete(resp.requestId);
          pending.resolve(resp);
        }
      } catch {
        console.error("Invalid response from plugin");
      }
    });

    ws.on("close", () => {
      const current = this.connections.get(instanceId);
      if (current?.ws === ws) {
        this.connections.delete(instanceId);
        console.error(`Plugin disconnected: ${fileName} (${fileKey}, instance ${instanceId})`);
      }
      this.rejectPendingForSocket(ws, `Plugin disconnected: ${fileName} (${fileKey})`);
    });

    ws.on("error", (err) => {
      console.error("WebSocket error:", err.message);
      const current = this.connections.get(instanceId);
      if (current?.ws === ws) {
        this.connections.delete(instanceId);
      }
      this.rejectPendingForSocket(ws, `Plugin connection error (${fileName}): ${err.message}`);
    });
  }

  private rejectPendingForSocket(ws: WebSocket, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.ws === ws) {
        clearTimeout(p.timeout);
        this.pending.delete(id);
        p.reject(new Error(reason));
      }
    }
  }

  private openEntries(): ConnectionEntry[] {
    return [...this.connections.values()].filter((e) => e.ws.readyState === WebSocket.OPEN);
  }

  /**
   * Resolve which connection to use.
   * - instanceId selects one plugin instance exactly.
   * - fileKey narrows to the instances of that file.
   * - Without either, a single connected instance (or several instances of one file,
   *   for document reads) is used.
   * - When several instances of the same file are connected and the result depends
   *   on the instance's selection or current page, instanceId is required.
   * - A call scope bound to an instanceId (HTTP token binding) always reads that instance.
   */
  resolveConnection(
    target: RouteTarget,
    requestType: string,
    nodeIds?: string[],
    scope: CallScope | undefined = currentCallScope()
  ): ConnectionEntry {
    let { fileKey, instanceId } = target;
    fileKey = normalizeParam(fileKey);
    instanceId = normalizeParam(instanceId);

    const bound = scope?.boundInstanceId;
    if (bound) {
      if (instanceId && instanceId !== bound) {
        throw new Error(
          `This access token is bound to plugin instance "${bound}" and cannot target instance "${instanceId}".`
        );
      }
      instanceId = bound;
    }

    const all = this.openEntries();
    const onlineHint =
      all.length > 0
        ? ` Online plugin instances: ${describeInstances(all)}.`
        : " No plugin instances are currently connected.";

    if (instanceId) {
      const entry = this.connections.get(instanceId);
      if (!entry || entry.ws.readyState !== WebSocket.OPEN) {
        throw new Error(`No plugin connected for instanceId "${instanceId}".${onlineHint}`);
      }
      if (fileKey && entry.fileKey !== fileKey) {
        throw new Error(
          `Plugin instance "${instanceId}" is connected to fileKey "${entry.fileKey}", not "${fileKey}".`
        );
      }
      return entry;
    }

    if (all.length === 0) {
      throw new Error("No plugin connected. Open a Figma file and run the bridge plugin.");
    }

    let candidates = all;
    if (fileKey) {
      candidates = all.filter((e) => e.fileKey === fileKey);
      if (candidates.length === 0) {
        throw new Error(`No plugin connected for fileKey "${fileKey}".${onlineHint}`);
      }
    } else {
      const fileKeys = new Set(all.map((e) => e.fileKey));
      if (fileKeys.size > 1) {
        throw new Error(
          `Multiple files connected. Specify a fileKey to choose which file to query.${onlineHint} Use the list_files tool to see all connected files.`
        );
      }
    }

    if (candidates.length === 1) {
      return candidates[0];
    }

    if (dependsOnInstanceState(requestType, nodeIds)) {
      const what = scope?.boundInstanceId
        ? ""
        : " Specify instanceId to choose whose selection or current page to read.";
      throw new Error(
        `${candidates.length} plugin instances of this file are connected, and ${requestType} depends on the plugin instance's selection or current page.${what} Online instances of this file: ${describeInstances(candidates)}.`
      );
    }

    // Document-structure read: any instance of the file can serve it. Prefer the
    // most recently connected one, which is the most likely to be alive.
    return candidates.reduce((best, e) => (e.connectedAt >= best.connectedAt ? e : best));
  }

  listConnectedFiles(): ConnectedFile[] {
    return [...this.connections.values()].map((entry) => ({
      fileKey: entry.fileKey,
      fileName: entry.fileName,
      instanceId: entry.instanceId,
    }));
  }

  send(
    requestType: ParamlessToolName,
    nodeIds?: string[],
    fileKey?: string,
    instanceId?: string
  ): Promise<BridgeResponse> {
    return this.request(requestType, nodeIds, undefined, { fileKey, instanceId });
  }

  sendWithParams<K extends PluginToolName>(
    requestType: K,
    nodeIds: string[] | undefined,
    params: PluginParamsMap[K],
    fileKey?: string,
    instanceId?: string
  ): Promise<BridgeResponse> {
    return this.request(requestType, nodeIds, params, { fileKey, instanceId });
  }

  private request(
    requestType: PluginToolName,
    nodeIds: string[] | undefined,
    params: Record<string, unknown> | undefined,
    target: RouteTarget
  ): Promise<BridgeResponse> {
    return new Promise((resolve, reject) => {
      let conn: WebSocket;
      try {
        conn = this.resolveConnection(target, requestType, nodeIds).ws;
      } catch (err) {
        reject(err);
        return;
      }

      if (conn.readyState !== WebSocket.OPEN) {
        reject(new Error("Plugin not connected"));
        return;
      }

      const requestId = this.nextId();
      const request: BridgeRequest = {
        type: requestType,
        requestId,
      };
      if (nodeIds && nodeIds.length > 0) {
        request.nodeIds = nodeIds;
      }
      if (params && Object.keys(params).length > 0) {
        request.params = params;
      }

      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Request timed out (3 minutes)"));
      }, 180_000);

      this.pending.set(requestId, { resolve, reject, timeout, ws: conn });

      conn.send(JSON.stringify(request), (err) => {
        if (err) {
          clearTimeout(timeout);
          this.pending.delete(requestId);
          reject(err);
        }
      });
    });
  }

  private nextId(): string {
    this.counter++;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    return `req-${hh}${mm}${ss}-${this.counter}`;
  }

  close(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    // Reject all pending requests
    for (const [id, { reject, timeout }] of this.pending) {
      clearTimeout(timeout);
      reject(new Error("Bridge closed"));
    }
    this.pending.clear();

    for (const [, entry] of this.connections) {
      entry.ws.close();
    }
    this.connections.clear();
    this.wss.close();
  }
}
