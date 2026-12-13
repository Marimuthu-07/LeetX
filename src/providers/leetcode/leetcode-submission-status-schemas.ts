import { z } from 'zod';
import { RemoteSchemaError } from '../../core/errors.js';
import type { RemoteSubmissionStatus, SubmissionOutcome } from '../provider.interface.js';

const SAFE_RAW_STATUS_REGEX = /^[A-Za-z0-9 _.:/+-]{1,64}$/;

export const LeetCodeSubmissionStatusSchema = z
  .object({
    state: z.string().nullable().optional(),
    status_code: z
      .number()
      .int()
      .nonnegative()
      .refine((value) => Number.isSafeInteger(value), {
        message: 'status_code must be a safe non-negative integer.',
      })
      .nullable()
      .optional(),
    status_msg: z.string().nullable().optional(),
    run_success: z.boolean().nullable().optional(),
    total_correct: z
      .number()
      .int()
      .nonnegative()
      .refine((value) => Number.isSafeInteger(value), {
        message: 'total_correct must be a safe non-negative integer.',
      })
      .nullable()
      .optional(),
    total_testcases: z
      .number()
      .int()
      .nonnegative()
      .refine((value) => Number.isSafeInteger(value), {
        message: 'total_testcases must be a safe non-negative integer.',
      })
      .nullable()
      .optional(),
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
  })
  .passthrough()
  .refine(
    (data) =>
      (typeof data.state === 'string' && data.state.trim().length > 0) ||
      (typeof data.status_msg === 'string' && data.status_msg.trim().length > 0) ||
      typeof data.status_code === 'number',
    {
      message: 'Status response must include at least one status indicator.',
    },
  );

export type LeetCodeSubmissionStatusPayload = z.infer<typeof LeetCodeSubmissionStatusSchema>;

const NON_TERMINAL_STATE_BY_STATUS_MSG: Readonly<Record<string, 'pending' | 'processing'>> = {
  pending: 'pending',
  started: 'processing',
  running: 'processing',
};

const VERDICT_BY_STATUS_MSG: Readonly<Record<string, RemoteSubmissionStatus>> = {
  accepted: 'accepted',
  'wrong answer': 'wrong_answer',
  'time limit exceeded': 'time_limit_exceeded',
  'memory limit exceeded': 'memory_limit_exceeded',
  'runtime error': 'runtime_error',
  'compile error': 'compile_error',
  'internal error': 'internal_error',
};

