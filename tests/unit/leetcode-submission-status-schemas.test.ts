import { describe, expect, it } from 'vitest';
import { RemoteSchemaError } from '../../src/core/errors.js';
import {
  normalizeLeetCodeSubmissionStatus,
  parseLeetCodeSubmissionStatusResponse,
} from '../../src/providers/leetcode/leetcode-submission-status-schemas.js';

const CHECKED_AT = '2026-12-13T15:30:00.000Z';
const SENTINEL_SECRET = 'STATUS_SCHEMA_SECRET_777';

describe('leetcode-submission-status-schemas', () => {
  it('normalizes verified GraphQL Accepted submissionDetails including runtimeMs, memoryKb, and testcase counts', () => {
    const acceptedPayload = parseLeetCodeSubmissionStatusResponse({
      submissionDetails: {
        runtime: 45,
        memory: 47032000,
        statusCode: 10,
        totalCorrect: 65,
        totalTestcases: 65,
        lang: { name: 'java' },
        question: { questionId: '1', titleSlug: 'two-sum' },
        unrelated_extra_field: 'ignored',
      },
    });

    expect(
      normalizeLeetCodeSubmissionStatus({
        submissionId: '2001',
        payload: acceptedPayload,
        checkedAt: CHECKED_AT,
      }),
    ).toEqual({
      submissionId: '2001',
      status: 'accepted',
      checkedAt: CHECKED_AT,
      runtimeMs: 45,
      memoryKb: 47032,
      passedTestcases: 65,
      totalTestcases: 65,
      detail: 'Submission was accepted.',
      rawStatus: '10',
    });

    // Zero runtime and zero/fractional-decimal memory bytes remain valid and convert consistently (1 KB = 1000 bytes).
    const zeroPayload = parseLeetCodeSubmissionStatusResponse({
      submissionDetails: {
        runtime: 0,
        memory: 0,
        statusCode: 10,
        totalCorrect: 1,
        totalTestcases: 1,
      },
    });
    expect(
      normalizeLeetCodeSubmissionStatus({
        submissionId: '2003',
        payload: zeroPayload,
        checkedAt: CHECKED_AT,
      }),
    ).toMatchObject({
      status: 'accepted',
      runtimeMs: 0,
      memoryKb: 0,
    });

    const roundedMemoryPayload = parseLeetCodeSubmissionStatusResponse({
      submissionDetails: {
        runtime: 12,
        memory: 1500,
        statusCode: 10,
        totalCorrect: 1,
        totalTestcases: 1,
      },
    });
    expect(
      normalizeLeetCodeSubmissionStatus({
        submissionId: '2004',
        payload: roundedMemoryPayload,
        checkedAt: CHECKED_AT,
      }).memoryKb,
    ).toBe(2);
  });

  it('normalizes every supported non-Accepted verdict from statusCode', () => {
    const nonAcceptedCases = [
      { statusCode: 11, expected: 'wrong_answer', totalCorrect: 12, totalTestcases: 65 },
      { statusCode: 12, expected: 'memory_limit_exceeded', totalCorrect: 50, totalTestcases: 65 },
      { statusCode: 14, expected: 'time_limit_exceeded', totalCorrect: 30, totalTestcases: 65 },
      { statusCode: 15, expected: 'runtime_error', totalCorrect: 0, totalTestcases: 65 },
      { statusCode: 20, expected: 'compile_error', totalCorrect: null, totalTestcases: null },
    ] as const;

    for (const item of nonAcceptedCases) {
      const payload = parseLeetCodeSubmissionStatusResponse({
        submissionDetails: {
          statusCode: item.statusCode,
          runtime: null,
          memory: null,
          totalCorrect: item.totalCorrect,
          totalTestcases: item.totalTestcases,
          lang: { name: 'java' },
          question: { questionId: '1', titleSlug: 'two-sum' },
        },
      });
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '2002',
        payload,
        checkedAt: CHECKED_AT,
      });

      expect(outcome.status, String(item.statusCode)).toBe(item.expected);
      expect(outcome.rawStatus, String(item.statusCode)).toBe(String(item.statusCode));
      expect(outcome.runtimeMs, String(item.statusCode)).toBeUndefined();
      expect(outcome.memoryKb, String(item.statusCode)).toBeUndefined();
      if (item.totalCorrect === null) {
        expect(outcome.passedTestcases, String(item.statusCode)).toBeUndefined();
        expect(outcome.totalTestcases, String(item.statusCode)).toBeUndefined();
      } else {
        expect(outcome.passedTestcases, String(item.statusCode)).toBe(item.totalCorrect);
        expect(outcome.totalTestcases, String(item.statusCode)).toBe(item.totalTestcases);
      }
    }
  });

  it('maps unknown status codes to unknown and never infers Accepted from runtime or testcase counts alone', () => {
    for (const statusCode of [0, 13, 16, 99]) {
      const payload = parseLeetCodeSubmissionStatusResponse({
        submissionDetails: {
          statusCode,
          runtime: 45,
          memory: 47032000,
          totalCorrect: 65,
          totalTestcases: 65,
        },
      });
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '3001',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status).toBe('unknown');
      expect(outcome.status).not.toBe('accepted');
      expect(outcome.rawStatus).toBe(String(statusCode));
    }
  });

  it('maps contradictory Accepted testcase counts to unknown while preserving valid Accepted outcomes', () => {
    const contradictoryCases = [
      { statusCode: 10, totalCorrect: 4, totalTestcases: 10 },
      { statusCode: 10, totalCorrect: 45, totalTestcases: 42 },
      { statusCode: 10, totalCorrect: 1, totalTestcases: 0 },
      { statusCode: 10, totalCorrect: 0, totalTestcases: 0 },
    ];

    for (const details of contradictoryCases) {
      const payload = parseLeetCodeSubmissionStatusResponse({ submissionDetails: details });
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '4001',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status).toBe('unknown');
    }

    for (const validDetails of [
      { statusCode: 10, totalCorrect: 42, totalTestcases: 42 },
      { statusCode: 10, totalCorrect: 42, totalTestcases: null },
      { statusCode: 10, totalCorrect: null, totalTestcases: 42 },
      { statusCode: 10 },
    ]) {
      const payload = parseLeetCodeSubmissionStatusResponse({ submissionDetails: validDetails });
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '4002',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status).toBe('accepted');
    }
  });

  it('strips unexpected private fields such as submitted code and never exposes them', () => {
    const payload = parseLeetCodeSubmissionStatusResponse({
      submissionDetails: {
        statusCode: 10,
        runtime: 45,
        memory: 47032000,
        totalCorrect: 65,
        totalTestcases: 65,
        code: 'SECRET_SUBMITTED_SOURCE_CODE',
        typedCode: 'SECRET_TYPED_CODE',
        lastTestcase: '[2,7,11,15]\n9',
        expectedOutput: '[0,1]',
        stdOutput: 'SECRET_STDOUT',
      },
    });

    expect(payload).not.toHaveProperty('code');
    expect(payload).not.toHaveProperty('typedCode');
    expect(payload).not.toHaveProperty('lastTestcase');
    expect(payload).not.toHaveProperty('expectedOutput');
    expect(payload).not.toHaveProperty('stdOutput');

    const outcome = normalizeLeetCodeSubmissionStatus({
      submissionId: '5001',
      payload,
      checkedAt: CHECKED_AT,
    });
    const serialized = JSON.stringify(outcome);
    expect(serialized).not.toContain('SECRET_SUBMITTED_SOURCE_CODE');
    expect(serialized).not.toContain('SECRET_TYPED_CODE');
    expect(serialized).not.toContain('SECRET_STDOUT');
    expect(serialized).not.toContain('lastTestcase');
    expect(serialized).not.toContain('expectedOutput');
  });

  it('rejects null submissionDetails, missing required fields, and invalid field types with RemoteSchemaError', () => {
    const malformedPayloads: readonly unknown[] = [
      null,
      undefined,
      'Accepted',
      123,
      [],
      {},
      { ok: true, secret: SENTINEL_SECRET },
      { submissionDetails: null },
      { submissionDetails: {} },
      {
        submissionDetails: {
          runtime: 45,
          memory: 47032000,
          totalCorrect: 65,
          totalTestcases: 65,
        },
      },
      { submissionDetails: { statusCode: null } },
      { submissionDetails: { statusCode: '10' } },
      { submissionDetails: { statusCode: -1 } },
      { submissionDetails: { statusCode: 10.5 } },
      { submissionDetails: { statusCode: Number.MAX_SAFE_INTEGER + 1 } },
      { submissionDetails: { statusCode: 10, runtime: -1 } },
      { submissionDetails: { statusCode: 10, runtime: '45ms' } },
      { submissionDetails: { statusCode: 10, runtime: Number.POSITIVE_INFINITY } },
      { submissionDetails: { statusCode: 10, memory: -10 } },
      { submissionDetails: { statusCode: 10, memory: '47MB' } },
      { submissionDetails: { statusCode: 10, totalCorrect: -1 } },
      { submissionDetails: { statusCode: 10, totalCorrect: 1.5 } },
      { submissionDetails: { statusCode: 10, totalCorrect: '65' } },
      { submissionDetails: { statusCode: 10, totalTestcases: -1 } },
      { submissionDetails: { statusCode: 10, totalTestcases: Number.MAX_SAFE_INTEGER + 1 } },
      { submissionDetails: { statusCode: 10, lang: 'java' } },
      { submissionDetails: { statusCode: 10, lang: {} } },
      { submissionDetails: { statusCode: 10, lang: { name: '   ' } } },
      { submissionDetails: { statusCode: 10, question: { questionId: 1 } } },
      { submissionDetails: { statusCode: 10, question: { questionId: '   ' } } },
      { submissionDetails: { statusCode: 10, question: { questionId: '1', titleSlug: '' } } },
    ];

    for (const bad of malformedPayloads) {
      let caught: unknown;
      try {
        parseLeetCodeSubmissionStatusResponse(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RemoteSchemaError);
      const err = caught as RemoteSchemaError;
      expect(err.code).toBe('REMOTE_SCHEMA_ERROR');
      expect(err.message).not.toContain(SENTINEL_SECRET);
      expect(err.cause).toBeUndefined();
    }
  });
});
