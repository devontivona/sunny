import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { SunnyConfig } from '../config/index.js';

/**
 * The `sunny` CLI (context-lifecycle): the generic, repo-owned self-interaction surface —
 * capabilities that operate on Sunny's own state ship as tested subcommands here,
 * documented by skills and invoked over bash (`cd <repo> && npx tsx src/cli/index.ts …`),
 * instead of minting new native tools. This entry is a THIN parser: subcommand logic
 * lives in importable, integration-tested modules (`dream.ts`); constraint — anything a
 * readonly (bash-less) run needs must stay a native tool.
 *
 * Bootstraps like the runtime: the repo `.env` supplies `DATABASE_URL`, `loadConfig()`
 * supplies the knobs. Failures exit non-zero with a message written for a MODEL to read
 * and act on.
 */

const USAGE = `usage: sunny <command>

commands (dream and memory lint work for a single account: add --account <id>, e.g. owner):
  memory lint                          print the INDEX<->topics consistency report (detection
                                       only — fix findings via memory_write, re-run until clean)
  memory sort --list <file> --base <commit> [--dry-run]
                                       once, by hand, with Sunny stopped: move memory to one set
                                       per account, from a list approved against that commit of
                                       state/. Backs state/ up first
  memory unsort                        undo that, with Sunny stopped
  dream digest                         print everything since the last dream watermark
  dream compact --thread <threadId> --boundary <messageId> (--summary <text> | --summary-file <path>)
                                       write one thread's compaction summary (validated)
  dream advance --thread <threadId> --message <messageId>
                                       advance the account's dream watermark to that row
  spend report                         print the last 24 hours of model spending, ready to send
  boxes status|stop|take-down|delete|backup|restore
                                       friends' sandboxes and apps (boxes help says more)
`;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Needs no database: config.json says who the owners are, and it may run before the first start. */
async function sortCommand(
  config: SunnyConfig,
  command: 'sort' | 'unsort',
  args: string[],
): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      list: { type: 'string' },
      base: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  });
  const dryRun = values['dry-run'] ?? false;
  if (!dryRun && config.runtimeDir === join(homedir(), '.sunny')) {
    const { stdout } = spawnSync('systemctl', ['--user', 'is-active', 'sunny.service'], {
      encoding: 'utf8',
    });
    if (!/^(inactive|failed)/.test(stdout ?? ''))
      fail(`stop Sunny first: sunny.service is ${stdout?.trim() || 'in an unknown state'}.`);
  }
  const cutover = await import('../memory/cutover.js');
  if (command === 'unsort') {
    const { removed, backup } = await cutover.undoCutover(config);
    process.stdout.write(`Undone: ${removed} files. What they held is in ${backup}\n`);
    return;
  }
  if (!values.list || !values.base) fail(USAGE);
  const list = JSON.parse(readFileSync(values.list, 'utf8')) as Parameters<
    typeof cutover.runCutover
  >[1];
  const result = await cutover.runCutover(config, list, values.base, { dryRun });
  process.stdout.write(`${cutover.cutoverSummary(result)}\n`);
}

/** Talks to the running `sunny-boxes`. The database only adds people's names, so it may be missing. */
async function boxesCommand(config: SunnyConfig, args: string[]): Promise<void> {
  const { runBoxes, BoxesUsageError } = await import('./boxes.js');
  const { createBoxesClient, BoxesError } = await import('../boxes/client.js');
  let people: { id: string; name: string }[] = [];
  if (process.env.DATABASE_URL) {
    const { createDb } = await import('../db/client.js');
    const { refreshAccounts } = await import('../accounts/index.js');
    const { db, pool } = createDb(process.env.DATABASE_URL);
    try {
      people = (await refreshAccounts(db, config))
        .all()
        .map(({ id, name }) => ({ id, name: name ?? id }));
    } catch {
      // ids will do
    } finally {
      await pool.end().catch(() => {});
    }
  }
  try {
    process.stdout.write(`${await runBoxes(createBoxesClient(config.runtimeDir), people, args)}\n`);
  } catch (err) {
    if (err instanceof BoxesUsageError || err instanceof BoxesError) fail(err.message);
    throw err;
  }
}

