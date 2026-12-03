import { z } from 'zod';

const oneSentence = (value) => value.trim().split(/(?<=[.!?])\s+/).filter(Boolean).length === 1;

// The generated response needs both explanation and hint; stored legacy lessons
// remain compatible because the learner screen treats missing hints as optional.
export const studyPathQuizSchema = z.object({
  question: z.string().trim().min(1),
  options: z.array(z.string().trim().min(1)).length(4),
  correctAnswerIndex: z.number().int().min(0).max(3),
  explanation: z.string().trim().min(1).refine(oneSentence, 'Explanation must be one sentence'),
  hint: z.string().trim().min(1).refine(oneSentence, 'Hint must be one sentence')
});
