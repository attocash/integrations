import { z } from 'zod';
import { uuid } from './marketplace-results.js';

export const ratingSummary = z.strictObject({
  score: z.number().min(0).max(1).nullable(),
  reviewCount: z.number().int().nonnegative(),
}).refine(value => (value.score === null) === (value.reviewCount === 0));

export const reviewScore = z.literal([0, 0.2, 0.4, 0.6, 0.8, 1]);
const commentLimit = 500;
// Allow tabs, line feeds, and carriage returns within otherwise plain Unicode text.
const invalidCommentCharacter = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Surrogate}]/u;
export const reviewComment = z.string().refine(value => value.length <= 2 * commentLimit
  && Array.from(value).length <= commentLimit && !invalidCommentCharacter.test(value),
  'Use valid plain text of up to 500 Unicode code points.')
  .meta({ maxLength: commentLimit, description: 'Optional public plain text of up to 500 Unicode code points.' });
const savedComment = reviewComment.refine(value => value.trim().length > 0);

export const savedReview = z.object({
  id: uuid,
  score: reviewScore,
  comment: savedComment.nullable(),
  createdAt: z.string().datetime({ offset: true }),
});
