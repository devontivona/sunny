import { Agent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici';

const WORKFLOW_PATH = '/.well-known/workflow/';
const INSTALLED = Symbol.for('sunny.workflowQueueTransport');

/**
 * Lift undici's 5-minute response timeout for the workflow queue's requests to itself.
 *
 * `@workflow/world-postgres` runs each step by POSTing to this same server and waiting for the
 * response, with no timeout override (`world-local` has one). A step longer than 5 minutes
 * therefore "failed" while still running, and the queue ran it again alongside the first, up to
 * three copies at once (2026-12-31, a long mail command). Only this path is relaxed; other
 * requests keep the default.
 */
export function withoutWorkflowTimeouts(base: Dispatcher): Dispatcher {
  return base.compose(
    (dispatch) => (opts, handler) =>
      dispatch(
        String(opts.path).startsWith(WORKFLOW_PATH)
          ? { ...opts, headersTimeout: 0, bodyTimeout: 0 }
          : opts,
        handler,
      ),
  );
}

/** Install once per process, before the workflow world starts. */
export function installWorkflowQueueTransport(): void {
  const g = globalThis as Record<symbol, unknown>;
  if (g[INSTALLED]) return;
  g[INSTALLED] = true;
  setGlobalDispatcher(withoutWorkflowTimeouts(getGlobalDispatcher() ?? new Agent()));
}
