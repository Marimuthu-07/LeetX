import { z } from 'zod';
import { RemoteSchemaError } from '../../core/errors.js';

export const LeetCodeSubmissionIdSchema = z
  .number()
  .int()
  .positive()
  .refine((value) => Number.isSafeInteger(value), {
    message: 'Submission ID must be a positive safe integer.',
  });

export const LeetCodeSubmitSuccessSchema = z
  .object({
    submission_id: LeetCodeSubmissionIdSchema,
  })
  .passthrough()
  .refine(
    (value) =>
      !(
        'error' in value &&
        typeof value['error'] === 'string' &&
        value['error'].trim().length > 0
      ),
    {
      message: 'Submission response must not include an error message.',
    },
  );

export const LeetCodeSubmitRejectionSchema = z.union([
  z
    .object({
      error: z.string().trim().min(1),
    })
    .passthrough(),
  z
    .object({
      detail: z.string().trim().min(1),
    })
    .passthrough(),
]);

export type LeetCodeSubmitSuccess = z.infer<typeof LeetCodeSubmitSuccessSchema>;

export interface LeetCodeSubmitRejection {
  readonly field: 'error' | 'detail';
  readonly message: string;
}

function formatSafeZodIssueLocation(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) {
    return 'root';
  }
  const pathText = first.path.length > 0 ? first.path.map(String).join('.') : 'root';
  return `${pathText} (${first.code})`;
}

/**
 * Validates a successful LeetCode `/problems/{slug}/submit/` JSON payload,
 * requiring a positive safe integer `submission_id` and rejecting arbitrary objects.
 * Never includes raw response values in thrown errors.
 */
export function parseLeetCodeSubmissionResponse(data: unknown): LeetCodeSubmitSuccess {
  const result = LeetCodeSubmitSuccessSchema.safeParse(data);
  if (!result.success) {
    const location = formatSafeZodIssueLocation(result.error);
    throw new RemoteSchemaError(
      'leetcode',
      `LeetCode submission response failed schema validation at "${location}".`,
    );
  }
  return result.data;
}

/**
 * Parses an explicit LeetCode submission rejection payload (`{ error }` or `{ detail }`).
 * Returns `null` when the payload does not match an explicit rejection shape or when a
 * `submission_id` field is also present.
 */
export function parseLeetCodeSubmissionRejection(
  data: unknown,
): LeetCodeSubmitRejection | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return null;
  }

  if ('submission_id' in data && data['submission_id'] !== undefined) {
    return null;
  }

  const parsed = LeetCodeSubmitRejectionSchema.safeParse(data);
  if (!parsed.success) {
    return null;
  }

  if ('error' in parsed.data && typeof parsed.data.error === 'string') {
    return {
      field: 'error',
      message: parsed.data.error,
    };
  }

  if ('detail' in parsed.data && typeof parsed.data.detail === 'string') {
    return {
      field: 'detail',
      message: parsed.data.detail,
    };
  }

  return null;
}
