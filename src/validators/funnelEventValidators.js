import { z } from 'zod';

const eventValues = [
  'first_path_popup_shown',
  'sample_path_clicked',
  'upload_started',
  'upload_completed',
  'upload_failed'
];

export const logFunnelEventSchema = z.object({
  event: z.enum(eventValues),
  meta: z.object({
    errorCode: z.string().regex(/^[A-Z0-9_]{1,40}$/).optional()
  }).strict().optional()
}).strict();
