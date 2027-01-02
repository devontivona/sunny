import { Ajv } from 'ajv';
import type { SunnyConfig } from '../config/index.js';
import type { CredentialResolver } from '../credentials/index.js';
import { logger } from '../logger.js';
import { connectMcp, type ConnectDeps } from './connect.js';
import { oauthTokensPresent } from './oauth.js';
import { listEnabledMcpServers, type McpServerEntry } from './registry.js';
import { rememberedTools } from './toolCache.js';
import { sanitizeToolSchema } from './toolSchema.js';

const log = logger('mcp:turn');

/**
 * Turn-time MCP tool DISCOVERY (mcp D-MCP6/7) — the durable-turn successor of the
 * in-process loop's `assembleMcpTools` (which returned LIVE `Tool` objects bound to open
 * clients; those cannot cross the WDK workflow boundary). Called from `setupTurn`
 * (a `'use step'`, so the result is journaled and identical on replay): list each
 * ENABLED server's tools (remembered between turns, see toolCache.ts) and return PLAIN serializable definitions
 * (name/description/JSON Schema). The workflow body builds dynamic tools from these,
 * whose `execute` is a journaled per-call step (`mcpCallStep`) that reconnects on the
 * host — connect-per-call, the durable analog of the old connect-per-turn.
 *
 * Runs holding the `mcp` grant discover them, each from its own account's servers. A server that fails to connect
 * DEGRADES GRACEFULLY: its tools are simply absent for the turn, the failure is logged,
 * and the owner is notified ONCE (deduped below) — it never fails the turn. MCP tool
 * RESULTS are untrusted content (prompt-injection class).
 */

// Notify the owner about a failing server only once (until it recovers), so a
// persistently-down server doesn't spam every turn. Module-level (steps run in the
// host process, so this survives across turns), mirrors skill-sync.
const notifiedFailures = new Set<string>();

/** One MCP tool, as plain data that crosses the WDK step boundary. */
export interface McpToolDef {
  /** Registry server name (the `<server>__<tool>` namespace prefix). */
  server: string;
  name: string;
  description: string;
  /** The tool's input schema (JSON Schema), sanitized for the SDK's strict validator. */
  inputSchema: Record<string, unknown>;
}

export async function discoverMcpToolDefs(
  config: SunnyConfig,
  resolver: CredentialResolver | undefined,
  notifyOwner: (text: string) => void,
): Promise<McpToolDef[]> {
  const failureKey = (server: NamedServer) => `${config.runtimeDir}\n${server.name}`;
  const enabled = listEnabledMcpServers(config.runtimeDir);
  if (enabled.length === 0) return [];

  const perServer = await Promise.all(
    enabled.map(async (server) => {
      // An enabled OAuth server that isn't authorized yet must NOT trigger interactive
      // consent mid-conversation (that would re-prompt every turn). Skip it until it has
      // tokens — authorization is initiated explicitly via `mcp_manage` (D-MCP5).
      if (!authorized(config, server)) {
        if (!notifiedFailures.has(failureKey(server))) {
          notifiedFailures.add(failureKey(server));
          notifyOwner(
            `"${server.name}" is enabled but not authorized yet — ask me to connect it and ` +
              `I'll send you the consent link. Its tools are unavailable until then.`,
          );
        }
        return [];
      }
      try {
        const defs = await serverTools(config, resolver, server);
        notifiedFailures.delete(failureKey(server));
        return defs;
      } catch (err) {
        log.warn('mcp server failed to connect; omitting its tools this turn', {
          server: server.name,
          err: String(err),
        });
        if (!notifiedFailures.has(failureKey(server))) {
          notifiedFailures.add(failureKey(server));
          const detail = err instanceof Error ? ` (${err.message})` : '';
          notifyOwner(
            `Heads up — I couldn't reach the MCP server "${server.name}" just now, so its tools ` +
              `are unavailable this turn${detail}.`,
          );
        }
        return [];
      }
    }),
  );
  // Registry order, whichever server answered first: a stable list keeps the prompt cached.
  return perServer.flat();
}

