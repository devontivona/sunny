import { logger } from './logger.js';

const log = logger('shutdown');

/** After the queue has stopped, time for a request already in progress to finish. */
const SETTLE_MS = 1_000;
/** Exit by now whatever happens. The queue and web server each allow themselves 5 seconds. */
const DEADLINE_MS = 20_000;
/** Longest to spend sending buffered traces. */
const FLUSH_MS = 2_000;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface ShutdownDeps {
  /** Send anything buffered before exiting. */
  flush: () => Promise<void>;
  /** The process to watch and end; injectable for tests. */
  proc?: Pick<NodeJS.Process, 'on' | 'exit'>;
}

/**
 * Make SIGTERM/SIGINT actually end the process.
 *
 * Two libraries handle those signals and neither exits. The job queue (graphile-worker) stops
 * its workers, then signals the process AGAIN, expecting the default action to end it. The web
 * server (srvx) keeps its own listener registered, which cancels that default action, and only
 * closes the server. Our timers and database pools then kept the process alive until systemd
 * killed it 90 seconds later.
 *
 * So: the first signal starts their cleanup and a deadline; the second means the queue is done
 * (or someone pressed Ctrl+C twice), and we exit.
 */
export function exitAfterShutdownSignal({ flush, proc = process }: ShutdownDeps): void {
  let signalled = false;
  let exiting = false;

  const exit = async (reason: string): Promise<void> => {
    if (exiting) return;
    exiting = true;
    await Promise.race([flush().catch(() => {}), wait(FLUSH_MS)]);
    log.info('exiting', { reason });
    proc.exit(0);
  };

  const onSignal = (): void => {
    if (signalled) {
      setTimeout(() => void exit('cleanup finished'), SETTLE_MS);
      return;
    }
    signalled = true;
    setTimeout(() => void exit('cleanup took too long'), DEADLINE_MS);
  };
  proc.on('SIGTERM', onSignal);
  proc.on('SIGINT', onSignal);
}
