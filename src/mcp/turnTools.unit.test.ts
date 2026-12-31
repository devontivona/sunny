import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '../../tests/factories.js';
import northSchemas from './fixtures/northToolSchemas.json' with { type: 'json' };
import { registerMcpServer, setMcpEnabled } from './registry.js';
import { sanitizeToolSchema } from './toolSchema.js';
import { execMcpManage } from '../agent/tools/mcpManage.js';
import { discoverMcpToolDefs, warmMcpTools } from './turnTools.js';

const { listTools } = vi.hoisted(() => ({ listTools: vi.fn() }));
vi.mock('./connect.js', () => ({
  connectMcp: async () => ({ listTools, close: async () => undefined }),
}));

/** What `@ai-sdk/workflow` does with every tool inside its model step. */
const compileLikeSdk = (schemas: object[]) => {
  const ajv = new Ajv();
  return schemas.map((s) => ajv.compile(s));
};

describe('sanitizeToolSchema', () => {
  it('makes the captured north schemas compile (they killed every turn)', () => {
    const raw = Object.values(northSchemas);
    expect(() => compileLikeSdk(raw)).toThrow(/unknown format "uuid"/);
    expect(() => compileLikeSdk(raw.map((s) => sanitizeToolSchema(s)))).not.toThrow();
  });

  it('keeps the format as a description hint and drops the dialect marker', () => {
    expect(
      sanitizeToolSchema({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          at: { type: 'string', format: 'date-time', description: 'When' },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string', description: '(format: uuid)' },
        at: { type: 'string', description: 'When (format: date-time)' },
      },
    });
  });

  it('leaves properties NAMED like keywords, and literal data, alone', () => {
    const schema = {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['png', 'jpg'] },
        default: { type: 'object', default: { format: 'png' } },
      },
      required: ['format'],
    };
    expect(sanitizeToolSchema(schema)).toEqual(schema);
  });
});

describe('discoverMcpToolDefs', () => {
  beforeEach(() => listTools.mockReset());

  it('omits only the tool whose schema still cannot compile', async () => {
    const config = makeConfig();
    await registerMcpServer(config.runtimeDir, 'north', { url: 'https://north.example/mcp' });
    await setMcpEnabled(config.runtimeDir, 'north', true);
    listTools.mockResolvedValue({
      tools: [
        { name: 'broken', inputSchema: { type: 'object', bogusKeyword: true } },
        { name: 'search_library', inputSchema: northSchemas.search_library },
      ],
    });

    const defs = await discoverMcpToolDefs(config, undefined, () => undefined);

    expect(defs.map((d) => d.name)).toEqual(['search_library']);
    expect(() => compileLikeSdk(defs.map((d) => d.inputSchema))).not.toThrow();
  });
});

describe('remembering tools between turns', () => {
  const tools = (...names: string[]) => ({
    tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })),
  });
  const setup = async (...servers: string[]) => {
    const config = makeConfig();
    for (const s of servers) {
      await registerMcpServer(config.runtimeDir, s, { url: `https://${s}.example/mcp` });
      await setMcpEnabled(config.runtimeDir, s, true);
    }
    const notify = vi.fn();
    const turn = async () =>
      (await discoverMcpToolDefs(config, undefined, notify)).map((d) => d.name);
    return { config, notify, turn };
  };
  const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

  beforeEach(() => {
    listTools.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => vi.useRealTimers());

  it('asks the server once, including across the startup load', async () => {
    const { config, turn } = await setup('one');
    listTools.mockResolvedValue(tools('a'));
    await warmMcpTools(config, undefined);
    expect(await turn()).toEqual(['a']);
    expect(await turn()).toEqual(['a']);
    expect(listTools).toHaveBeenCalledTimes(1);
  });

  it('answers from an old list without waiting, then has the new one', async () => {
    const { turn } = await setup('one');
    listTools.mockResolvedValueOnce(tools('old'));
    await turn();
    later(6);
    let answer!: (v: unknown) => void;
    listTools.mockReturnValueOnce(new Promise((r) => (answer = r)));
    expect(await turn()).toEqual(['old']); // the refresh is still hanging
    expect(await turn()).toEqual(['old']);
    answer(tools('new'));
    await vi.waitFor(async () => expect(await turn()).toEqual(['new']));
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  it('reports an outage on the turn after a refresh fails', async () => {
    const { turn, notify } = await setup('one');
    listTools.mockResolvedValueOnce(tools('a'));
    await turn();
    later(6);
    listTools.mockRejectedValue(new Error('down'));
    expect(await turn()).toEqual(['a']);
    expect(notify).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await turn()).toEqual([]));
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('starts fresh when a server is managed, changed or listed nothing', async () => {
    const { config, turn } = await setup('one');
    listTools.mockResolvedValueOnce(tools());
    expect(await turn()).toEqual([]);
    listTools.mockResolvedValueOnce(tools('a'));
    expect(await turn()).toEqual(['a']);
    await execMcpManage(config, undefined, {}, { action: 'enable', name: 'one' });
    listTools.mockResolvedValueOnce(tools('b'));
    expect(await turn()).toEqual(['b']);
    await registerMcpServer(config.runtimeDir, 'one', { url: 'https://moved.example/mcp' });
    listTools.mockResolvedValueOnce(tools('c'));
    expect(await turn()).toEqual(['c']);
    await execMcpManage(config, undefined, {}, { action: 'disable', name: 'one' });
    expect(await turn()).toEqual([]);
  });

  it('keeps registry order when a later server answers first', async () => {
    const { turn } = await setup('alpha', 'beta');
    listTools
      .mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(tools('a')), 20)))
      .mockResolvedValueOnce(tools('b'));
    expect(await turn()).toEqual(['a', 'b']);
  });
});