// Corroborated undocumented LeetCode `/submissions/detail/{id}/check/` numeric status codes
// (not a stable official contract).
// - Code 13 (Output Limit Exceeded, unsupported by RemoteSubmissionStatus) is treated as
//   contradictory evidence and always normalizes to `unknown` even if paired with another `status_msg`.
// - Code 16 is left unmapped: it normalizes to `unknown` when alone, while an explicit
//   recognized `status_msg` (such as `Internal Error`) can still determine the verdict.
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
 * Validates an untrusted LeetCode `/submissions/detail/{id}/check/` JSON response.
 * Throws `RemoteSchemaError` without exposing raw response values.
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
  return result.data;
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
  const stateRaw = typeof payload.state === 'string' ? payload.state.trim() : undefined;
  const stateUpper = stateRaw ? stateRaw.toUpperCase() : undefined;
  const msgRaw = typeof payload.status_msg === 'string' ? payload.status_msg.trim() : undefined;
  const msgLower = msgRaw ? msgRaw.toLowerCase() : undefined;
  const code = typeof payload.status_code === 'number' ? payload.status_code : undefined;

  const msgVerdict = msgLower !== undefined ? VERDICT_BY_STATUS_MSG[msgLower] : undefined;
  const msgNonTerminalStatus =
    msgLower !== undefined ? NON_TERMINAL_STATE_BY_STATUS_MSG[msgLower] : undefined;
  const codeVerdict = code !== undefined ? VERDICT_BY_STATUS_CODE[code] : undefined;

  const hasStatusMsg = msgRaw !== undefined && msgRaw.length > 0;

  const safeRawStatus =
    hasStatusMsg
      ? sanitizeRawStatus(msgRaw)
      : stateRaw !== undefined && stateRaw.length > 0
        ? sanitizeRawStatus(stateRaw)
        : code !== undefined
          ? String(code)
          : undefined;

  // Non-terminal states (`PENDING`, `STARTED`, `RUNNING`) agree only with absent `status_msg`
  // or a matching non-terminal `status_msg`, and never with terminal verdict fields.
  if (stateUpper === 'PENDING' || stateUpper === 'STARTED' || stateUpper === 'RUNNING') {
    const expectedNonTerminalStatus = stateUpper === 'PENDING' ? 'pending' : 'processing';
    if (code !== undefined || (payload.run_success !== undefined && payload.run_success !== null)) {
      return { status: 'unknown', rawStatus: safeRawStatus };
    }
    if (hasStatusMsg) {
      if (msgNonTerminalStatus === expectedNonTerminalStatus) {
        return {
          status: expectedNonTerminalStatus,
          rawStatus: safeRawStatus,
        };
      }
      return { status: 'unknown', rawStatus: safeRawStatus };
    }
    return {
      status: expectedNonTerminalStatus,
      rawStatus: safeRawStatus,
    };
  }

  // `FAILURE` state with no recognized verdict is inconclusive/unknown; if paired with an
  // `accepted` verdict it is contradictory.
  if (stateUpper === 'FAILURE' && (msgVerdict === 'accepted' || codeVerdict === 'accepted')) {
    return { status: 'unknown', rawStatus: safeRawStatus };
  }

  // If both status_msg and status_code are present:
  // - If status_msg is unrecognized (including non-terminal text on a non-pending state) -> unknown
  // - If both map to verdicts and disagree -> contradictory -> unknown
  if (hasStatusMsg && msgVerdict === undefined) {
    return { status: 'unknown', rawStatus: safeRawStatus };
  }

  if (code === 13) {
    return { status: 'unknown', rawStatus: safeRawStatus };
  }

  if (code !== undefined && codeVerdict === undefined && msgVerdict === undefined) {
    return { status: 'unknown', rawStatus: safeRawStatus };
  }

  if (msgVerdict !== undefined && codeVerdict !== undefined && msgVerdict !== codeVerdict) {
    return { status: 'unknown', rawStatus: safeRawStatus };
  }

  const terminalVerdict = msgVerdict ?? codeVerdict;
  if (terminalVerdict === undefined) {
    // Do not infer acceptance from generic completed/SUCCESS state or run_success alone.
    return { status: 'unknown', rawStatus: safeRawStatus };
  }

  if (terminalVerdict === 'accepted') {
    if (payload.run_success === false) {
      return { status: 'unknown', rawStatus: safeRawStatus };
    }
    if (
      typeof payload.total_correct === 'number' &&
      typeof payload.total_testcases === 'number' &&
      (payload.total_testcases <= 0 || payload.total_correct !== payload.total_testcases)
    ) {
      return { status: 'unknown', rawStatus: safeRawStatus };
    }
  }

  return {
    status: terminalVerdict,
    rawStatus: safeRawStatus,
  };
}

/**
 * Normalizes a validated LeetCode submission status payload into a provider-neutral
 * `SubmissionOutcome`.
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
  // Omit `memoryKb` because the unit of numeric `payload.memory` (bytes vs kilobytes) in
  // LeetCode `/submissions/detail/{id}/check/` is not verified against live captures here.
  const passedTestcases =
    typeof payload.total_correct === 'number' && Number.isSafeInteger(payload.total_correct)
      ? payload.total_correct
      : undefined;
  const totalTestcases =
    typeof payload.total_testcases === 'number' && Number.isSafeInteger(payload.total_testcases)
      ? payload.total_testcases
      : undefined;

  return {
    submissionId,
    status,
    checkedAt,
    ...(runtimeMs !== undefined ? { runtimeMs } : {}),
    ...(passedTestcases !== undefined ? { passedTestcases } : {}),
    ...(totalTestcases !== undefined ? { totalTestcases } : {}),
    detail: DETAIL_BY_STATUS[status],
    ...(rawStatus !== undefined ? { rawStatus } : {}),
  };
}
