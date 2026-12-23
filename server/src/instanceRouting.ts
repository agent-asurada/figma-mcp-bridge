import type { Node } from "./node.js";

/**
 * instanceId is an optional tool argument, but the existing tool handlers only
 * forward fileKey to the node. Rather than rewriting every handler, the wrapper
 * in registerTools packs instanceId into the fileKey string, and a proxy around
 * the node unpacks it again before the request is sent.
 *
 * The encoding is only ever produced and consumed inside one process, and tool
 * inputs are validated before handlers run, so a caller cannot smuggle it in.
 */
const MARKER = "\u0000figma-bridge-instance\u0000";

export function encodeRoute(fileKey: string | undefined, instanceId: unknown): string | undefined {
  if (typeof instanceId !== "string" || instanceId.trim() === "") return fileKey;
  return MARKER + JSON.stringify({ f: fileKey ?? null, i: instanceId });
}

export function decodeRoute(fileKey: string | undefined): {
  fileKey: string | undefined;
  instanceId: string | undefined;
} {
  if (fileKey === undefined || !fileKey.startsWith(MARKER)) {
    return { fileKey, instanceId: undefined };
  }
  const parsed = JSON.parse(fileKey.slice(MARKER.length)) as { f: string | null; i: string };
  return { fileKey: parsed.f ?? undefined, instanceId: parsed.i };
}

export function routeNode(node: Node): Node {
  return new Proxy(node, {
    get(target, prop, receiver) {
      if (prop === "send") {
        return (requestType: Parameters<Node["send"]>[0], nodeIds?: string[], fileKey?: string) => {
          const r = decodeRoute(fileKey);
          return target.send(requestType, nodeIds, r.fileKey, r.instanceId);
        };
      }
      if (prop === "sendWithParams") {
        return (
          requestType: Parameters<Node["sendWithParams"]>[0],
          nodeIds: string[] | undefined,
          params: unknown,
          fileKey?: string
        ) => {
          const r = decodeRoute(fileKey);
          return target.sendWithParams(
            requestType,
            nodeIds,
            params as never,
            r.fileKey,
            r.instanceId
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
