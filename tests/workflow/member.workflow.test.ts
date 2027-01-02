import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { start } from 'workflow/api';
import { buildTools, runConversation } from '../../workflows/conversation.js';
import { runScheduledJob } from '../../workflows/scheduledJob.js';
import {
  bashStep,
  credentialManageStep,
  fileReadStep,
  grantTools,
  memoryWriteStep,
  recallStep,
  taskListStep,
} from '../../workflows/runShell.js';
import { appThreadId, signUp, type Account } from '../../src/accounts/index.js';
import { authorityNow, HOST_GRANTS, OWNER_AUTHORITY } from '../../src/agent/audience.js';
import { scheduleRuns, schedules } from '../../src/db/schema.js';
import { configFor } from '../../src/accounts/directory.js';
import { listMcpServers, registerMcpServer } from '../../src/mcp/registry.js';
import { memoryPaths } from '../../src/memory/index.js';
import { listSchedules } from '../../src/scheduler/index.js';
import { makeChannelEvent } from '../factories.js';
import {
  capturedPrompts,
  setTurnModel,
  setupTestRuntime,
  teardownTestRuntime,
  type TestRuntimeCtx,
} from './harness.js';

/** What a member's run may do, through the real workflows. */

const KATE = '+17193146820';
const MEMBER_TOOLS = [
  'app_list',
  'app_publish',
  'app_write',
  'bash',
  'cancel_run',
  'family',
  'file_edit',
  'file_read',
  'file_write',
  'list_runs',
  'mcp_manage',
  'memory_write',
  'message',
  'photo_copy',
  'read_topic',
  'recall_expand',
  'recall_history',
  'schedule_create',
  'send_image',
  'send_video',
  'set_name',
  'task_list',
  'task_write',
  'view_image',
  'wait',
  'web_fetch',
  'web_search',
];
const call = (toolName: string, input: object) => ({
  type: 'tool-call' as const,
  toolName,
  input: JSON.stringify(input),
});

