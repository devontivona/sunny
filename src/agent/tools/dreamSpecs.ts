import { z } from 'zod';

/** What only the dreaming job can do, to one account's conversations. Node-free; the logic is in
 *  `src/cli/dream.ts`. */
export const DREAM_TOOL_SPECS = {
  dream_digest: {
    description:
      'Everything said in this person’s conversations since the last dream, by thread, with what ' +
      'to check in INDEX and the exact dream_advance call to finish with.',
    inputSchema: z.object({}),
  },
  dream_compact: {
    description:
      'Save the summary that replaces a conversation’s older messages from now on. Refuses, and ' +
      'says why, when the boundary or the summary is not valid.',
    inputSchema: z.object({
      thread: z.string().describe('The THREAD id, from the digest.'),
      boundary: z.string().describe('The [id:…] of the last message it covers.'),
      summary: z.string(),
    }),
  },
  dream_advance: {
    description: 'Mark everything up to this message as dreamed about.',
    inputSchema: z.object({ thread: z.string(), message: z.string() }),
  },
};
