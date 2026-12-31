import type { Db } from '../db/client.js';
import type { ConversationStore } from '../gateway/store.js';
import type { ScheduledRunSupervisor } from '../scheduler/runSupervisor.js';
import {
  completeLink,
  listRunningLinks,
  markNudged,
  reportToParent,
  steerChild,
} from './delegation.js';
import { type DelegationSupervisor, labelOf } from './delegationSupervisor.js';
import { BABYSIT_INTERVAL_MS, SUBAGENT_MAX_RUNTIME_MS } from './limits.js';
import { assessRun, type RunHealth } from './runHealth.js';
import { logger } from '../logger.js';

const log = logger('babysitter');

export interface BabysitterDeps {
  db: Db;
  store: ConversationStore;
  wake: (threadId: string) => void;
  children: Pick<DelegationSupervisor, 'recover'>;
  scheduled: Pick<ScheduledRunSupervisor, 'running' | 'recover' | 'markCompleted'>;
  readHealth: (runId: string) => Promise<RunHealth>;
  /** Put a run back on the queue; it resumes from its last finished step. */
  requeue: (runId: string) => Promise<void>;
}

/** The parts of looking after a job that differ between children and scheduled runs. */
interface Job {
  id: string;
  runId: string;
  startedAt: number;
  lastNudgeAt: number;
  finished: () => Promise<void>;
  recover: (reason: string, opts?: { hung?: boolean; giveUp?: boolean }) => Promise<void>;
  escalate?: (minutes: number, steps: number) => Promise<void>;
  nudge?: (steps: number) => Promise<void>;
}

/**
 * Looks at every running background job once a minute and gives it what it needs: back on the queue
 * if it was dropped, a restart if it hung, a time check if it is slow, a word to Sunny if a single
 * command will not end. The supervisors watch for runs that END; this covers runs that never do.
 * The rules are in `assessRun`. Conversation turns have their own watchdog (`turnWatchdog.ts`).
 */
export class Babysitter {
  private sweeping = false;
  /** Per run: the activity seen when it was last re-queued, and the command already escalated. */
  private readonly seen = new Map<string, { requeuedAt?: number; escalated?: string }>();

  constructor(private readonly deps: BabysitterDeps) {}

  start(): void {
    setInterval(() => void this.sweep(), BABYSIT_INTERVAL_MS).unref();
  }

  async sweep(now = Date.now()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const jobs = await this.jobs(now);
      const live = new Set(jobs.map((j) => j.runId));
      for (const runId of this.seen.keys()) if (!live.has(runId)) this.seen.delete(runId);
      for (const job of jobs) {
        await this.check(job, now).catch((err) =>
          log.error('could not check a job', { job: job.id, runId: job.runId, err: String(err) }),
        );
      }
    } catch (err) {
      log.error('sweep failed', { err: String(err) });
    } finally {
      this.sweeping = false;
    }
  }

  private async check(job: Job, now: number): Promise<void> {
    const health = await this.deps.readHealth(job.runId);
    const memory = this.seen.get(job.runId) ?? {};
    const action = assessRun(health, {
      now,
      lastNudgeAt: job.lastNudgeAt,
      requeuedAtActivity: memory.requeuedAt,
    });
    if (action.do === 'nothing') return;
    if (action.do === 'escalate' && (memory.escalated === action.stepId || !job.escalate)) return;
    if (action.do === 'nudge' && !job.nudge) return;
    log.warn('job needs attention', { job: job.id, runId: job.runId, ...action });

    // Restarts wait before starting, so they are not awaited: one sick job must not hold up the rest.
    switch (action.do) {
      case 'settle':
        if (health.status === 'completed') await job.finished();
        else void job.recover(`its run ended as ${health.status}`);
        return;
      case 'requeue':
        await this.deps.requeue(job.runId);
        this.seen.set(job.runId, { ...memory, requeuedAt: health.lastActivityAt });
        return;
      case 'restart':
        void job.recover(action.reason, { hung: true });
        return;
      case 'escalate':
        await job.escalate!(action.minutes, health.steps);
        this.seen.set(job.runId, { ...memory, escalated: action.stepId });
        return;
      case 'nudge':
        await job.nudge!(health.steps);
    }
  }

  private async jobs(now: number): Promise<Job[]> {
    const { db, store, wake, children, scheduled } = this.deps;
    const jobs: Job[] = [];
    for (const link of await listRunningLinks(db)) {
      if (!link.childRunId) continue; // being started or restarted
      const runId = link.childRunId;
      const id = link.childThreadId;
      const startedAt = link.createdAt.getTime();
      const elapsed = Math.round((now - startedAt) / 60_000);
      const left = Math.max(0, Math.round((SUBAGENT_MAX_RUNTIME_MS - (now - startedAt)) / 60_000));
      jobs.push({
        id,
        runId,
        startedAt,
        lastNudgeAt: (link.nudgedAt ?? link.createdAt).getTime(),
        finished: () => completeLink(db, id, 'done'),
        recover: (reason, opts) => children.recover(id, runId, reason, opts),
        escalate: (minutes, steps) =>
          reportToParent(
            { store, wakeThread: wake },
            { threadId: link.parentThreadId, fromId: 'babysitter', fromName: labelOf(link) },
            `[automatic check, not a result: this job is still running, but a single shell command ` +
              `has been going for ${minutes} minutes (${elapsed} minutes and ${steps} steps in ` +
              `total). That may be expected. If not, cancel_run with id ${id} and delegate it ` +
              `again with a different approach.]`,
          ),
        nudge: async (steps) => {
          await steerChild(
            db,
            store,
            id,
            `[automatic time check: you have been working for ${elapsed} minutes (${steps} ` +
              `internal steps) and will be stopped in ${left}. If it is going well, send one short ` +
              `<report> on what is done and what is left, then carry on. If you are repeating ` +
              `yourself or waiting on something that is not moving, change approach, or finish now ` +
              `with what you have and say what is missing.]`,
          );
          await markNudged(db, id, new Date(now));
        },
      });
    }
    for (const row of await scheduled.running()) {
      if (!row.wdkRunId) continue;
      const runId = row.wdkRunId;
      const startedAt = row.firedAt.getTime();
      if (now - startedAt >= SUBAGENT_MAX_RUNTIME_MS) {
        void scheduled.recover(row.id, runId, 'it ran past the 4-hour limit', {
          hung: true,
          giveUp: true,
        });
        continue;
      }
      jobs.push({
        id: row.id,
        runId,
        startedAt,
        lastNudgeAt: now, // scheduled runs take no mid-run messages
        finished: () => scheduled.markCompleted(row.id),
        recover: (reason, opts) => scheduled.recover(row.id, runId, reason, opts),
      });
    }
    return jobs;
  }
}
