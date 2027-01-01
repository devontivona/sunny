import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setWorld } from '@workflow/core/runtime';
import { createWorld } from '@workflow/world-postgres';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getRun, start } from 'workflow/api';
import { deleteAccount, finishErasures, type EraseDeps } from '../../src/accounts/erase.js';
import { appThreadId, signUp, type Account } from '../../src/accounts/index.js';
import { scheduleRuns } from '../../src/db/schema.js';
import { createSchedule } from '../../src/scheduler/index.js';
import { runConversation } from '../../workflows/conversation.js';
import { runScheduledJob } from '../../workflows/scheduledJob.js';
import { makeChannelEvent } from '../factories.js';
import {
  setTurnModel,
  setupTestRuntime,
  teardownTestRuntime,
  type TestRuntimeCtx,
} from './harness.js';

/**
 * Deleting an account with the engine production uses: its Postgres tables and its job queue.
 * Only runs when THROWAWAY_POSTGRES_URL names an empty Postgres to fill, whose database must be
 * called "throwaway":
 *
 *   docker run -d --rm --name throwaway -p 127.0.0.1:55490:5432 -e POSTGRES_PASSWORD=throwaway \
 *     -e POSTGRES_DB=throwaway pgvector/pgvector:pg16
 *   THROWAWAY_POSTGRES_URL=postgres://postgres:throwaway@127.0.0.1:55490/throwaway \
 *     npx vitest run --config vitest.workflow.config.ts erasePostgres
 */
const url = process.env.THROWAWAY_POSTGRES_URL;

