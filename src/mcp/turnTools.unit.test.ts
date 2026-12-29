import { Ajv } from 'ajv';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '../../tests/factories.js';
import northSchemas from './fixtures/northToolSchemas.json' with { type: 'json' };
import { registerMcpServer, setMcpEnabled } from './registry.js';
import { sanitizeToolSchema } from './toolSchema.js';
import { discoverMcpToolDefs } from './turnTools.js';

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
