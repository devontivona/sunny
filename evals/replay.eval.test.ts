import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { start } from 'workflow/api';
import { expect, it } from 'vitest';
import { messages, threadCompactions } from '../src/db/schema.js';
import { ConversationStore } from '../src/gateway/store.js';
import { ConfigSchema } from '../src/config/index.js';
import { initMemory } from '../src/memory/index.js';
import { createTestDb } from '../tests/db.js';
import { FakeGateway } from '../tests/fakes/gateway.js';
import { runConversation } from '../workflows/conversation.js';

/**
 * Replay REAL turns against the current code and record what the person would have received.
 * Paid (real model), so on demand only:
 *
 *   REPLAY_FILE=cases.json REPLAY_OUT=out.json EVAL_SPEECH_MODE=direct \
 *     npx vitest run --config vitest.eval.config.ts evals/replay.eval.test.ts
 *
 * SAFE BY CONSTRUCTION: messages go to a fake gateway, memory and skills are temp copies, the
 * registry/credential files are not copied, and bash + file writes are stubbed. Stubbed tools
 * answer with the outputs the original turn recorded, in order.
 *
 * This repo is public: keep case files (real conversations) OUTSIDE it.
 */
interface ReplayCase {
  id: string;
  reps: number;
  threadId: string;
  compaction: { boundaryCreatedAt: string; boundaryMessageId: string; summary: string } | null;
  /** The rows up to and including the message under test (the last one). */
  rows: Array<Record<string, unknown> & { createdAt: string; timestamp: string }>;
  outputs: string[];
}

const RUNTIME_KEY = Symbol.for('sunny.runtime');
const g = globalThis as Record<symbol, unknown>;

it.skipIf(!process.env.REPLAY_FILE)('replay', async () => {
  const cases = JSON.parse(readFileSync(process.env.REPLAY_FILE!, 'utf8')) as ReplayCase[];
  const speechMode = (process.env.EVAL_SPEECH_MODE || 'direct') as 'direct' | 'narrated';
  const home = join(homedir(), '.sunny');
  const results: unknown[] = [];
  for (const c of cases) {
    for (let rep = 1; rep <= c.reps; rep++) {
      const runtimeDir = mkdtempSync(join(tmpdir(), 'sunny-replay-'));
      for (const dir of ['state/memory', 'skills']) {
        mkdirSync(dirname(join(runtimeDir, dir)), { recursive: true });
        if (existsSync(join(home, dir))) {
          cpSync(join(home, dir), join(runtimeDir, dir), {
            recursive: true,
            filter: (p) => !p.endsWith('.git'),
          });
        }
      }
      const live = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as object;
      const config = { ...ConfigSchema.parse({ ...live, speechMode }), runtimeDir };
      await initMemory(config);

      const tdb = await createTestDb();
      const date = (v: unknown) => new Date(v as string);
      await tdb.db.insert(messages).values(
        c.rows.map((r, i) => ({
          ...r,
          createdAt: date(r.createdAt),
          timestamp: date(r.timestamp),
          processedAt: i === c.rows.length - 1 ? null : date(r.createdAt),
        })) as unknown as (typeof messages.$inferInsert)[],
      );
      if (c.compaction) {
        await tdb.db.insert(threadCompactions).values({
          ...c.compaction,
          threadId: c.threadId,
          boundaryCreatedAt: date(c.compaction.boundaryCreatedAt),
        });
      }

      const gateway = new FakeGateway();
      const began = Date.now();
      const events: Array<{ at: number; kind: 'sent' | 'tool'; text: string }> = [];
      const log = (kind: 'sent' | 'tool', text: string) =>
        events.push({ at: Date.now() - began, kind, text });
      const send = gateway.send.bind(gateway);
      gateway.send = async (...args) => {
        log('sent', args[1].text);
        return send(...args);
      };
      const outputs = [...c.outputs];
      g[RUNTIME_KEY] = Promise.resolve({
        config,
        gateway,
        store: new ConversationStore(tdb.db, config.recentWindowSize),
        db: tdb.db,
        hostToolOverride: (tool: string, args: unknown) => {
          log('tool', `${tool} ${JSON.stringify(args).slice(0, 300)}`);
          return (outputs.length > 1 ? outputs.shift() : outputs[0]) ?? 'exit: 0';
        },
      });
      let error: string | undefined;
      try {
        const run = await start(runConversation, [{ threadId: c.threadId }]);
        await Promise.race([
          run.returnValue,
          new Promise((_, no) => setTimeout(() => no(new Error('timeout 150s')), 150_000)),
        ]);
      } catch (err) {
        error = String(err);
      }
      const row = (await new ConversationStore(tdb.db, 5).recentWindow(c.threadId)).at(-1);
      results.push({
        id: c.id,
        rep,
        speechMode,
        ask: c.rows.at(-1)!.text,
        ms: Date.now() - began,
        error,
        events,
        payload: row?.role === 'assistant' ? row.payload : null,
      });
      writeFileSync(process.env.REPLAY_OUT!, JSON.stringify(results));
    }
  }
  expect(results.length).toBeGreaterThan(0);
});
