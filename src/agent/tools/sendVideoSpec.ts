import { z } from 'zod';

/** `send_video`: registered only on Sunny app threads, the one channel that can deliver video. */
export const SEND_VIDEO_SPEC = {
  description:
    'Send ONE video to the user in the Sunny app. Pass the local path of a finished video file, ' +
    'or a public URL that points directly at one. Up to 95 MB; formats an iPhone cannot play are ' +
    'converted for you. An optional short caption rides along. Fails, sending nothing, if the ' +
    'file is missing or is not a video.',
  inputSchema: z.object({
    pathOrUrl: z.string().min(1).describe('Local file path or direct URL of the video.'),
    caption: z.string().optional().describe('Optional short caption delivered with the video.'),
  }),
} as const;

export const MEMBER_SEND_VIDEO_SPEC = {
  description:
    'Send ONE video in this conversation: one already in it, by the media:… name shown next to ' +
    'it, or a public link that points directly at a video. Up to 95 MB. An optional short caption ' +
    'rides along. Fails, sending nothing, if it is not a video.',
  inputSchema: z.object({
    pathOrUrl: z.string().min(1).describe('A media:… name, or a direct public https link.'),
    caption: z.string().optional().describe('Optional short caption delivered with the video.'),
  }),
} as const;
