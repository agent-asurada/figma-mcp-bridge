import http from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Node } from "./node.js";
import { registerTools } from "./tools.js";
import { runWithCallScope, type CallScope } from "./callScope.js";
import { isLoopbackHost, type HttpModeConfig, type TokenEntry } from "./httpConfig.js";
import { VERSION } from "./version.js";

/**
 * Tools exposed over HTTP/SSE. Read-only tools useful for design to code.
 * Everything else (writes, set_selection, scroll_and_zoom_into_view,
 * save_screenshots, run_script) is not registered on remote sessions.
 */
export const READ_ONLY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "list_files",
  "get_metadata",
  "get_document",
  "get_node",
  "get_design_context",
  "get_layout_tree",
  "get_screenshot",
  "get_selection",
  "get_styles",
  "get_variable_defs",
  "get_prototype_connections",
  "trace_prototype_flow",
  "get_motion_styles",
  "get_node_motion",
]);

const MAX_BODY_BYTES = 4 * 1024 * 1024;

interface Principal {
  /** Stable identifier derived from the token; sessions are bound to it. */
  id: string;
  scope: CallScope;
}

interface Session {
  transport: Transport & { close(): Promise<void> };
  server: McpServer;
  principalId: string;
  kind: "streamable" | "sse";
}

function tokenId(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function hostnameOf(hostHeader: string): string {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(code: number, message: string): unknown {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim() === "") {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function isInitializeRequest(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(
    (m) =>
      m !== null && typeof m === "object" && (m as { method?: unknown }).method === "initialize"
  );
}

export class McpHttpService {
  private server: http.Server | null = null;
  private sessions = new Map<string, Session>();
  private principals: { entry: TokenEntry; id: string }[];

  constructor(
    private config: HttpModeConfig,
    private node: Node
  ) {
    this.principals = config.tokens.map((entry) => ({ entry, id: tokenId(entry.token) }));
  }

  get port(): number {
    const addr = this.server?.address();
    return addr && typeof addr === "object" ? addr.port : this.config.mcpPort;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          console.error("MCP HTTP error:", err);
          sendJson(res, 500, rpcError(-32603, "Internal server error"));
        });
      });
      server.on("error", (err: NodeJS.ErrnoException) => {
        if (!this.server) reject(err);
        else console.error("MCP HTTP server error:", err);
      });
      server.listen(this.config.mcpPort, this.config.mcpHost, () => {
        this.server = server;
        console.error(
          `MCP HTTP/SSE listening on ${this.config.mcpHost}:${this.port} (${this.principals.length} token(s) configured)`
        );
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map((s) => s.transport.close()));
    if (this.server) {
      const server = this.server;
      this.server = null;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** Returns an error message if the Host/Origin headers are not acceptable. */
  private checkHostAndOrigin(req: http.IncomingMessage): string | null {
    const hostHeader = req.headers.host;
    if (!hostHeader) return "Missing Host header";
    const hostname = hostnameOf(hostHeader);
    if (!hostname) return "Invalid Host header";

    const allowed = this.config.allowedHosts;
    if (allowed.length > 0) {
      const ok = allowed.some((h) => h === "*" || h === hostname || h === hostHeader.toLowerCase());
      if (!ok) return "Host not allowed";
    } else if (isLoopbackHost(this.config.mcpHost) && !isLoopbackHost(hostname)) {
      // Loopback listener: only loopback names, which blocks DNS rebinding.
      return "Host not allowed";
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      // Non-browser MCP clients send no Origin. A browser page must be explicitly allowed.
      if (!this.config.allowedOrigins.includes(origin)) return "Origin not allowed";
    }
    return null;
  }

  private authenticate(req: http.IncomingMessage): Principal | null | "not-required" {
    if (this.principals.length === 0) return "not-required";
    const header = req.headers.authorization;
    if (!header) return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return null;
    const presented = match[1].trim();
    let found: { entry: TokenEntry; id: string } | undefined;
    // Compare against every token so the time does not reveal which one matched.
    for (const p of this.principals) {
      if (safeEqual(presented, p.entry.token)) found = p;
    }
    if (!found) return null;
    return {
      id: found.id,
      scope: {
        boundInstanceId: found.entry.instanceId,
        clientName: found.entry.name,
      },
    };
  }

  private createMcpServer(scope: CallScope): McpServer {
    const server = new McpServer({ name: "figma-bridge", version: VERSION });
    registerTools(server, this.node, this.config.pluginPort, {
      allowlist: READ_ONLY_TOOL_ALLOWLIST,
      instanceRouting: true,
    });
    return server;
  }

  private bindScope(transport: Transport, scope: CallScope): void {
    const original = transport.onmessage;
    transport.onmessage = (message, extra) => {
      runWithCallScope(scope, () => original?.(message, extra));
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (pathname === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: VERSION }));
      return;
    }

    const isMcpPath = pathname === "/mcp" || pathname === "/sse" || pathname === "/messages";
    if (!isMcpPath) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const hostError = this.checkHostAndOrigin(req);
    if (hostError) {
      sendJson(res, 403, rpcError(-32000, hostError));
      return;
    }

    const auth = this.authenticate(req);
    if (auth === null) {
      sendJson(res, 401, rpcError(-32001, "Unauthorized: send Authorization: Bearer <token>"), {
        "WWW-Authenticate": 'Bearer realm="figma-mcp-bridge"',
      });
      return;
    }
    const principal: Principal =
      auth === "not-required" ? { id: "anonymous-loopback", scope: {} } : auth;

    if (pathname === "/mcp") {
      await this.handleStreamable(req, res, principal);
      return;
    }
    if (pathname === "/sse") {
      if (req.method !== "GET") {
        sendJson(res, 405, rpcError(-32000, "Method not allowed"));
        return;
      }
      await this.handleSseOpen(res, principal);
      return;
    }
    // /messages
    if (req.method !== "POST") {
      sendJson(res, 405, rpcError(-32000, "Method not allowed"));
      return;
    }
    await this.handleSseMessage(req, res, url, principal);
  }

  private async handleStreamable(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    principal: Principal
  ): Promise<void> {
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      sendJson(res, 405, rpcError(-32000, "Method not allowed"));
      return;
    }

    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await readBody(req);
      } catch (err) {
        sendJson(res, 400, rpcError(-32700, err instanceof Error ? err.message : String(err)));
        return;
      }
    }

    const sessionHeader = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session || session.kind !== "streamable") {
        sendJson(res, 404, rpcError(-32001, "Session not found"));
        return;
      }
      if (session.principalId !== principal.id) {
        sendJson(res, 404, rpcError(-32001, "Session not found"));
        return;
      }
      await (session.transport as StreamableHTTPServerTransport).handleRequest(req, res, body);
      return;
    }

    if (req.method === "POST" && isInitializeRequest(body)) {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          this.sessions.set(id, {
            transport,
            server,
            principalId: principal.id,
            kind: "streamable",
          });
        },
      });
      const server = this.createMcpServer(principal.scope);
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id) this.sessions.delete(id);
      };
      await server.connect(transport);
      this.bindScope(transport, principal.scope);
      await transport.handleRequest(req, res, body);
      return;
    }

    sendJson(res, 400, rpcError(-32000, "Bad Request: no valid session ID provided"));
  }

  private async handleSseOpen(res: http.ServerResponse, principal: Principal): Promise<void> {
    const transport = new SSEServerTransport("/messages", res);
    const server = this.createMcpServer(principal.scope);
    this.sessions.set(transport.sessionId, {
      transport,
      server,
      principalId: principal.id,
      kind: "sse",
    });
    transport.onclose = () => {
      this.sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    this.bindScope(transport, principal.scope);
  }

  private async handleSseMessage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: Principal
  ): Promise<void> {
    const sessionId = url.searchParams.get("sessionId") ?? "";
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== "sse" || session.principalId !== principal.id) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }
    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return;
    }
    await (session.transport as SSEServerTransport).handlePostMessage(req, res, body);
  }
}