describe.skipIf(!url)('deleting an account, on real Postgres', () => {
  let ctx: TestRuntimeCtx;
  let deps: EraseDeps;
  let world: ReturnType<typeof createWorld>;
  let server: Server;

  beforeAll(async () => {
    if (new URL(url!).pathname !== '/throwaway') throw new Error('not a throwaway database');
    vi.stubEnv('WORKFLOW_POSTGRES_URL', url!);
    vi.stubEnv('TEST_DATABASE_URL', url!);
    const setup = join(process.cwd(), 'node_modules/@workflow/world-postgres/bin/setup.js');
    execFileSync(process.execPath, [setup], { stdio: 'pipe' });
    ctx = await setupTestRuntime({ speechMode: 'direct' });
    deps = { ...ctx, db: ctx.db.db };

    // The queue hands each step back over HTTP, as it does to the real server.
    const bundle = async (name: string) =>
      (await import(pathToFileURL(join(process.cwd(), '.workflow-vitest', name)).href)) as {
        POST: (req: Request) => Promise<Response>;
      };
    server = createServer((req, res) => {
      void (async () => {
        const body: Buffer[] = [];
        for await (const chunk of req) body.push(chunk as Buffer);
        const { POST } = await bundle(req.url!.endsWith('/flow') ? 'workflows.mjs' : 'steps.mjs');
        const reply = await POST(
          new Request(`http://localhost${req.url}`, {
            method: 'POST',
            headers: req.headers as Record<string, string>,
            body: Buffer.concat(body),
          }),
        );
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.end(await reply.text());
      })().catch((err) => res.writeHead(500).end(String(err)));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    vi.stubEnv('WORKFLOW_LOCAL_BASE_URL', `http://127.0.0.1:${port}`);
    world = createWorld({ connectionString: url!, queueConcurrency: 10 });
    setWorld(world);
    await world.start!();
  });
  afterAll(async () => {
    setWorld(undefined);
    await world?.close?.();
    server?.close();
    if (ctx) await teardownTestRuntime(ctx);
    vi.unstubAllEnvs();
  });

  interface Person {
    account: Account;
    phone: string;
    word: string;
    runs: string[];
  }
  let n = 0;
  async function signUpAs(name: string): Promise<Person> {
    const phone = `+1555${String(Date.now()).slice(-6)}${n++}`;
    const { account } = await signUp(ctx.db.db, ctx.config, { identity: phone, name });
    return { account, phone, word: name.toLowerCase(), runs: [] };
  }

  async function turn(p: Person, model: Parameters<typeof setTurnModel>[0]) {
    const threadId = appThreadId(p.account.id);
    await ctx.store.appendInbound(
      makeChannelEvent({
        channel: 'app',
        threadId,
        senderId: p.account.id,
        isOwner: false,
        text: `${p.word} question`,
      }),
    );
    setTurnModel(model);
    const run = await start(runConversation, [{ threadId }]);
    p.runs.push(run.runId);
    await modelRead(run.runId);
    return run;
  }

  async function job(p: Person, model: Parameters<typeof setTurnModel>[0]) {
    const schedule = await createSchedule(ctx.db.db, {
      kind: 'cron',
      spec: '0 9 * * *',
      prompt: `${p.word} prompt`,
      timezone: 'America/Denver',
      threadId: appThreadId(p.account.id),
      accountId: p.account.id,
    } as Parameters<typeof createSchedule>[1]);
    const [row] = await ctx.db.db
      .insert(scheduleRuns)
      .values({ scheduleId: schedule.id, status: 'running' })
      .returning();
    setTurnModel(model);
    const run = await start(runScheduledJob, [
      {
        scheduleId: schedule.id,
        runId: row!.id,
        accountId: p.account.id,
        prompt: `${p.word} prompt`,
        ownerName: p.account.name!,
        audience: { kind: 'nobody' as const },
      },
    ]);
    p.runs.push(run.runId);
    await modelRead(run.runId);
    return run;
  }

  /** Every run reads the one scripted model as it starts, so the next may only be set after that. */
  const modelRead = (runId: string) =>
    vi.waitFor(
      async () => {
        const { rows } = await ctx.db.db.execute(
          sql`select count(*)::int as n from workflow.workflow_steps where run_id = ${runId} and status = 'completed'`,
        );
        expect(Number(rows[0]!.n)).toBeGreaterThan(0);
      },
      { timeout: 20_000 },
    );

  /** Where in the whole database any of these still appears, in text, binary or a queued job. */
  async function mentions(needles: string[]): Promise<string[]> {
    const { rows: tables } = await ctx.db.db.execute(sql`
      select table_schema as s, table_name as t from information_schema.tables
      where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`);
    const found: string[] = [];
    for (const { s, t } of tables as { s: string; t: string }[]) {
      const { rows } = await ctx.db.db.execute(
        sql`select x::text as row from ${sql.identifier(s)}.${sql.identifier(t)} x`,
      );
      for (const { row } of rows as { row: string }[]) {
        const text = unwrap(row);
        const hit = needles.filter(
          (w) => text.includes(w) || text.includes(Buffer.from(w).toString('hex')),
        );
        if (hit.length) found.push(`${s}.${t}: ${hit.join(', ')}`);
      }
    }
    return [...new Set(found)];
  }
  /** With each base64 value decoded beside it, and those inside it. */
  function unwrap(text: string, depth = 0): string {
    if (depth > 2) return text;
    return (
      text +
      [...text.matchAll(/[A-Za-z0-9+/]{24,}={0,2}/g)]
        .map(([b]) => unwrap(Buffer.from(b, 'base64').toString('utf8'), depth + 1))
        .join('\n')
    );
  }
  const all = (p: Person) => [
    p.account.id,
    appThreadId(p.account.id),
    p.phone,
    p.word,
    p.account.name!,
    ...p.runs,
  ];

  it('leaves nothing of theirs anywhere, and everyone else’s runs finish', async () => {
    const ada = await signUpAs('Adaquartz');
    const bo = await signUpAs('Boquartz');
    const live: Record<string, Awaited<ReturnType<typeof turn>>[]> = {};
    for (const p of [ada, bo]) {
      await (
        await turn(p, [{ type: 'text', text: `${p.word} answer` }])
      ).returnValue;
      await (
        await job(p, [{ type: 'text', text: `${p.word} report` }])
      ).returnValue;
      live[p.word] = [
        // One asleep between steps, one in the middle of a step, and a schedule in a step.
        await turn(p, [
          { type: 'tool-call', toolName: 'wait', input: JSON.stringify({ seconds: 8 }) },
          { type: 'text', text: `${p.word} waited` },
        ]),
        await job(p, [{ type: 'text', text: `${p.word} slow report`, delayMs: 8_000 }]),
      ];
    }
    // A start that never recorded its run: the engine makes the run from the job alone.
    const lost = await world.runs.get(ada.runs[1]!, { resolveData: 'all' });
    const lostId = ada.runs[1]!.slice(0, -4) + 'ZZZZ';
    await world.queue(
      `__wkf_workflow_${lost.workflowName}`,
      {
        runId: lostId,
        runInput: {
          input: lost.input,
          deploymentId: lost.deploymentId,
          workflowName: lost.workflowName,
          specVersion: lost.specVersion,
        },
      } as Parameters<typeof world.queue>[1],
      { delaySeconds: 5 },
    );
    ada.runs.push(lostId);

    const before = await mentions(all(ada));
    for (const table of ['workflow_runs', 'workflow_steps', 'workflow_events', '_private_jobs'])
      expect(before.join()).toContain(table);
    expect(await deleteAccount(deps, ada.account.id)).toBe(true);
    // Too early for the step that is still running, so the account must not be closed yet.
    await finishErasures(deps, 0);
    expect(await mentions([ada.account.id])).not.toEqual([]);

    for (const run of live[bo.word]!) await run.returnValue;
    for (const id of bo.runs) expect(await getRun(id).status).toBe('completed');
    await new Promise((r) => setTimeout(r, 6_000)); // past Ada's step, and past the lost start
    await finishErasures(deps, 0);
    expect(await mentions(all(ada))).toEqual([]);
    const { rows } = await ctx.db.db.execute(sql`select * from graphile_worker._private_jobs`);
    expect(rows).toEqual([]);
    expect(await mentions([bo.word])).not.toEqual([]);
  }, 120_000);
});
