import { execWebFetch } from '../src/agent/tools/web.js';
import type { EvalCase, ToolCallRecord } from './types.js';

/** What a stubbed tool answers when the case has nothing to say about it. */
function usual(tool: string, input: unknown): string {
  const { command = '' } = (input ?? {}) as { command?: string };
  if (tool === 'bash')
    return /^(?:TZ=\S+ )?date\b/.test(command)
      ? `exit: 0\n${new Date().toString()}`
      : 'ERROR: the shell is not answering on this host right now. Nothing was run.';
  if (tool === 'file_read') return 'ERROR: no such file';
  if (tool === 'view_image') return 'no such file';
  if (tool === 'web_search') return 'No results. Try other words.';
  if (tool === 'credential_manage' || tool === 'mcp_manage') return '(none)';
  return 'OK';
}

/**
 * Stands in for every tool that reaches outside (`hostToolOverride`), so that nothing a model
 * decides in an eval happens on the machine running it. Each call is recorded.
 */
export function stubbedHost(
  setup: EvalCase['setup'],
  calls: ToolCallRecord[],
): (tool: string, input: unknown) => Promise<string> {
  const pages = Object.entries(setup?.pages ?? {});
  const page = (url: string) =>
    pages.find(([at]) => url.replace(/\/$/, '') === at.replace(/\/$/, ''))?.[1];
  return async (tool, input) => {
    calls.push({ name: tool, input });
    const said = setup?.host?.(tool, input);
    if (said !== undefined) return said;
    if (tool === 'web_fetch')
      // The real tool, so that a page reads as it would.
      return execWebFetch(
        {
          fetchPublic: async (url) => ({
            url: String(url),
            status: page(String(url)) === undefined ? 404 : 200,
            contentType: 'text/html',
            body: Buffer.from(page(String(url)) ?? ''),
            truncated: false,
          }),
          fetchApi: async () => new Response('', { status: 503 }),
          firecrawlKey: async () => {
            throw new Error('not in evals');
          },
        },
        input as { url: string },
      );
    const { command = '' } = (input ?? {}) as { command?: string };
    const read = tool === 'bash' && pages.find(([at]) => command.includes(at));
    return read ? `exit: 0\n${read[1]}` : usual(tool, input);
  };
}
