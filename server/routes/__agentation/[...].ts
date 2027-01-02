import { defineEventHandler, getRequestURL, proxyRequest } from 'nitro/h3';
import { findSession } from '../../../src/dashboard/auth/cookies.js';
import { AuthStore } from '../../../src/dashboard/auth/store.js';
import { loadDashboardConfig } from '../../../src/dashboard/config.js';
import { isSameOrigin } from '../../../src/net/guard.js';
import { getRuntime } from '../../../src/runtime.js';

/**
 * Same-origin proxy for the Agentation annotation toolbar, which only dev builds of the dashboard
 * show (app/main.tsx).
 *
 * The toolbar syncs to a base `endpoint`, calling `${endpoint}/health`, `${endpoint}/sessions`, etc.
 * The Agentation server runs on the home box at localhost:4747, which a REMOTE browser viewing the
 * tunnel can't reach. Pointing the toolbar at `<origin>/__agentation` routes its requests here
 * (same-origin, no CORS), and we forward them, so annotations placed over the tunnel reach the MCP
 * server (and thus the agent).
 *
 * This route exists in production too and opens a port on this host, and what is written there is
 * read by a coding agent. So it is only for someone signed in to the dashboard.
 */
export default defineEventHandler(async (event) => {
  const cfg = loadDashboardConfig();
  if (cfg.mode !== 'open') {
    // We can't tell which GETs over there have an effect, so none may come from another page.
    const allowed =
      isSameOrigin(event.req) &&
      (await findSession(event, cfg, new AuthStore((await getRuntime()).db)));
    if (!allowed) return new Response(null, { status: 404 });
  }
  const url = getRequestURL(event);
  const subpath = url.pathname.replace(/^\/__agentation/, '') || '/';
  return proxyRequest(event, `http://127.0.0.1:4747${subpath}${url.search}`);
});
