import { defineConfig } from 'vitest/config';

/**
 * Friends' sandboxes for real (`npm run test:boxes`): starts the actual service and actual virtual
 * machines. Skips itself without KVM. On demand only, because it takes minutes and gigabytes: on a
 * machine that is doing anything else, run it inside
 * `systemd-run --user --scope -p MemoryMax=6G taskset -c 0-3`.
 */
export default defineConfig({
  test: {
    include: ['tests/boxes/**/*.boxes.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
