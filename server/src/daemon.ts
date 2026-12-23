import { Leader } from "./leader.js";
import { Node } from "./node.js";
import { McpHttpService } from "./mcpHttp.js";
import { loadHttpModeConfig } from "./httpConfig.js";

/**
 * Standalone HTTP/SSE daemon. Unlike stdio mode it never joins the leader
 * election: it binds the plugin port itself and fails if another bridge owns it.
 */
export async function runHttpDaemon(pluginPort: number, pluginHost: string): Promise<void> {
  let config;
  try {
    config = loadHttpModeConfig(process.env, pluginPort, pluginHost);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const leader = new Leader(pluginPort, pluginHost);
  try {
    await leader.start();
  } catch (err) {
    console.error(
      `Cannot start HTTP daemon: ${err instanceof Error ? err.message : String(err)}. ` +
        "Stop the other figma-mcp-bridge using this port, or set FIGMA_BRIDGE_PORT."
    );
    process.exit(1);
  }

  // Tools talk to a Node; in daemon mode it is always the leader started above.
  const node = new Node(pluginPort, pluginHost);
  node.adoptLeader(leader);

  const mcp = new McpHttpService(config, node);
  try {
    await mcp.start();
  } catch (err) {
    console.error(
      `Cannot start MCP HTTP listener: ${err instanceof Error ? err.message : String(err)}`
    );
    leader.stop();
    process.exit(1);
  }

  if (config.tokens.length === 0) {
    console.error(
      "WARNING: no MCP token configured; the MCP endpoint is unauthenticated (loopback only)."
    );
  }

  let shuttingDown = false;
  const shutdown = async (reason: string, code = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`Shutting down (${reason})...`);
    const force = setTimeout(() => process.exit(code), 5000);
    force.unref();
    await mcp.stop();
    leader.stop();
    process.exit(code);
  };

  // Deliberately no stdin end/close handlers: a daemon has no MCP client on stdin.
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGHUP", () => void shutdown("SIGHUP"));
  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception:", err);
    void shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled rejection:", reason);
  });

  console.error("figma-mcp-bridge HTTP daemon started");
}
