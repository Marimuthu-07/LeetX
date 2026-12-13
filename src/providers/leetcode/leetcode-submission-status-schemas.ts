import { z } from 'zod';
import { RemoteSchemaError } from '../../core/errors.js';
import type { RemoteSubmissionStatus, SubmissionOutcome } from '../provider.interface.js';

const SAFE_RAW_STATUS_REGEX = /^[A-Za-z0-9 _.:/+-]{1,64}$/;

export const LeetCodeSubmissionLangSchema = z.object({
  name: z.string().trim().min(1),
});

export const LeetCodeSubmissionQuestionSchema = z.object({
  questionId: z.string().trim().min(1),
  titleSlug: z.string().trim().min(1).nullable().optional(),
});

export const LeetCodeSubmissionDetailsNodeSchema = z.object({
  statusCode: z
    .number()
    .int()
    .nonnegative()
    .refine((value) => Number.isSafeInteger(value), {
      message: 'statusCode must be a safe non-negative integer.',
    }),
  runtime: z
    .number()
    .finite()
    .nonnegative()
    .refine((value) => value <= Number.MAX_SAFE_INTEGER, {
      message: 'runtime must not exceed safe integer bounds.',
    })
    .nullable()
    .optional(),
  memory: z
    .number()
    .finite()
    .nonnegative()
    .refine((value) => value <= Number.MAX_SAFE_INTEGER, {
      message: 'memory must not exceed safe integer bounds.',
    })
    .nullable()
    .optional(),
  totalCorrect: z
    .number()
    .int()
    .nonnegative()
    .refine((value) => Number.isSafeInteger(value), {
      message: 'totalCorrect must be a safe non-negative integer.',
    })
    .nullable()
    .optional(),
  totalTestcases: z
    .number()
    .int()
    .nonnegative()
    .refine((value) => Number.isSafeInteger(value), {
      message: 'totalTestcases must be a safe non-negative integer.',
    })
    .nullable()
    .optional(),
  lang: LeetCodeSubmissionLangSchema.nullable().optional(),
  question: LeetCodeSubmissionQuestionSchema.nullable().optional(),
});

export const LeetCodeSubmissionStatusSchema = z.object({
  submissionDetails: LeetCodeSubmissionDetailsNodeSchema.nullable(),
});

export type LeetCodeSubmissionStatusPayload = z.infer<typeof LeetCodeSubmissionDetailsNodeSchema>;

// LeetCode GraphQL `submissionDetails.statusCode` numeric verdict mappings.
// Note: only statusCode 10 (Accepted) has been verified against live GraphQL responses so far;
// the remaining mappings are preserved from corroborated LeetCode status code tables.
// Code 13 (Output Limit Exceeded, unsupported by RemoteSubmissionStatus) and code 16
// are intentionally unmapped and normalize to `unknown`.
const VERDICT_BY_STATUS_CODE: Readonly<Record<number, RemoteSubmissionStatus>> = {
  10: 'accepted',
  11: 'wrong_answer',
  12: 'memory_limit_exceeded',
  14: 'time_limit_exceeded',
  15: 'runtime_error',
  20: 'compile_error',
};

const DETAIL_BY_STATUS: Readonly<Record<RemoteSubmissionStatus, string>> = {
  pending: 'Submission is queued and pending evaluation.',
  processing: 'Submission is currently being evaluated.',
  accepted: 'Submission was accepted.',
  wrong_answer: 'Submission failed with Wrong Answer.',
  time_limit_exceeded: 'Submission exceeded the time limit.',
  memory_limit_exceeded: 'Submission exceeded the memory limit.',
  runtime_error: 'Submission failed with a runtime error.',
  compile_error: 'Submission failed to compile.',
  internal_error: 'LeetCode reported an internal evaluation error.',
  unknown: 'Submission returned an unrecognized or inconclusive status.',
};

function formatSafeZodIssueLocation(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) {
    return 'root';
  }
  const pathText = first.path.length > 0 ? first.path.map(String).join('.') : 'root';
  return `${pathText} (${first.code})`;
}

