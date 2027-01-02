import { defineEventHandler } from 'nitro/h3';
import { identityKeys } from '../../../src/app-channel/identity.js';
import { getRuntime } from '../../../src/runtime.js';

/** What apps check `window.sunny.getIdentity()` tokens against. Public. */
export default defineEventHandler(async () => {
  const { config } = await getRuntime();
  return Response.json(identityKeys(config.runtimeDir), {
    headers: { 'cache-control': 'public, max-age=300' },
  });
});