/** Load every server's tools at startup, so the first turn doesn't wait for them. */
export async function warmMcpTools(
  config: SunnyConfig,
  resolver: CredentialResolver | undefined,
): Promise<void> {
  const servers = listEnabledMcpServers(config.runtimeDir).filter((s) => authorized(config, s));
  await Promise.all(
    servers.map((server) =>
      // The next turn tries again, and that is where the owner hears about it.
      serverTools(config, resolver, server).catch((err) =>
        log.warn('could not preload mcp tools', { server: server.name, err: String(err) }),
      ),
    ),
  );
}

type NamedServer = { name: string } & McpServerEntry;

const authorized = (config: SunnyConfig, server: NamedServer) =>
  server.auth?.kind !== 'oauth' || oauthTokensPresent(config.runtimeDir, server.name);

function serverTools(
  config: SunnyConfig,
  resolver: CredentialResolver | undefined,
  server: NamedServer,
): Promise<McpToolDef[]> {
  return rememberedTools(config.runtimeDir, server, () =>
    fetchTools(server, { resolver, runtimeDir: config.runtimeDir }),
  );
}

async function fetchTools(server: NamedServer, deps: ConnectDeps): Promise<McpToolDef[]> {
  // Same construction (and one-instance-for-all-tools sharing) as the SDK's model step, so
  // a schema that would throw there is caught here and costs one tool, not the turn.
  const ajv = new Ajv();
  const defs: McpToolDef[] = [];
  const client = await connectMcp(server.name, server, deps);
  try {
    const listed = await client.listTools();
    for (const t of listed.tools) {
      // One name the model's API refuses would fail every turn, including the one that removes it.
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(`${server.name}__${t.name}`)) {
        log.warn('mcp tool has an unusable name; omitting it', {
          server: server.name,
          tool: t.name.slice(0, 200),
        });
        continue;
      }
      const inputSchema = sanitizeToolSchema(
        (t.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
      );
      try {
        ajv.compile(inputSchema);
      } catch (err) {
        log.warn('mcp tool has an unusable input schema; omitting it', {
          server: server.name,
          tool: t.name,
          err: String(err),
        });
        continue;
      }
      defs.push({
        server: server.name,
        name: t.name,
        description: t.description ?? '',
        inputSchema,
      });
    }
  } finally {
    await client.close().catch(() => undefined);
  }
  return defs;
}

/**
 * Invoke one MCP tool by server + name — the body of the turn's per-call `'use step'`
 * (`mcpCallStep`): connect, call, close. Returns the tool's result (serializable MCP
 * content) or an `ERROR …` string — it NEVER throws, so a flaky server degrades to an
 * error the model can read instead of failing (and WDK-retrying) the whole turn.
 */
export async function callMcpTool(
  config: SunnyConfig,
  resolver: CredentialResolver | undefined,
  server: string,
  toolName: string,
  input: unknown,
): Promise<unknown> {
  const { getMcpServer } = await import('./registry.js');
  const entry = getMcpServer(config.runtimeDir, server);
  if (!entry) return `ERROR: MCP server "${server}" is no longer registered.`;
  if (!entry.enabled) return `ERROR: MCP server "${server}" is disabled.`;
  let client;
  try {
    client = await connectMcp(server, entry, { resolver, runtimeDir: config.runtimeDir });
  } catch (err) {
    return `ERROR connecting to MCP server "${server}": ${err instanceof Error ? err.message : String(err)}`;
  }
  try {
    return await client.callTool({
      name: toolName,
      arguments: (input ?? {}) as Record<string, unknown>,
    });
  } catch (err) {
    return `ERROR calling "${server}".${toolName}(): ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    await client.close().catch(() => undefined);
  }
}
