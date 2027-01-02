import { guard } from '../src/net/guard.js';

/**
 * Put the guard in front of everything. A file in `server/middleware` would run after Nitro's static
 * files, so it could neither refuse a request for one nor add a header to it.
 */
export default (app: { fetch: (req: Request) => Response | Promise<Response> }): void => {
  const next = app.fetch;
  app.fetch = (req) => guard(req, next);
};