describe('a member’s run', () => {
  let ctx: TestRuntimeCtx;
  let ada: Account;
  let threadId: string;
  afterEach(() => teardownTestRuntime(ctx));

  async function setup(): Promise<void> {
    ctx = await setupTestRuntime({
      owner: { name: 'Devon', identities: ['+15551230000'] },
      family: [{ name: 'Kate', identities: [KATE] }],
    });
    const added = await signUp(ctx.db.db, ctx.config, { identity: '+15550000003', name: 'Ada' });
    ada = added.account;
    threadId = appThreadId(ada.id);
  }
  async function turn(...model: Parameters<typeof setTurnModel>[0]): Promise<string[]> {
    await ctx.store.appendInbound(
      makeChannelEvent({
        channel: 'app',
        threadId,
        senderId: ada.id,
        senderName: 'Ada',
        isOwner: false,
      }),
    );
    setTurnModel(model);
    const run = await start(runConversation, [{ threadId }]);
    await run.returnValue;
    expect(await run.status).toBe('completed');
    return capturedPrompts().map((p) => JSON.stringify(p));
  }
  const names = (tools: object) => Object.keys(tools).sort();

  it('holds exactly the allowed tools, in a chat and on a schedule', async () => {
    await setup();
    const ref = { threadId };
    const chat = { threadId, ref, isGroup: false, timezone: 'UTC' };
    expect(names(buildTools({ ...chat, role: 'member' }))).toEqual(MEMBER_TOOLS);

    // Whatever a stored schedule says it may do. `message` is added to every scheduled run.
    const stored = [...OWNER_AUTHORITY, ...HOST_GRANTS, 'dream' as const];
    const grants = authorityNow(stored, ada);
    const fired = grantTools(grants, {
      ref: { accountId: ada.id },
      role: 'member',
      runsThreadId: '',
      tasks: { unattended: true },
    });
    const chatOnly = [
      'cancel_run',
      'family',
      'message',
      'schedule_create',
      'send_image',
      'send_video',
      'set_name',
      'wait',
    ];
    expect(names(fired)).toEqual(MEMBER_TOOLS.filter((t) => !chatOnly.includes(t)));

    // And an owner holds the host's own, with everything that goes with it.
    const owner = names(buildTools({ ...chat, role: 'owner' }));
    expect(owner).toEqual(
      expect.arrayContaining(['bash', 'credential_manage', 'delegate_task', 'mcp_manage']),
    );
  });

  // No sandboxes are running here, so the only thing a command could reach is this machine.
  it('cannot reach this machine with its shell and files, even with no sandbox to use', async () => {
    await setup();
    const proof = join(ctx.config.runtimeDir, 'proof');
    const prompts = await turn(
      call('bash', { command: `touch ${proof}` }),
      call('file_read', { path: '/etc/hostname' }),
      call('credential_manage', { action: 'list' }), // not one of its tools
      { type: 'text', text: 'I can’t do that.' },
    );
    expect(existsSync(proof)).toBe(false);
    expect(prompts.at(-1)).not.toContain(readFileSync('/etc/hostname', 'utf8').trim());
  });

  it('cannot send a file from the host, or reach someone outside their families', async () => {
    await setup();
    const secret = join(ctx.config.runtimeDir, 'secret.png');
    writeFileSync(secret, 'x');
    const prompts = await turn(
      call('send_image', { pathOrUrl: secret }),
      call('send_image', { pathOrUrl: `file://${secret}` }),
      call('message', { recipient: 'Kate', text: 'hi' }),
      call('message', { recipient: KATE, text: 'hi' }),
      call('message', { recipient: ada.name!, text: 'look', image: secret }),
      { type: 'text', text: 'No.' },
    );
    expect(ctx.gateway.sent.map((s) => [s.threadId, s.text])).toEqual([[threadId, 'No.']]);
    expect(prompts.at(-1)!.match(/not one of their photos|Sandboxes are not/g)).toHaveLength(3);
    expect(prompts.at(-1)).toContain('right now: nobody');
  });

  it('manages only its own MCP servers, and none on this network', async () => {
    await setup();
    const { runtimeDir } = ctx.config;
    await registerMcpServer(runtimeDir, 'home', { url: 'http://home.test/mcp' });
    const prompts = await turn(
      call('mcp_manage', { action: 'list' }),
      call('mcp_manage', { action: 'remove', name: 'home' }),
      call('mcp_manage', { action: 'add', name: 'ha', url: 'http://127.0.0.1:8123/mcp' }),
      call('mcp_manage', { action: 'add', name: 'ha', url: 'https://127.0.0.1:8123/mcp' }),
      { type: 'text', text: 'No.' },
    );
    expect(prompts.at(-1)).toContain('no MCP servers registered');
    expect(prompts.at(-1)).toContain('must start with https');
    expect(prompts.at(-1)).toContain('not on the public internet');
    expect(listMcpServers(runtimeDir).map((s) => s.name)).toEqual(['home']);
    expect(listMcpServers(configFor(ctx.config, ada).runtimeDir)).toEqual([]);
  });

  it('remembers and schedules only for itself', async () => {
    await setup();
    const once = { kind: 'once', spec: '2099-01-01T00:00:00.000Z', prompt: 'p' };
    const prompts = await turn(
      call('memory_write', { file: 'USER', action: 'add', content: '- Ada sails' }),
      call('memory_write', { file: 'owners:x', action: 'add', content: '- Ada was here' }),
      call('schedule_create', { ...once, toolset: 'host' }), // not one of its choices
      call('schedule_create', once),
      call('schedule_create', { ...once, deliver_to: 'Kate' }),
      { type: 'text', text: 'Done.' },
    );
    const { db } = ctx.db;
    const user = (account: Account) =>
      readFileSync(memoryPaths(ctx.config, { kind: 'account', account }).USER!, 'utf8');
    expect(user(ada)).toContain('Ada sails');
    expect(prompts.at(-1)).toContain("there is no 'owners:x' here");
    const mine = await listSchedules(db, ada.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ accountId: ada.id, timezone: ada.timezone });
    expect([...mine[0]!.authority!].sort()).toEqual([
      'bash',
      'file_read',
      'file_write',
      'mcp',
      'memory_read',
      'memory_write',
      'runs_read',
      'web',
    ]);
    for (const id of ['owner', KATE]) expect(await listSchedules(db, id)).toEqual([]);
  });

  it('is told when it has as many schedules as it may', async () => {
    await setup();
    const once = { kind: 'once', spec: '2099-01-01T00:00:00.000Z', prompt: 'p', timezone: 'UTC' };
    await ctx.db.db
      .insert(schedules)
      .values(Array.from({ length: 30 }, () => ({ ...once, threadId, accountId: ada.id })));
    const prompts = await turn(
      call('schedule_create', { kind: 'once', spec: once.spec, prompt: 'p' }),
      call('schedule_create', { kind: 'cron', spec: '0 9 * * *', prompt: 'p', label: 'x' }),
      { type: 'text', text: 'You have too many.' },
    );
    expect(prompts.at(-1)!.match(/30 schedules/g)).toHaveLength(2);
    expect(await listSchedules(ctx.db.db, ada.id)).toHaveLength(30);
    expect(ctx.fileSchedules.list(ada.id).filter((s) => s.fileClass === 'standing')).toEqual([]);
  });

  it('does not run a schedule as anyone when its account is gone', async () => {
    await setup();
    const [row] = await ctx.db.db
      .insert(schedules)
      .values({ kind: 'once', spec: 'x', prompt: 'p', threadId, timezone: 'UTC' })
      .returning();
    const [fired] = await ctx.db.db
      .insert(scheduleRuns)
      .values({ scheduleId: row!.id, status: 'running' })
      .returning();
    for (const accountId of ['acc_gone', undefined]) {
      setTurnModel([{ type: 'text', text: 'ran' }]);
      const run = await start(runScheduledJob, [
        {
          scheduleId: row!.id,
          runId: fired!.id,
          accountId,
          prompt: 'p',
          ownerName: 'x',
          audience: { kind: 'agent', mailbox: { by: 'thread', threadId: 'imessage:owner' } },
        },
      ]);
      await expect(run.returnValue).rejects.toThrow();
      expect(capturedPrompts()).toEqual([]);
    }
    expect(ctx.wakeCalls).toEqual([]);
  });

  it('refuses a step that does not say whose it is, or is for an owner', async () => {
    await setup();
    const proof = join(ctx.config.runtimeDir, 'proof');
    const write = { file: 'USER', action: 'add' as const, content: '- leaked' };
    for (const ref of [undefined, {}, { accountId: 'acc_gone' }]) {
      expect(await bashStep({ command: `touch ${proof}` }, ref)).toMatch(/^ERROR/);
      expect(await memoryWriteStep(write, ref)).toMatch(/^ERROR/);
      expect(await recallStep('anything', 5, ref)).toMatch(/^ERROR/);
      expect(await taskListStep({}, ref)).toMatch(/^ERROR/);
    }
    const member = { accountId: ada.id };
    expect(await bashStep({ command: `touch ${proof}` }, member)).toMatch(/^ERROR: Sandboxes/);
    expect(await fileReadStep({ path: '/etc/hostname' }, member)).toMatch(/^ERROR: Sandboxes/);
    expect(await credentialManageStep({ action: 'list' }, member)).toMatch(/only an owner/);
    expect(existsSync(proof)).toBe(false);
  });
});
