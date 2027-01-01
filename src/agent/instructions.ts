import type { SystemModelMessage } from 'ai';
import { accountName } from '../accounts/directory.js';
import type { Scope } from '../accounts/scope.js';
import { accountsOfThread } from '../accounts/threads.js';
import type { SunnyConfig } from '../config/index.js';
import type { Db } from '../db/client.js';
import {
  ensureAccountMemory,
  householdOf,
  loadCore,
  memoryPaths,
  type MemoryCore,
} from '../memory/index.js';
import { loadAllSkills, renderSkillIndex } from '../skills/index.js';
import { buildSystemPrompt, type PromptFor } from './prompt.js';

/** What every run's prompt is built from: whom it works for, and only their memory. */
export interface PromptInputs {
  who: PromptFor;
  core: MemoryCore;
  skillsIndex: string;
}

export async function promptInputs(
  db: Db,
  config: SunnyConfig,
  scope: Scope,
): Promise<PromptInputs> {
  if (scope.kind === 'account') await ensureAccountMemory(config, scope.account);
  const core = loadCore(memoryPaths(config, scope));
  const home = householdOf(config, scope);
  const household = home ? { id: home.id, name: home.name } : undefined;
  const skills = () => renderSkillIndex(loadAllSkills(config), config.skills);
  if (scope.kind === 'group') {
    const people = await accountsOfThread(db, config, scope.threadId);
    const name = people.map(accountName).join(' and ');
    return { who: { name, role: 'owner', group: true, household }, core, skillsIndex: skills() };
  }
  const { account } = scope;
  return {
    who: { name: accountName(account), role: account.role, household },
    core,
    skillsIndex: account.role === 'owner' ? skills() : '',
  };
}

/**
 * Assemble a conversational turn's `instructions` (durable-main-loop task 1.1). Re-reads the
 * always-on memory core per call (agent-memory D3) — so hand-edits and mid-turn writes take
 * effect immediately — and renders the skills index from the live skill set.
 *
 * The result is a `SystemModelMessage` carrying the 5-min ephemeral cache
 * breakpoint (D-PS4 / R2): steps 2..N of a multi-step turn, and any message within
 * the TTL, then read the stable prefix (tools + system + memory core) at ~0.1x
 * instead of re-paying full input price.
 *
 * Has filesystem side effects (reads memory + skills): the workflow must call it
 * inside a `'use step'` so the assembled prefix stays stable across replays.
 */
export function assembleTurnInstructions(
  config: SunnyConfig,
  { who, core, skillsIndex }: PromptInputs,
): SystemModelMessage {
  return {
    role: 'system',
    content: buildSystemPrompt(config, core, who, skillsIndex),
    providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
  };
}

/** For people whose runs have no shell to read a clock with. Goes after the cached history. */
export function clockNote(timezone: string, now = new Date()): string {
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(now);
  return `[CONTEXT: where they are it is now ${local} (${timezone}). Don't look the time up.]`;
}
