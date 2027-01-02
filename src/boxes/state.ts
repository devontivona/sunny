import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { z } from 'zod';

/**
 * What `sunny-boxes` remembers: one JSON file, replaced whole. It has no database access by design,
 * and there are few enough friends for this.
 */

const DAY_MS = 24 * 60 * 60_000;

const appSchema = z.object({
  id: z.string(),
  account: z.string(),
  name: z.string(),
  /** Two ports on this machine, one per copy, so that a new version can start beside the old. */
  ports: z.tuple([z.number(), z.number()]),
  /** Which publish is live; its parity picks the port. 0 = never went live. */
  release: z.number(),
  start: z.string().nullable(),
  createdAt: z.string(),
  publishedAt: z.string(),
  usedAt: z.string().nullable(),
  /** Gone for visitors; its sandbox is still being deleted. */
  removed: z.boolean(),
});

const workshopSchema = z.object({
  createdAt: z.string(),
  usedAt: z.string().nullable(),
  removed: z.boolean(),
});

const stateSchema = z.object({
  version: z.literal(1),
  apps: z.record(z.string(), appSchema),
  workshops: z.record(z.string(), workshopSchema),
  /** Names nobody else may take until then. */
  held: z.record(z.string(), z.object({ account: z.string(), until: z.string() })),
  /** Hashes of erased accounts, so that a turn still running can't bring one back. */
  erased: z.array(z.string()),
  lastBackupAt: z.string().nullable(),
  limits: z.array(z.object({ at: z.string(), account: z.string().nullable(), what: z.string() })),
});

export type AppRecord = z.infer<typeof appSchema>;
type State = z.infer<typeof stateSchema>;

export const hashAccount = (account: string): string =>
  createHash('sha256').update(account).digest('hex').slice(0, 24);

export const workshopBox = (account: string): string => `w-${hashAccount(account)}`;
export const appBox = (app: { id: string }): string => `a-${app.id}`;
export const newAppId = (): string => randomBytes(6).toString('hex');

export class Store {
  readonly data: State;

  constructor(private readonly file: string) {
    // A file we can't read stops the service: starting empty would orphan everyone's apps.
    this.data = existsSync(file)
      ? stateSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
      : {
          version: 1,
          apps: {},
          workshops: {},
          held: {},
          erased: [],
          lastBackupAt: null,
          limits: [],
        };
  }

  save(): void {
    const next = `${this.file}.next`;
    const fd = openSync(next, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(this.data, null, 1));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(next, this.file);
  }

  /** Those that are live, or being published for the first time. */
  apps(account?: string): AppRecord[] {
    return Object.values(this.data.apps).filter(
      (a) => !a.removed && (account === undefined || a.account === account),
    );
  }

  appNamed(name: string): AppRecord | undefined {
    return this.apps().find((a) => a.name === name);
  }

  hold(name: string, account: string, now: Date, days: number): void {
    this.data.held[name] = {
      account,
      until: new Date(now.getTime() + days * DAY_MS).toISOString(),
    };
  }

  isErased(account: string): boolean {
    return this.data.erased.includes(hashAccount(account));
  }

  hitLimit(account: string | null, what: string, now = new Date()): void {
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    this.data.limits = this.data.limits.filter((l) => l.at > since).slice(-499);
    this.data.limits.push({ at: now.toISOString(), account, what });
    this.save();
  }
}
