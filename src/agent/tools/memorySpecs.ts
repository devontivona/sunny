import { z } from 'zod';

/**
 * Memory tool specs (description + input schema), shared by the in-process agent
 * tools (`createMemoryTools`) and the durable scheduled-job tools. Kept **Node-free**
 * (zod only) on purpose: it is imported at the workflow level to build the
 * `DurableAgent` tools, and workflow code runs in a sandbox where Node modules
 * (`node:fs`, etc.) are unavailable. The tool `execute` logic — which does touch
 * the filesystem/DB — lives in `memory.ts` and is invoked from `"use step"` units.
 */
export const MEMORY_TOOL_SPECS = {
  memory_write: {
    description:
      'Record durable memory. Use for facts worth remembering across conversations. ' +
      'file: "USER" (facts about the person you are working for), "SUNNY" (your own operating ' +
      'notes), "INDEX" (one line per topic doc), or "topic:<name>" (deeper notes). Everything is ' +
      "this person's own; what they tell you about someone else goes here too, as their view. " +
      'action: "add" appends content; "replace" swaps `target` for `content` (or, with no ' +
      'target, rewrites the whole file — use to consolidate); "remove" deletes `target`. ' +
      'Core files (USER/SUNNY/INDEX) are capped: if a write overflows you get an error — ' +
      'consolidate (prune or move detail into a topic doc, add an INDEX line) and retry. ' +
      'Put facts that change over time in topic docs with date-range tags, e.g. ' +
      '"[2025-06 → present] founder, Tivona". "family:<topic>" is a note everyone in their family ' +
      'can read ("family:<family>/<topic>" if they are in several): write one only when this person ' +
      'tells you to share that with the family, and never move something there on your own.',
    inputSchema: z.object({
      file: z.string().describe('"USER" | "SUNNY" | "INDEX" | "topic:<name>" | "family:<topic>"'),
      action: z
        .enum(['add', 'replace', 'remove'])
        .describe(
          'add appends content · replace swaps `target` for `content` (or, with no target, ' +
            'rewrites the whole file) · remove deletes `target`.',
        ),
      content: z.string().optional().describe('Text to add, full replacement body, or new text.'),
      target: z.string().optional().describe('Existing substring to replace/remove.'),
    }),
  },
  read_topic: {
    description:
      'Read a topic document (deeper memory) listed in INDEX. Use when the conversation ' +
      'relates to a topic you see in the INDEX router. Returns the topic markdown. If ' +
      "the same name is in several places (their own, and a family's), you get each, labelled. " +
      '"family:<topic>" reads a note their family shares ("family:<family>/<topic>" if they are in ' +
      'several), which comes quoted.',
    inputSchema: z.object({
      name: z.string().describe('Topic name as listed in INDEX (e.g. "work").'),
    }),
  },
  recall_history: {
    description:
      'Search past messages by keyword across every conversation you have had with this person, on ' +
      'any channel. The search covers what was SAID and what past turns READ in tool output ' +
      '(emails, documents, fetched pages). Use it for things beyond the recent window. Returns ' +
      'match SNIPPETS (newest first), each with who said it, which chat, its [id:…], and any ' +
      'attachments. For the full message behind a load-bearing snippet, call recall_expand with ' +
      "its id. Other people's conversations are private and never searched.",
    inputSchema: z.object({
      query: z.string().describe('Keywords to search for in past messages.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(25)
        .optional()
        .describe('Max messages to return (default 10, max 25).'),
    }),
  },
  recall_expand: {
    description:
      'Fetch ONE past message in full by the [id:…] a recall_history snippet showed: the ' +
      'complete text, the tool calls that turn made with their outputs, and any attachment ' +
      'names. Use when a snippet looks load-bearing and you need the detail ' +
      'behind it (length-capped; one message per call).',
    inputSchema: z.object({
      messageId: z.string().describe('The message id shown in a recall_history hit ([id:…]).'),
    }),
  },
};

/** Owners also share notes on running this host and its tools. */
export const OWNER_MEMORY_TOOL_SPECS = {
  ...MEMORY_TOOL_SPECS,
  memory_write: {
    ...MEMORY_TOOL_SPECS.memory_write,
    description:
      MEMORY_TOOL_SPECS.memory_write.description +
      ' Owners share one more set of notes: "owners:<name>" is a how-to or operations note about ' +
      'this host, its accounts and its tools ("owners:INDEX" lists them). The other owners read ' +
      'these, so nothing personal goes there. If your instructions name their household, facts about ' +
      'their life together go in its family notes without being asked.',
  },
};
