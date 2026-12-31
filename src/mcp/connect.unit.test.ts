import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '../../tests/factories.js';
import { connectMcp } from './connect.js';

const { createMCPClient } = vi.hoisted(() => ({ createMCPClient: vi.fn() }));
vi.mock('@ai-sdk/mcp', async (original) => ({ ...(await original<object>()), createMCPClient }));

describe('connecting twice at once', () => {
  beforeEach(() => createMCPClient.mockReset());
  const { runtimeDir } = makeConfig();
  const entry = { url: 'https://x.example/mcp', transport: 'http' as const, enabled: true };
  const oauth = { ...entry, auth: { kind: 'oauth' as const } };

  it('takes turns on an OAuth server, even after a failure', async () => {
    let open = 0;
    let most = 0;
    createMCPClient.mockImplementation(async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 5));
      open--;
      if (createMCPClient.mock.calls.length === 1) throw new Error('first fails');
      return {};
    });
    const all = await Promise.allSettled(
      [1, 2, 3].map(() => connectMcp('craft', oauth, { runtimeDir })),
    );
    expect(all.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(most).toBe(1);
  });

  it('does not hold up servers without OAuth', async () => {
    let done!: () => void;
    createMCPClient
      .mockImplementationOnce(() => new Promise((r) => (done = () => r({}))))
      .mockResolvedValueOnce({});
    const slow = connectMcp('ha', entry, { runtimeDir });
    await connectMcp('ha', entry, { runtimeDir });
    done();
    await slow;
  });
});
