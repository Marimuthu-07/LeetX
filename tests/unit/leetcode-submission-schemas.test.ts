import { describe, expect, it } from 'vitest';
import { RemoteSchemaError } from '../../src/core/errors.js';
import {
  parseLeetCodeSubmissionRejection,
  parseLeetCodeSubmissionResponse,
} from '../../src/providers/leetcode/leetcode-submission-schemas.js';

const SENTINEL_SECRET = 'SCHEMA_SECRET_VALUE_999';

describe('leetcode-submission-schemas', () => {
  it('accepts valid submission response with positive integer submission_id', () => {
    const parsed = parseLeetCodeSubmissionResponse({
      submission_id: 1482910421,
    });
    expect(parsed.submission_id).toBe(1482910421);

    const withExtra = parseLeetCodeSubmissionResponse({
      submission_id: 1,
      extra_field: 'ignored',
    });
    expect(withExtra.submission_id).toBe(1);
  });

  it('rejects missing submission_id and arbitrary HTTP 200 shapes without leaking values', () => {
    const invalidPayloads: readonly unknown[] = [
      null,
      undefined,
      '12345',
      12345,
      true,
      [],
      {},
      { ok: true },
      { status: 'ok' },
      { id: 12345 },
      { submissionId: 12345 },
      { submission_id: undefined, secret: SENTINEL_SECRET },
      { submission_id: null, secret: SENTINEL_SECRET },
    ];

    for (const payload of invalidPayloads) {
      let caught: unknown;
      try {
        parseLeetCodeSubmissionResponse(payload);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(RemoteSchemaError);
      const err = caught as RemoteSchemaError;
      expect(err.code).toBe('REMOTE_SCHEMA_ERROR');
      expect(err.providerId).toBe('leetcode');
      expect(err.message).not.toContain(SENTINEL_SECRET);
      expect(err.cause).toBeUndefined();
    }
  });

  it('rejects non-positive, non-integer, unsafe, or string submission_id values', () => {
    const badIds: readonly unknown[] = [
      0,
      -1,
      -999,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '12345',
      '',
      true,
      {},
      [],
    ];

    for (const submissionId of badIds) {
      expect(() =>
        parseLeetCodeSubmissionResponse({
          submission_id: submissionId,
        }),
      ).toThrow(RemoteSchemaError);
    }
  });

  it('rejects responses containing a non-empty error alongside submission_id', () => {
    expect(() =>
      parseLeetCodeSubmissionResponse({
        submission_id: 12345,
        error: 'You have attempted to run code too soon.',
      }),
    ).toThrow(RemoteSchemaError);
  });

  it('parses explicit remote rejection payloads cleanly and ignores invalid shapes', () => {
    expect(
      parseLeetCodeSubmissionRejection({
        error: '  You have attempted to run code too soon.  ',
      }),
    ).toEqual({
      field: 'error',
      message: 'You have attempted to run code too soon.',
    });

    expect(
      parseLeetCodeSubmissionRejection({
        detail: 'Authentication credentials were not provided.',
      }),
    ).toEqual({
      field: 'detail',
      message: 'Authentication credentials were not provided.',
    });

    expect(parseLeetCodeSubmissionRejection({ error: '   ' })).toBeNull();
    expect(parseLeetCodeSubmissionRejection({ detail: '' })).toBeNull();
    expect(parseLeetCodeSubmissionRejection({ ok: true })).toBeNull();
    expect(parseLeetCodeSubmissionRejection(null)).toBeNull();
    expect(parseLeetCodeSubmissionRejection(['error'])).toBeNull();
    expect(
      parseLeetCodeSubmissionRejection({
        submission_id: 123,
        error: 'ambiguous',
      }),
    ).toBeNull();
  });
});
