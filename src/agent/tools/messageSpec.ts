import { z } from 'zod';

/**
 * `message` tool definition (run-audiences D-RA15: one addressed messaging verb over the delivery
 * bus). Sends to a NAMED OTHER entity — a person in one of their families ("Kate") OR one of your own running
 * subagents (the id from delegate_task). Relaying to a person and steering a child are the same
 * bus operation to a different mailbox, so they are one tool; `send_message` (no recipient) stays
 * the reply-to-the-current-conversation primitive. Unifies the former `message_person` +
 * `message_subagent`. Node-free (zod only) so the workflow binds it; the side-effecting `execute`
 * lives in a `'use step'`.
 *
 * Only people in a family with this account — never arbitrary numbers. A subagent recipient must be one of YOUR currently-running children.
 */
export const MESSAGE_SPEC = {
  description:
    'Send a message to a NAMED OTHER entity — either someone in a family with the person you are ' +
    'working for (e.g. "text Kate that I say hi") OR one of your own running subagents ' +
    '(pass the id from delegate_task, to steer it with new info). Use this ONLY to reach someone ' +
    'OTHER than whoever you are currently talking to; to reply in the current conversation, use ' +
    'send_message. For a person you can only reach their families — NOT arbitrary numbers — and the ' +
    'message lands in your own chat with them, labelled as from the person you are working for, so ' +
    'write only what they want said, as they would say it; after it sends, confirm back to the ' +
    'current user. Only send one because they asked you to. For a person you ' +
    'may optionally attach ONE image by passing what send_image takes in "image" ' +
    '(ignored when steering a subagent). Do not micromanage a subagent.',
  inputSchema: z.object({
    recipient: z
      .string()
      .min(1)
      .describe(
        'Who to message: a name (e.g. "Kate") or phone/email, OR a subagent id from ' +
          'delegate_task.',
      ),
    text: z.string().min(1).describe('What to say. For a person, who it is from is added for you.'),
    image: z
      .string()
      .optional()
      .describe('Optional: a single image, as for send_image (person recipients only).'),
  }),
} as const;

/** For people who have no subagents. */
export const MEMBER_MESSAGE_SPEC = {
  ...MESSAGE_SPEC,
  description:
    'Send a message to someone ELSE in a family with the person you are talking to. It lands in ' +
    'your own chat with them, labelled as from the person you are talking to, so write only what ' +
    'they want said, as they would say it; after it sends, confirm here. Only send one because they ' +
    'asked you to. You can only reach their families, never arbitrary numbers. You may attach ONE ' +
    'image, as for send_image.',
  inputSchema: z.object({
    recipient: z.string().min(1).describe('Their name.'),
    text: z.string().min(1).describe('What to say. Who it is from is added for you.'),
    image: z.string().optional().describe('Optional: a single image, as for send_image.'),
  }),
} as const;
