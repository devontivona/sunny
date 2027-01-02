import { z } from 'zod';

/** For members: owners' names come from config.json. Node-free, so the workflow can bind it. */
export const SET_NAME_SPEC = {
  description:
    'Save what to call the person you are talking to, as soon as they tell you, or when they ask to ' +
    'be called something else. Just the name they go by.',
  inputSchema: z.object({ name: z.string().min(1).describe('e.g. "Ada"') }),
} as const;
