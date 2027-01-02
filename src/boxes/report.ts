import { existsSync } from 'node:fs';
import type { BoxesStatus } from './api.js';
import { boxesDir, createBoxesClient } from './client.js';

/** How the sandboxes read to an owner. */

export function size(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** One line for the daily message. Null when nobody has anything here. */
export function boxesLine(status: BoxesStatus, nameOf: (account: string) => string): string | null {
  const { apps, workshops, diskBytes, limits, problem } = status;
  if (apps.length + workshops.length + limits.length === 0 && !problem) return null;
  const hit = limits.map(
    ({ account, what, times }) =>
      `${account ? `${nameOf(account)}: ` : ''}${what}${times > 1 ? ` (${times} times)` : ''}`,
  );
  return [
    `Friends' sandboxes: ${size(diskBytes)} of disk, ${count(apps.length, 'app')} live.`,
    problem ? `Not working: ${problem}.` : '',
    hit.length > 0 ? `Hit a limit: ${hit.join('; ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The same, asked of the running service. Nothing at all where it was never set up. */
export async function dailyBoxesLine(
  runtimeDir: string,
  nameOf: (account: string) => string,
): Promise<string | null> {
  if (!existsSync(boxesDir(runtimeDir))) return null;
  try {
    const status = await createBoxesClient(runtimeDir).status(
      {},
      { signal: AbortSignal.timeout(20_000) },
    );
    return boxesLine(status, nameOf);
  } catch {
    return "Friends' sandboxes are not running.";
  }
}
