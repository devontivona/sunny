import { z } from 'zod';

/**
 * What Sunny can ask of `sunny-boxes`, over its unix socket. Both ends use this file. An `account` is
 * always an account id that Sunny looked up, never something a person or model typed.
 */

const account = z.string().min(1).max(200);
const path = z.string().min(1).max(4_096);
const appId = z.string().regex(/^[0-9a-f]{12}$/);
const text = z.string().max(20_000_000);

export const REQUESTS = {
  /** Answers with the same text as the host's `bash` tool. */
  exec: z.object({
    account,
    command: z.string().max(1_000_000),
    cwd: path.optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  readFile: z.object({
    account,
    path,
    offset: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    maxBytes: z.number().int().positive().optional(),
  }),
  writeFile: z.object({ account, path, content: text }),
  /** Any bytes at all, such as a photo. Answers with the full path. */
  putFile: z.object({ account, path, base64: z.base64().max(40_000_000) }),
  editFile: z.object({
    account,
    path,
    oldString: text,
    newString: text,
    replaceAll: z.boolean().optional(),
  }),
  readImage: z.object({ account, path }),
  /** Without `appId` it makes a new app, or replaces this account's own app of that name. With one it
   *  replaces that app, and moves it if the name is different. */
  publish: z.object({
    account,
    name: z.string().max(200),
    dir: path,
    start: z.string().max(4_000).optional(),
    appId: appId.optional(),
  }),
  takeDown: z.object({ account, appId }),
  listApps: z.object({ account: account.optional() }),
  status: z.object({}),
  /** Put to sleep a workshop, or an app if `appId` is given. Either wakes when next used. */
  stop: z.object({ account, appId: appId.optional() }),
  /** Delete a workshop and everything in it. The next command gets an empty one. */
  destroyWorkshop: z.object({ account }),
  /** Delete everything an account has here, backups included, and refuse it from now on. Safe to
   *  repeat, and finished by itself if the service stops halfway. */
  destroyAccount: z.object({ account }),
  backup: z.object({}),
  /** Put the newest backup back over a workshop's home, or an app's `/data`. */
  restore: z.object({ account, appId: appId.optional() }),
} as const;

export type Method = keyof typeof REQUESTS;
export type Params<M extends Method> = z.input<(typeof REQUESTS)[M]>;

export interface PublishedApp {
  id: string;
  account: string;
  name: string;
  url: string;
  /** How its server starts, or null for a plain folder of files. */
  start: string | null;
  awake: boolean;
  createdAt: string;
  publishedAt: string;
}

export interface BoxesStatus {
  /** Why sandboxes can't run at the moment, or null. */
  problem: string | null;
  workshops: {
    account: string;
    awake: boolean;
    diskBytes: number;
    lastUsedAt: string | null;
  }[];
  apps: (PublishedApp & { diskBytes: number; lastUsedAt: string | null })[];
  /** All of it: sandboxes, the shared image and backups. */
  diskBytes: number;
  lastBackupAt: string | null;
  /** What ran into a limit in the last 24 hours. */
  limits: { account: string | null; what: string; times: number }[];
}

export interface Results {
  exec: string;
  readFile: string;
  writeFile: string;
  putFile: { path: string };
  editFile: string;
  readImage: { path: string; mediaType: string; base64: string };
  publish: { app: PublishedApp; created: boolean };
  takeDown: null;
  listApps: PublishedApp[];
  status: BoxesStatus;
  stop: null;
  destroyWorkshop: null;
  destroyAccount: null;
  backup: { saved: number; failed: string[] };
  restore: { from: string };
}

/** `refused`: they can do something about it. `busy`: try again soon. `unavailable`: not now. */
export type BoxesErrorCode = 'refused' | 'busy' | 'unavailable';

/** Its message is plain words, ready to hand to the model as it is. */
export class BoxesError extends Error {
  constructor(
    readonly code: BoxesErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BoxesError';
  }
}
