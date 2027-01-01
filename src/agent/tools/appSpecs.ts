import { z } from 'zod';

/** App tool specs. Node-free (see `memorySpecs.ts`); the executes live in `apps.ts`. */

const list = z.object({
  id: z.string().optional().describe('One app, in full, with your notes on it.'),
});
const write = z.object({
  id: z.string().optional().describe('The app to change. Omit to add one.'),
  name: z
    .string()
    .optional()
    .describe('What they call it. One to three words: it sits under an icon.'),
  description: z
    .string()
    .optional()
    .describe('What it is, in a few plain words, under 60 characters. No period.'),
  url: z
    .string()
    .optional()
    .describe(
      'The https address they use, which opens when they tap it: the production one, never ' +
        'localhost or a preview. Check that it loads first.',
    ),
  emoji: z.string().optional().describe('One emoji for its icon, unlike the others on the list.'),
  notes: z
    .string()
    .optional()
    .describe(
      'For you alone; they never see it. What it is for and who uses it, where the code is, how ' +
        'to change it, how a change goes live, where its data lives, and what to watch out for. ' +
        'Replaces the old notes. No passwords or keys: say where they are kept.',
    ),
  remove: z
    .boolean()
    .optional()
    .describe('Take it off the list. The site itself stays up, so take that down separately.'),
});

export const APP_TOOL_SPECS = {
  app_list: {
    description:
      'See the apps you have built with this person (websites, wherever they are hosted), or one ' +
      'in full with your notes on how to work on it. Read the notes before changing an app.',
    inputSchema: list,
  },
  app_write: {
    description:
      'Add, change or remove an app in the Apps tab of the Sunny app, where they open it. Add a ' +
      'site once it is live and worth coming back to, not a test or a throwaway page.',
    inputSchema: write,
  },
};

export type AppListInput = z.infer<typeof list>;
export type AppWriteInput = z.infer<typeof write>;
