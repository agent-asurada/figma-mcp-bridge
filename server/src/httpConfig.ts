import { readFileSync } from "node:fs";
import { isIP } from "node:net";

export interface TokenEntry {
  token: string;
  /** Optional label for logs. */
  name?: string;
  /** When set, calls authenticated with this token only read this plugin instance. */
  instanceId?: string;
}

export interface HttpModeConfig {
  pluginPort: number;
  pluginHost: string;
  mcpHost: string;
  mcpPort: number;
  tokens: TokenEntry[];
  allowedHosts: string[];
  allowedOrigins: string[];
}

export function isLoopbackHost(host: string): boolean {
  const h = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  if (h === "localhost" || h === "::1") return true;
  if (isIP(h) === 4 && h.startsWith("127.")) return true;
  return false;
}

function parsePort(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const port = Number(raw.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${name} "${raw}" — expected an integer between 1 and 65535`);
  }
  return port;
}

function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Tokens come from FIGMA_BRIDGE_MCP_TOKENS (comma-separated) and/or
 * FIGMA_BRIDGE_MCP_TOKENS_FILE (one token per line, "#" comments allowed, or a JSON
 * array of strings or {"token", "name"?, "instanceId"?} objects).
 */
export function loadTokens(env: NodeJS.ProcessEnv): TokenEntry[] {
  const entries: TokenEntry[] = [];
  for (const token of splitList(env.FIGMA_BRIDGE_MCP_TOKENS)) {
    entries.push({ token });
  }
  const file = env.FIGMA_BRIDGE_MCP_TOKENS_FILE?.trim();
  if (file) {
    const text = readFileSync(file, "utf8");
    const trimmed = text.trim();
    if (trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) throw new Error(`${file}: expected a JSON array`);
      for (const item of parsed) {
        if (typeof item === "string") {
          entries.push({ token: item });
        } else if (
          item &&
          typeof item === "object" &&
          typeof (item as TokenEntry).token === "string"
        ) {
          const obj = item as TokenEntry;
          entries.push({
            token: obj.token,
            name: typeof obj.name === "string" ? obj.name : undefined,
            instanceId: typeof obj.instanceId === "string" ? obj.instanceId : undefined,
          });
        } else {
          throw new Error(`${file}: each entry must be a string or an object with a "token"`);
        }
      }
    } else {
      for (const line of text.split(/\r?\n/)) {
        const token = line.trim();
        if (!token || token.startsWith("#")) continue;
        entries.push({ token });
      }
    }
  }
  const seen = new Set<string>();
  const result: TokenEntry[] = [];
  for (const e of entries) {
    const token = e.token.trim();
    if (token.length < 16) {
      throw new Error(
        `MCP token${e.name ? ` "${e.name}"` : ""} is shorter than 16 characters; use a long random token`
      );
    }
    if (seen.has(token)) continue;
    seen.add(token);
    result.push({ ...e, token });
  }
  return result;
}

export function loadHttpModeConfig(
  env: NodeJS.ProcessEnv,
  pluginPort: number,
  pluginHost: string
): HttpModeConfig {
  const mcpHost = env.FIGMA_BRIDGE_MCP_HOST?.trim() || "127.0.0.1";
  const mcpPort = parsePort("FIGMA_BRIDGE_MCP_PORT", env.FIGMA_BRIDGE_MCP_PORT, 1995);
  if (mcpPort === pluginPort) {
    throw new Error(
      `FIGMA_BRIDGE_MCP_PORT (${mcpPort}) must differ from the plugin port (${pluginPort})`
    );
  }
  const tokens = loadTokens(env);
  if (tokens.length === 0 && !isLoopbackHost(mcpHost)) {
    throw new Error(
      `Refusing to start: the MCP endpoint would listen on ${mcpHost} without authentication. ` +
        "Set FIGMA_BRIDGE_MCP_TOKENS or FIGMA_BRIDGE_MCP_TOKENS_FILE, or bind to a loopback address."
    );
  }
  return {
    pluginPort,
    pluginHost,
    mcpHost,
    mcpPort,
    tokens,
    allowedHosts: splitList(env.FIGMA_BRIDGE_MCP_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
    allowedOrigins: splitList(env.FIGMA_BRIDGE_MCP_ALLOWED_ORIGINS),
  };
}
