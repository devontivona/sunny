import { logger } from '../logger.js';
import type { McpServerEntry } from './registry.js';
import type { McpToolDef } from './turnTools.js';

const log = logger('mcp:cache');

/**
 * Remembers each MCP server's tool list between turns: connecting to every server took about 2s at
 * the start of each owner turn. A list older than this is still used, and refreshed behind the turn.
 */
const REFRESH_AFTER_MS = 5 * 60_000;

interface Remembered {
  defs: McpToolDef[];
  at: number;
  refreshing: boolean;
}

// On globalThis, because workflow steps and the runtime are bundled with separate module copies.
const KEY = Symbol.for('sunny.mcpToolCache');
const globals = globalThis as { [KEY]?: Map<string, Remembered> };
const cache = (globals[KEY] ??= new Map());

type NamedServer = { name: string } & McpServerEntry;

const prefix = (runtimeDir: string, name: string) => `${runtimeDir}\n${name}\n`;
/** Includes how to reach the server, so editing its registry entry starts fresh. */
const keyOf = (runtimeDir: string, s: NamedServer) =>
  prefix(runtimeDir, s.name) + JSON.stringify([s.url, s.transport, s.auth]);

export async function rememberedTools(
  runtimeDir: string,
  server: NamedServer,
  fetch: () => Promise<McpToolDef[]>,
): Promise<McpToolDef[]> {
  const key = keyOf(runtimeDir, server);
  const load = async () => {
    const defs = await fetch();
    // A server that is still starting can list nothing; ask again next turn.
    if (defs.length > 0) cache.set(key, { defs, at: Date.now(), refreshing: false });
    else cache.delete(key);
    return defs;
  };

  const hit = cache.get(key);
  if (!hit) return load();
  if (!hit.refreshing && Date.now() - hit.at > REFRESH_AFTER_MS) {
    hit.refreshing = true;
    void load().catch((err) => {
      // Forget it, so the next turn connects for real and reports the outage if it persists.
      cache.delete(key);
      log.warn('could not refresh mcp tools', { server: server.name, err: String(err) });
    });
  }
  return hit.defs;
}

/** Forget one server's tools, so the next turn asks it again. */
export function forgetTools(runtimeDir: string, name: string): void {
  for (const key of cache.keys()) if (key.startsWith(prefix(runtimeDir, name))) cache.delete(key);
}
