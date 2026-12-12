import { z } from 'zod';
import { RemoteSchemaError } from '../../core/errors.js';

const CANONICAL_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const POSITIVE_INT_STRING_REGEX = /^[1-9]\d*$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const LeetCodeDifficultySchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .pipe(z.enum(['easy', 'medium', 'hard']));

const LeetCodeQuestionIdSchema = z
  .string()
  .trim()
  .regex(POSITIVE_INT_STRING_REGEX)
  .refine((value) => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0;
  });

const LeetCodeSlugSchema = z.string().trim().regex(CANONICAL_SLUG_REGEX);

export const LeetCodeTopicTagSchema = z
  .object({
    name: z.string().trim().min(1),
    slug: z.string().trim().min(1).nullable().optional(),
  })
  .passthrough();

export const LeetCodeCodeSnippetSchema = z
  .object({
    lang: z.string().trim().min(1).nullable().optional(),
    langSlug: z.string().trim().min(1),
    code: z.string(),
  })
  .passthrough();

export const LeetCodeQuestionSummaryItemSchema = z
  .object({
    questionId: LeetCodeQuestionIdSchema,
    questionFrontendId: z.string().trim().min(1),
    title: z.string().trim().min(1),
    titleSlug: LeetCodeSlugSchema,
    difficulty: LeetCodeDifficultySchema,
    isPaidOnly: z.boolean(),
    topicTags: z.array(LeetCodeTopicTagSchema).nullable().optional(),
  })
  .passthrough();

export const LeetCodeProblemListDataSchema = z
  .object({
    problemsetQuestionList: z
      .object({
        total: z.number().int().nonnegative().nullable().optional(),
        totalNum: z.number().int().nonnegative().nullable().optional(),
        questions: z.array(LeetCodeQuestionSummaryItemSchema),
      })
      .passthrough(),
  })
  .passthrough();

export const LeetCodeQuestionDetailNodeSchema = LeetCodeQuestionSummaryItemSchema.extend({
  content: z.string().nullable().optional(),
  codeSnippets: z.array(LeetCodeCodeSnippetSchema).nullable().optional(),
  exampleTestcases: z.string().nullable().optional(),
  sampleTestCase: z.string().nullable().optional(),
  hints: z.array(z.string()).nullable().optional(),
  metaData: z.string().nullable().optional(),
}).passthrough();

export const LeetCodeQuestionDataSchema = z
  .object({
    question: LeetCodeQuestionDetailNodeSchema.nullable(),
  })
  .passthrough();

export const LeetCodeDailyChallengeNodeSchema = z
  .object({
    date: z.string().trim().regex(ISO_DATE_REGEX),
    link: z.string().trim().min(1).nullable().optional(),
    userStatus: z.string().nullable().optional(),
    question: LeetCodeQuestionDetailNodeSchema.nullable(),
  })
  .passthrough();

export const LeetCodeDailyChallengeDataSchema = z
  .object({
    activeDailyCodingChallengeQuestion: LeetCodeDailyChallengeNodeSchema.nullable(),
  })
  .passthrough();

export type LeetCodeTopicTag = z.infer<typeof LeetCodeTopicTagSchema>;
export type LeetCodeCodeSnippet = z.infer<typeof LeetCodeCodeSnippetSchema>;
export type LeetCodeQuestionSummaryItem = z.infer<typeof LeetCodeQuestionSummaryItemSchema>;
export type LeetCodeProblemListData = z.infer<typeof LeetCodeProblemListDataSchema>;
export type LeetCodeQuestionDetailNode = z.infer<typeof LeetCodeQuestionDetailNodeSchema>;
export type LeetCodeQuestionData = z.infer<typeof LeetCodeQuestionDataSchema>;
export type LeetCodeDailyChallengeNode = z.infer<typeof LeetCodeDailyChallengeNodeSchema>;
export type LeetCodeDailyChallengeData = z.infer<typeof LeetCodeDailyChallengeDataSchema>;

function formatSafeZodIssueLocation(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) {
    return 'root';
  }
  const pathText = first.path.length > 0 ? first.path.map(String).join('.') : 'root';
  return `${pathText} (${first.code})`;
}

function parseOperationPayload<T>(
  operationName: string,
  schema: z.ZodType<T>,
  data: unknown,
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const location = formatSafeZodIssueLocation(result.error);
    throw new RemoteSchemaError(
      'leetcode',
      `LeetCode ${operationName} response failed schema validation at "${location}".`,
    );
  }
  return result.data;
}

export function parseProblemListResponse(data: unknown): LeetCodeProblemListData {
  return parseOperationPayload('problemsetQuestionList', LeetCodeProblemListDataSchema, data);
}

export function parseQuestionDataResponse(data: unknown): LeetCodeQuestionData {
  return parseOperationPayload('questionData', LeetCodeQuestionDataSchema, data);
}

export function parseDailyChallengeResponse(data: unknown): LeetCodeDailyChallengeData {
  return parseOperationPayload(
    'activeDailyCodingChallengeQuestion',
    LeetCodeDailyChallengeDataSchema,
    data,
  );
}
