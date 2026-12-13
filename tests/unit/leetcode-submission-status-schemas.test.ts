import { describe, expect, it } from 'vitest';
import { RemoteSchemaError } from '../../src/core/errors.js';
import {
  normalizeLeetCodeSubmissionStatus,
  parseLeetCodeSubmissionStatusResponse,
} from '../../src/providers/leetcode/leetcode-submission-status-schemas.js';

const CHECKED_AT = '2026-12-13T15:30:00.000Z';
const SENTINEL_SECRET = 'STATUS_SCHEMA_SECRET_777';

describe('leetcode-submission-status-schemas', () => {
  it('normalizes pending and started/processing states without requiring optional metrics', () => {
    const pendingPayload = parseLeetCodeSubmissionStatusResponse({
      state: 'PENDING',
    });
    expect(
      normalizeLeetCodeSubmissionStatus({
        submissionId: '1001',
        payload: pendingPayload,
        checkedAt: CHECKED_AT,
      }),
    ).toEqual({
      submissionId: '1001',
      status: 'pending',
      checkedAt: CHECKED_AT,
      detail: 'Submission is queued and pending evaluation.',
      rawStatus: 'PENDING',
    });

    for (const startedState of ['STARTED', 'RUNNING']) {
      const startedPayload = parseLeetCodeSubmissionStatusResponse({
        state: startedState,
        status_msg: null,
        runtime: null,
        memory: null,
        total_correct: null,
        total_testcases: null,
      });
      expect(
        normalizeLeetCodeSubmissionStatus({
          submissionId: '1002',
          payload: startedPayload,
          checkedAt: CHECKED_AT,
        }),
      ).toEqual({
        submissionId: '1002',
        status: 'processing',
        checkedAt: CHECKED_AT,
        detail: 'Submission is currently being evaluated.',
        rawStatus: startedState,
      });
    }

    const consistentNonTerminalCases = [
      { state: 'PENDING', status_msg: 'Pending', expected: 'pending', rawStatus: 'Pending' },
      { state: 'STARTED', status_msg: 'Started', expected: 'processing', rawStatus: 'Started' },
      { state: 'RUNNING', status_msg: 'Running', expected: 'processing', rawStatus: 'Running' },
    ] as const;

    for (const item of consistentNonTerminalCases) {
      const payload = parseLeetCodeSubmissionStatusResponse({
        state: item.state,
        status_msg: item.status_msg,
      });
      expect(
        normalizeLeetCodeSubmissionStatus({
          submissionId: '1003',
          payload,
          checkedAt: CHECKED_AT,
        }),
      ).toEqual({
        submissionId: '1003',
        status: item.expected,
        checkedAt: CHECKED_AT,
        detail:
          item.expected === 'pending'
            ? 'Submission is queued and pending evaluation.'
            : 'Submission is currently being evaluated.',
        rawStatus: item.rawStatus,
      });
    }
  });

  it('normalizes all explicit terminal verdicts, maps verified metrics, and omits unverified memoryKb', () => {
    const acceptedPayload = parseLeetCodeSubmissionStatusResponse({
      state: 'SUCCESS',
      status_code: 10,
      status_msg: 'Accepted',
      run_success: true,
      total_correct: 63,
      total_testcases: 63,
      runtime: 14,
      memory: 16500000,
      unrelated_extra_field: 'ignored',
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
      runtimeMs: 14,
      passedTestcases: 63,
      totalTestcases: 63,
      detail: 'Submission was accepted.',
      rawStatus: 'Accepted',
    });

    const terminalCases = [
      { status_code: 11, status_msg: 'Wrong Answer', expected: 'wrong_answer' },
      { status_code: 14, status_msg: 'Time Limit Exceeded', expected: 'time_limit_exceeded' },
      { status_code: 12, status_msg: 'Memory Limit Exceeded', expected: 'memory_limit_exceeded' },
      { status_code: 15, status_msg: 'Runtime Error', expected: 'runtime_error' },
      { status_code: 20, status_msg: 'Compile Error', expected: 'compile_error' },
      { status_code: undefined, status_msg: 'Internal Error', expected: 'internal_error' },
    ] as const;

    for (const item of terminalCases) {
      const payload = parseLeetCodeSubmissionStatusResponse({
        state: 'SUCCESS',
        ...(item.status_code !== undefined ? { status_code: item.status_code } : {}),
        status_msg: item.status_msg,
      });
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '2002',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status, item.status_msg).toBe(item.expected);
      expect(outcome.rawStatus, item.status_msg).toBe(item.status_msg);
      expect(outcome.runtimeMs, item.status_msg).toBeUndefined();
      expect(outcome.memoryKb, item.status_msg).toBeUndefined();
      expect(outcome.passedTestcases, item.status_msg).toBeUndefined();
      expect(outcome.totalTestcases, item.status_msg).toBeUndefined();
    }
  });

  it('does not infer acceptance from generic SUCCESS state or unmapped numeric/verdict codes (including 13 and 16)', () => {
    for (const nonAccepted of [
      { state: 'SUCCESS' },
      { state: 'SUCCESS', run_success: true },
      { state: 'SUCCESS', status_msg: 'Output Limit Exceeded' },
      { state: 'SUCCESS', status_code: 13 },
      { state: 'SUCCESS', status_code: 13, status_msg: 'Output Limit Exceeded' },
      { state: 'SUCCESS', status_code: 13, status_msg: 'Accepted' },
      { state: 'SUCCESS', status_code: 13, status_msg: 'Wrong Answer' },
      { state: 'SUCCESS', status_code: 16 },
      { state: 'SUCCESS', status_msg: 'Custom Future Verdict' },
      { state: 'SUCCESS', status_code: 99 },
    ]) {
      const payload = parseLeetCodeSubmissionStatusResponse(nonAccepted);
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '3001',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status).toBe('unknown');
      expect(outcome.status).not.toBe('accepted');
    }

    const unrecognizedVerdict = parseLeetCodeSubmissionStatusResponse({
      state: 'SUCCESS',
      status_msg: 'Output Limit Exceeded',
    });
    expect(
      normalizeLeetCodeSubmissionStatus({
        submissionId: '3002',
        payload: unrecognizedVerdict,
        checkedAt: CHECKED_AT,
      }).rawStatus,
    ).toBe('Output Limit Exceeded');
  });

  it('maps contradictory state/verdict combinations to unknown instead of guessing', () => {
    const contradictoryCases = [
      { state: 'PENDING', status_msg: 'Accepted' },
      { state: 'PENDING', status_msg: 'Accepted', status_code: 10 },
      { state: 'PENDING', status_msg: 'Running' },
      { state: 'PENDING', status_msg: 'Unfamiliar Status' },
      { state: 'STARTED', status_msg: 'Wrong Answer', status_code: 11 },
      { state: 'RUNNING', status_msg: 'Wrong Answer' },
      { state: 'RUNNING', status_msg: 'Pending' },
      { state: 'FAILURE', status_msg: 'Accepted', status_code: 10 },
      { state: 'SUCCESS', status_msg: 'Accepted', status_code: 11 },
      { state: 'SUCCESS', status_msg: 'Wrong Answer', status_code: 10 },
      { state: 'SUCCESS', status_msg: 'Accepted', status_code: 10, run_success: false },
      {
        state: 'SUCCESS',
        status_msg: 'Accepted',
        status_code: 10,
        run_success: true,
        total_correct: 4,
        total_testcases: 10,
      },
      {
        state: 'SUCCESS',
        status_msg: 'Accepted',
        status_code: 10,
        run_success: true,
        total_correct: 45,
        total_testcases: 42,
      },
      {
        state: 'SUCCESS',
        status_msg: 'Accepted',
        status_code: 10,
        run_success: true,
        total_correct: 1,
        total_testcases: 0,
      },
      {
        state: 'SUCCESS',
        status_msg: 'Accepted',
        status_code: 10,
        run_success: true,
        total_correct: 0,
        total_testcases: 0,
      },
      { state: 'SUCCESS', status_msg: 'Unknown Verdict', status_code: 10 },
    ];

    for (const raw of contradictoryCases) {
      const payload = parseLeetCodeSubmissionStatusResponse(raw);
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '4001',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status).toBe('unknown');
    }

    // Accepted with matching counts (42/42) or either count absent preserves accepted verdict.
    for (const validAccepted of [
      { state: 'SUCCESS', status_msg: 'Accepted', status_code: 10, total_correct: 42, total_testcases: 42 },
      { state: 'SUCCESS', status_msg: 'Accepted', status_code: 10, total_correct: 42 },
      { state: 'SUCCESS', status_msg: 'Accepted', status_code: 10, total_testcases: 42 },
    ]) {
      const payload = parseLeetCodeSubmissionStatusResponse(validAccepted);
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '4002',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status).toBe('accepted');
    }
  });

  it('omits unsafe or unbounded rawStatus strings without throwing on structurally valid payloads', () => {
    const unsafeRawValues = [
      'A'.repeat(200),
      'Status\r\nInjected: header',
      '<script>alert(1)</script>',
      'status;LEETCODE_SESSION=secret',
    ];

    for (const unsafe of unsafeRawValues) {
      const payload = parseLeetCodeSubmissionStatusResponse({
        state: 'SUCCESS',
        status_msg: unsafe,
      });
      const outcome = normalizeLeetCodeSubmissionStatus({
        submissionId: '5001',
        payload,
        checkedAt: CHECKED_AT,
      });
      expect(outcome.status).toBe('unknown');
      expect(outcome.rawStatus).toBeUndefined();
    }
  });

  it('rejects malformed structures, missing status indicators, and invalid/negative metrics with RemoteSchemaError', () => {
    const malformedPayloads: readonly unknown[] = [
      null,
      undefined,
      'Accepted',
      123,
      [],
      {},
      { ok: true, secret: SENTINEL_SECRET },
      { state: '' },
      { state: 123 },
      { state: 'SUCCESS', status_msg: 42 },
      { state: 'SUCCESS', status_code: '10' },
      { state: 'SUCCESS', status_code: -1 },
      { state: 'SUCCESS', run_success: 'true' },
      { state: 'SUCCESS', status_msg: 'Accepted', runtime: -1 },
      { state: 'SUCCESS', status_msg: 'Accepted', runtime: '14ms' },
      { state: 'SUCCESS', status_msg: 'Accepted', runtime: Number.POSITIVE_INFINITY },
      { state: 'SUCCESS', status_msg: 'Accepted', memory: -10 },
      { state: 'SUCCESS', status_msg: 'Accepted', memory: '16MB' },
      { state: 'SUCCESS', status_msg: 'Accepted', total_correct: -1 },
      { state: 'SUCCESS', status_msg: 'Accepted', total_correct: 1.5 },
      { state: 'SUCCESS', status_msg: 'Accepted', total_correct: '5' },
      { state: 'SUCCESS', status_msg: 'Accepted', total_testcases: -1 },
      { state: 'SUCCESS', status_msg: 'Accepted', total_testcases: Number.MAX_SAFE_INTEGER + 1 },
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
