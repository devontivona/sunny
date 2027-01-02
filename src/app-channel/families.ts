import type { Account } from '../accounts/directory.js';
import {
  answerInvite,
  appsFor,
  cancelInvite,
  createFamily,
  describeMe,
  FamilyError,
  invite,
  leaveFamily,
  publicId,
  renameFamily,
  setFavorite,
  shareApp,
} from '../families/index.js';
import { announceInvite } from '../families/relay.js';
import { readJson } from '../net/jsonBody.js';
import type { Runtime } from '../runtime.js';
import { identityToken } from './identity.js';

/**
 * The app's families API: who you are, your families and invites, and which apps are shared. Null
 * for a route that isn't one of these. Anyone else's family, invite or app answers as if it didn't
 * exist.
 */
export async function familyRoute(
  route: string,
  req: Request,
  rt: Pick<Runtime, 'db' | 'config' | 'gateway' | 'store'>,
  account: Account,
  secret: string,
  publicUrl?: string,
): Promise<Response | object | null> {
  if (route === 'GET me')
    return {
      ...(await describeMe(rt, account, secret)),
      // Their own, for their profile. An identity can also be an email address.
      phone: account.identities.find((i) => /^\+\d+$/.test(i)) ?? null,
      timezone: account.timezone,
    };
  // Their notes are Sunny's own, so they stay here.
  if (route === 'GET apps')
    return {
      apps: (await appsFor(rt, account)).map(({ app, familyIds, owner, favorite }) => ({
        id: app.id,
        name: app.name,
        description: app.description,
        url: app.url,
        emoji: app.emoji,
        familyIds,
        favorite,
        ...(owner ? { owner: { id: publicId(owner.id, secret), name: owner.name } } : {}),
      })),
    };

  const [, what, id = '', act = ''] =
    /^POST (families|invites|apps)(?:\/([\w-]{1,64}))?(?:\/(invites|leave|share|cancel|favorite|identity))?$/.exec(
      route,
    ) ?? [];
  if (!what) return null;
  const json = (await readJson(req)) as Record<string, unknown> | null;
  const body = json && typeof json === 'object' ? json : {};
  try {
    switch (`${what}${id && '/:id'}${act && `/${act}`}`) {
      case 'families':
        return { family: await createFamily(rt, account, body.name) };
      case 'families/:id':
        await renameFamily(rt, account, id, body.name);
        return { ok: true };
      case 'families/:id/invites': {
        const { tell, familyName } = await invite(rt, account, id, body.phone, 'app');
        // Not awaited: taking longer for a number with an account would give that away.
        if (tell) void announceInvite(rt, account, tell, familyName);
        return { ok: true };
      }
      case 'families/:id/leave':
        await leaveFamily(rt, account, id);
        return { ok: true };
      case 'invites/:id':
        if (typeof body.accept !== 'boolean')
          throw new FamilyError(400, 'Say whether to accept it.');
        await answerInvite(rt, account, id, body.accept);
        return { ok: true };
      case 'invites/:id/cancel':
        await cancelInvite(rt, account, id);
        return { ok: true };
      case 'apps/:id/share':
        if (typeof body.familyId !== 'string' || typeof body.shared !== 'boolean')
          throw new FamilyError(400, 'Say which family, and whether to share.');
        await shareApp(rt, account, id, body.familyId, body.shared);
        return { ok: true };
      case 'apps/:id/favorite':
        if (typeof body.favorite !== 'boolean')
          throw new FamilyError(400, 'Say whether it’s a favorite.');
        await setFavorite(rt, account, id, body.favorite);
        return { ok: true };
      // Who is opening it, for that app alone.
      case 'apps/:id/identity': {
        const seen = (await appsFor(rt, account)).find((a) => a.app.id === id);
        if (!seen) throw new FamilyError(404, 'That app isn’t on your list.');
        if (!publicUrl) return Response.json({ error: 'not configured' }, { status: 503 });
        const { runtimeDir } = rt.config;
        const issuer = new URL(publicUrl).origin;
        return { token: identityToken({ runtimeDir, secret, issuer }, account, seen.app.url) };
      }
      default:
        return null;
    }
  } catch (err) {
    if (err instanceof FamilyError)
      return Response.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
