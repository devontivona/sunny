import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { boxesDir, boxesSocket } from './client.js';
import { runtimeDir } from '../config/index.js';
import { logger } from '../logger.js';
import { createProxy } from './proxy.js';
import { serveApi } from './server.js';
import { Boxes } from './service.js';

/** The `sunny-boxes` process: `npm run boxes`, or the systemd unit from `scripts/setup-boxes-service.sh`. */

const log = logger('boxes');

/** All it needs to know. Anything else it was started with is forgotten, so that a secret can't come
 *  along by accident and be handed to a sandbox's process. */
const KEEP_ENV =
  /^(PATH|HOME|USER|LOGNAME|LANG|LC_\w+|TZ|TMPDIR|XDG_RUNTIME_DIR|NODE_ENV|SUNNY_HOME|MSB_HOME|SUNNY_BOXES_\w+)$/;

async function main(): Promise<void> {
  for (const name of Object.keys(process.env)) if (!KEEP_ENV.test(name)) delete process.env[name];
  const home = runtimeDir();
  const dir = boxesDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  process.env.MSB_HOME ??= join(dir, 'msb');
  const vmDir = process.env.MSB_HOME;
  mkdirSync(vmDir, { recursive: true, mode: 0o700 });

  const port = Number(process.env.SUNNY_BOXES_PORT ?? 8790);
  const domain = process.env.SUNNY_BOXES_DOMAIN ?? 'snny.ai';
  const { microsandboxHost } = await import('./vm.js'); // reads MSB_HOME
  const host = microsandboxHost();
  const problem = host.problem();
  if (problem) log.warn(problem);
  const boxes = new Boxes(host, {
    dir,
    vmDir,
    domain,
    firstPort: process.env.SUNNY_BOXES_FIRST_PORT
      ? Number(process.env.SUNNY_BOXES_FIRST_PORT)
      : undefined,
  });

  // The socket first: it is what stops a second copy from touching the sandboxes.
  const api = await serveApi(boxes, boxesSocket(home));
  await boxes.start();
  const sites = createProxy({ domain, find: (name) => boxes.site(name) });
  await new Promise<void>((resolve, reject) => {
    sites.once('error', reject);
    sites.listen(port, '127.0.0.1', resolve);
  });
  log.info('ready', { port, domain, dir });

  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    log.info('stopping');
    sites.close();
    sites.closeAllConnections();
    api.close();
    setTimeout(() => process.exit(1), 50_000).unref();
    boxes.close().then(
      () => process.exit(0),
      (err: unknown) => {
        log.error('did not stop cleanly', { error: String(err) });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
}

process.on('unhandledRejection', (err) => log.error('unhandled', { error: String(err) }));
main().catch((err: unknown) => {
  log.error('could not start', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