async function main(): Promise<void> {
  // Env bootstrap: the repo root's .env (two levels up from src/cli/), exactly what the
  // runtime reads for DATABASE_URL. Already-set env vars win over the file.
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const envFile = join(repoRoot, '.env');
  if (existsSync(envFile)) {
    try {
      process.loadEnvFile(envFile);
    } catch {
      /* malformed .env — fall through to the explicit check below */
    }
  }
  const [group, command, ...rest] = process.argv.slice(2);
  if (!group || !command) fail(USAGE);

  const { loadConfig } = await import('../config/index.js');
  const config = loadConfig();

  if (group === 'memory' && (command === 'sort' || command === 'unsort')) {
    await sortCommand(config, command, rest);
    return;
  }

  if (group === 'boxes') {
    await boxesCommand(config, [command, ...rest]);
    return;
  }

  const spend = group === 'spend' && command === 'report';
  if (group !== 'dream' && group !== 'memory' && !spend) fail(USAGE);
  if (!process.env.DATABASE_URL) fail('DATABASE_URL is not set (and no repo .env supplied it).');
  const { values: options } = parseArgs({
    args: rest,
    strict: false,
    options: { account: { type: 'string' } },
  });
  const { createDb } = await import('../db/client.js');
  const { refreshAccounts } = await import('../accounts/index.js');

  if (spend) {
    const { spendReport } = await import('../spend/report.js');
    const { db, pool } = createDb(process.env.DATABASE_URL);
    try {
      await refreshAccounts(db, config); // so members have names
      process.stdout.write(`${await spendReport(db, config)}\n`);
    } finally {
      await pool.end().catch(() => {});
    }
    return;
  }

  const dream = await import('./dream.js');
  const { db, pool } = createDb(process.env.DATABASE_URL);

  try {
    const people = await refreshAccounts(db, config);
    const account = people.byId(options.account as string | undefined);
    if (!account)
      fail(
        `say whose with --account: ${people
          .all()
          .map((a) => `${a.id} (${a.name})`)
          .join(', ')}`,
      );
    if (group === 'memory') {
      if (command !== 'lint') fail(USAGE);
      const memory = await import('./memory.js');
      process.stdout.write(`${memory.lint(config, { kind: 'account', account })}\n`);
      return;
    }
    switch (command) {
      case 'digest': {
        process.stdout.write(`${await dream.digest(db, config, account)}\n`);
        break;
      }
      case 'compact': {
        const { values } = parseArgs({
          args: rest,
          options: {
            account: { type: 'string' },
            thread: { type: 'string' },
            boundary: { type: 'string' },
            summary: { type: 'string' },
            'summary-file': { type: 'string' },
          },
        });
        if (!values.thread || !values.boundary) {
          fail(
            'dream compact needs --thread <threadId> and --boundary <messageId> (an [id:…] from the digest).',
          );
        }
        let summary = values.summary ?? '';
        if (values['summary-file']) {
          if (!existsSync(values['summary-file'])) {
            fail(`--summary-file ${values['summary-file']} does not exist.`);
          }
          summary = readFileSync(values['summary-file'], 'utf8');
        }
        if (!summary.trim()) {
          fail('dream compact needs the summary text: --summary <text> or --summary-file <path>.');
        }
        process.stdout.write(
          `${await dream.compact(db, config, account, {
            threadId: values.thread,
            boundaryMessageId: values.boundary,
            summary,
          })}\n`,
        );
        break;
      }
      case 'advance': {
        const { values } = parseArgs({
          args: rest,
          options: {
            account: { type: 'string' },
            thread: { type: 'string' },
            message: { type: 'string' },
          },
        });
        if (!values.thread || !values.message) {
          fail(
            'dream advance needs --thread <threadId> and --message <messageId> (use the exact command the digest printed).',
          );
        }
        process.stdout.write(
          `${await dream.advance(db, account, { threadId: values.thread, messageId: values.message })}\n`,
        );
        break;
      }
      default:
        fail(USAGE);
    }
  } catch (err) {
    if (err instanceof dream.CliError) fail(err.message);
    throw err;
  } finally {
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  fail(`unexpected error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
});
