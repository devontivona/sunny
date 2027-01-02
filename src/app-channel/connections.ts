import { configFor, type Account } from '../accounts/directory.js';
import type { SunnyConfig } from '../config/index.js';
import { oauthTokensPresent } from '../mcp/oauth.js';
import { listMcpServers, serverHost } from '../mcp/registry.js';

/** An MCP server, as the app shows it. Never its full URL or key: a URL can contain a secret. */
export interface Connection {
  name: string;
  host: string;
  purpose: string | null;
  /** `on` means Sunny uses it, not that it answered just now. */
  status: 'on' | 'off' | 'needs_sign_in';
  /** What it offered when Sunny last checked. Null if Sunny never has. */
  tools: { name: string; description: string }[] | null;
}

/** The MCP servers this person's Sunny has: owners share one set, a member's are theirs alone. */
export function connectionsFor(config: SunnyConfig, account: Account): Connection[] {
  const { runtimeDir } = configFor(config, account);
  return listMcpServers(runtimeDir).map((s) => ({
    name: s.name,
    host: serverHost(s.url),
    purpose: s.purpose ?? null,
    status: !s.enabled
      ? 'off'
      : s.auth?.kind === 'oauth' && !oauthTokensPresent(runtimeDir, s.name)
        ? 'needs_sign_in'
        : 'on',
    tools: s.probe?.tools.map(({ name, description }) => ({ name, description })) ?? null,
  }));
}