/**
 * Validates an untrusted LeetCode GraphQL `submissionDetails` `data` object.
 * Rejects `data.submissionDetails === null` and invalid/missing required fields with
 * `RemoteSchemaError` without exposing raw response values.
 */
export function parseLeetCodeSubmissionStatusResponse(
  data: unknown,
): LeetCodeSubmissionStatusPayload {
  const result = LeetCodeSubmissionStatusSchema.safeParse(data);
  if (!result.success) {
    const location = formatSafeZodIssueLocation(result.error);
    throw new RemoteSchemaError(
      'leetcode',
      `LeetCode submission status response failed schema validation at "${location}".`,
    );
  }
  if (result.data.submissionDetails === null) {
    throw new RemoteSchemaError(
      'leetcode',
      'LeetCode returned null submissionDetails for the requested submission.',
    );
  }
  return result.data.submissionDetails;
}

function sanitizeRawStatus(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !SAFE_RAW_STATUS_REGEX.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function resolveStatusFromPayload(payload: LeetCodeSubmissionStatusPayload): {
  readonly status: RemoteSubmissionStatus;
  readonly rawStatus: string | undefined;
} {
  const code = payload.statusCode;
  const safeRawStatus = sanitizeRawStatus(String(code));
  const codeVerdict = VERDICT_BY_STATUS_CODE[code];

  if (codeVerdict === undefined) {
    // Do not infer Accepted from runtime, memory, or testcase counts alone.
    return { status: 'unknown', rawStatus: safeRawStatus };
  }

  if (codeVerdict === 'accepted') {
    if (
      typeof payload.totalCorrect === 'number' &&
      typeof payload.totalTestcases === 'number' &&
      (payload.totalTestcases <= 0 || payload.totalCorrect !== payload.totalTestcases)
    ) {
      return { status: 'unknown', rawStatus: safeRawStatus };
    }
  }

  return {
    status: codeVerdict,
    rawStatus: safeRawStatus,
  };
}

/**
 * Normalizes a validated LeetCode GraphQL `submissionDetails` payload into a
 * provider-neutral `SubmissionOutcome`.
 */
export function normalizeLeetCodeSubmissionStatus(options: {
  readonly submissionId: string;
  readonly payload: LeetCodeSubmissionStatusPayload;
  readonly checkedAt: string;
}): SubmissionOutcome {
  const { submissionId, payload, checkedAt } = options;
  const { status, rawStatus } = resolveStatusFromPayload(payload);

  const runtimeMs =
    typeof payload.runtime === 'number' && Number.isFinite(payload.runtime) && payload.runtime >= 0
      ? payload.runtime
      : undefined;

  // LeetCode GraphQL `submissionDetails.memory` reports memory usage in bytes (decimal units,
  // e.g. 47032000 bytes displayed as 47 MB in LeetCode's UI). Convert bytes to decimal KB (1 KB = 1000 bytes).
  const memoryKb =
    typeof payload.memory === 'number' && Number.isFinite(payload.memory) && payload.memory >= 0
      ? Math.round(payload.memory / 1000)
      : undefined;

  const passedTestcases =
    typeof payload.totalCorrect === 'number' && Number.isSafeInteger(payload.totalCorrect)
      ? payload.totalCorrect
      : undefined;
  const totalTestcases =
    typeof payload.totalTestcases === 'number' && Number.isSafeInteger(payload.totalTestcases)
      ? payload.totalTestcases
      : undefined;

  return {
    submissionId,
    status,
    checkedAt,
    ...(runtimeMs !== undefined ? { runtimeMs } : {}),
    ...(memoryKb !== undefined ? { memoryKb } : {}),
    ...(passedTestcases !== undefined ? { passedTestcases } : {}),
    ...(totalTestcases !== undefined ? { totalTestcases } : {}),
    detail: DETAIL_BY_STATUS[status],
    ...(rawStatus !== undefined ? { rawStatus } : {}),
  };
}
