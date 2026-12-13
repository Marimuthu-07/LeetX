import { describe, expect, it, vi } from 'vitest';
import {
  InvalidCredentialsError,
  InvalidIdentifierError,
  ProviderConfigurationError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  RemoteSubmissionOutcomeUnknownError,
  SessionExpiredError,
} from '../../src/core/errors.js';
import type { FetchLike } from '../../src/providers/leetcode/leetcode-graphql-client.js';
import {
  buildLeetCodeSubmissionStatusUrl,
  LeetCodeSubmissionStatusClient,
  MAX_SUBMISSION_STATUS_RESPONSE_BYTES,
  type LeetCodeSubmissionStatusRequest,
} from '../../src/providers/leetcode/leetcode-submission-status-client.js';

const SENTINEL_SESSION = 'STATUS_SESSION_SECRET_111';
const SENTINEL_CSRF = 'STATUS_CSRF_SECRET_222';

function makeRequest(
  overrides: Partial<LeetCodeSubmissionStatusRequest> = {},
): LeetCodeSubmissionStatusRequest {
  return {
    submissionId: overrides.submissionId ?? '1482910421',
    credentials: overrides.credentials ?? {
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    },
  };
}

function assertNoSecretsInError(error: unknown): void {
  const errObj = error as { stack?: string; cause?: unknown };
  expect(String(error)).not.toContain(SENTINEL_SESSION);
  expect(String(error)).not.toContain(SENTINEL_CSRF);
  expect(errObj.stack ?? '').not.toContain(SENTINEL_SESSION);
  expect(errObj.stack ?? '').not.toContain(SENTINEL_CSRF);
  expect(errObj.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(SENTINEL_SESSION);
  expect(JSON.stringify(error)).not.toContain(SENTINEL_CSRF);
}

describe('LeetCodeSubmissionStatusClient', () => {
  it('enforces positive timeout configuration and builds the fixed HTTPS check URL', () => {
    expect(() => new LeetCodeSubmissionStatusClient({ timeoutMs: 0 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeSubmissionStatusClient({ timeoutMs: -5 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeSubmissionStatusClient({ timeoutMs: Number.NaN })).toThrow(
      ProviderConfigurationError,
    );

    expect(buildLeetCodeSubmissionStatusUrl('  1482910421 ')).toEqual({
      submissionId: '1482910421',
      url: 'https://leetcode.com/submissions/detail/1482910421/check/',
      referer: 'https://leetcode.com/submissions/detail/1482910421/',
    });
  });

  it('sends a single GET request with manual redirect, expected headers/cookies, and no body', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({
          state: 'SUCCESS',
          status_code: 10,
          status_msg: 'Accepted',
          run_success: true,
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    });

    const client = new LeetCodeSubmissionStatusClient({
      fetch: fetchMock,
      userAgent: 'LeetX-Status-Test/1.0',
    });

    const result = await client.check(makeRequest({ submissionId: '  123456 ' }));
    expect(result.submissionId).toBe('123456');
    expect(result.payload.status_msg).toBe('Accepted');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://leetcode.com/submissions/detail/123456/check/');
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('manual');
    expect(init?.body).toBeUndefined();

    const headers = init?.headers as Record<string, string>;
    expect(headers['Accept']).toBe('application/json');
    expect(headers['Origin']).toBe('https://leetcode.com');
    expect(headers['Referer']).toBe('https://leetcode.com/submissions/detail/123456/');
    expect(headers['User-Agent']).toBe('LeetX-Status-Test/1.0');
    expect(headers['Cookie']).toBe(
      `LEETCODE_SESSION=${SENTINEL_SESSION}; csrftoken=${SENTINEL_CSRF}`,
    );
    expect(headers['x-csrftoken']).toBe(SENTINEL_CSRF);
  });

  it('validates submissionId and credential token format before calling fetch', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const client = new LeetCodeSubmissionStatusClient({ fetch: fetchMock });

    for (const badId of [
      '',
      '   ',
      '0',
      '-1',
      '01',
      '1.5',
      'abc',
      '123/../456',
      '123?foo=bar',
      String(Number.MAX_SAFE_INTEGER + 1),
    ]) {
      await expect(client.check(makeRequest({ submissionId: badId }))).rejects.toThrow(
        InvalidIdentifierError,
      );
    }

    await expect(
      client.check(
        makeRequest({
          credentials: { leetcodeSession: `bad;${SENTINEL_SESSION}`, csrfToken: SENTINEL_CSRF },
        }),
      ),
    ).rejects.toThrow(InvalidCredentialsError);

    await expect(
      client.check(
        makeRequest({
          credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: `bad\n${SENTINEL_CSRF}` },
        }),
      ),
    ).rejects.toThrow(InvalidCredentialsError);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects redirects (302 and opaqueredirect) with RemoteProviderUnavailableError without following or reading body', async () => {
    const cancelSpy = vi.fn(async () => {});
    const getReaderSpy = vi.fn();
    const redirectResponse = {
      type: 'basic',
      status: 302,
      headers: new Headers({
        location: `https://leetcode.com/accounts/login/?token=${SENTINEL_SESSION}`,
      }),
      body: {
        locked: false,
        cancel: cancelSpy,
        getReader: getReaderSpy,
      },
    } as unknown as Response;

    const fetch302 = vi.fn<FetchLike>(async () => redirectResponse);
    const err302 = await new LeetCodeSubmissionStatusClient({ fetch: fetch302 })
      .check(makeRequest())
      .catch((e: unknown) => e);

    expect(fetch302).toHaveBeenCalledTimes(1);
    expect(getReaderSpy).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(err302).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(err302).not.toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect(err302).not.toBeInstanceOf(SessionExpiredError);
    expect((err302 as RemoteProviderUnavailableError).httpStatus).toBe(302);
    assertNoSecretsInError(err302);

    const opaqueRedirect = {
      type: 'opaqueredirect',
      status: 0,
      headers: new Headers(),
      body: null,
    } as unknown as Response;

    const fetchOpaque = vi.fn<FetchLike>(async () => opaqueRedirect);
    const opaqueErr = await new LeetCodeSubmissionStatusClient({ fetch: fetchOpaque })
      .check(makeRequest())
      .catch((e: unknown) => e);

    expect(fetchOpaque).toHaveBeenCalledTimes(1);
    expect(opaqueErr).toBeInstanceOf(RemoteProviderUnavailableError);
    expect((opaqueErr as RemoteProviderUnavailableError).httpStatus).toBeUndefined();
    assertNoSecretsInError(opaqueErr);
  });

  it('classifies Cloudflare challenges as RemoteChallengeError and ordinary HTML accurately', async () => {
    const challengeCases = [
      new Response(`<!DOCTYPE html><html><title>Just a moment...</title>${SENTINEL_SESSION}</html>`, {
        status: 403,
        headers: { 'content-type': 'text/html' },
      }),
      new Response('challenge', {
        status: 403,
        headers: { 'content-type': 'text/plain', 'cf-mitigated': 'challenge' },
      }),
      new Response('<html><body>Attention Required! | Cloudflare</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
      new Response('Attention Required! | Cloudflare cf-browser-verification', {
        status: 403,
        headers: { 'content-type': 'text/plain' },
      }),
      new Response('Just a moment... challenge-platform', {
        status: 503,
        headers: { 'content-type': 'text/plain' },
      }),
    ];

    for (const res of challengeCases) {
      const fetchMock = vi.fn<FetchLike>(async () => res);
      const err = await new LeetCodeSubmissionStatusClient({ fetch: fetchMock })
        .check(makeRequest())
        .catch((e: unknown) => e);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(RemoteChallengeError);
      expect(err).not.toBeInstanceOf(SessionExpiredError);
      assertNoSecretsInError(err);
    }

    // Ordinary HTML 200 -> RemoteSchemaError; ordinary HTML 403 -> RemoteProviderUnavailableError
    const ordinary200Err = await new LeetCodeSubmissionStatusClient({
      fetch: async () =>
        new Response(`<!DOCTYPE html><html><body>Detail ${SENTINEL_SESSION}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    })
      .check(makeRequest())
      .catch((e: unknown) => e);
    expect(ordinary200Err).toBeInstanceOf(RemoteSchemaError);
    expect(ordinary200Err).not.toBeInstanceOf(RemoteChallengeError);
    assertNoSecretsInError(ordinary200Err);

    const ordinary403Err = await new LeetCodeSubmissionStatusClient({
      fetch: async () =>
        new Response(`<!DOCTYPE html><html><body>Forbidden ${SENTINEL_SESSION}</body></html>`, {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
    })
      .check(makeRequest())
      .catch((e: unknown) => e);
    expect(ordinary403Err).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(ordinary403Err).not.toBeInstanceOf(RemoteChallengeError);
    expect(ordinary403Err).not.toBeInstanceOf(SessionExpiredError);
    assertNoSecretsInError(ordinary403Err);
  });

  it('does not misclassify valid 2xx JSON responses containing Cloudflare challenge phrases in output fields', async () => {
    const challengePhrases = [
      'just a moment',
      'cf-browser-verification',
      'challenge-platform',
      'attention required! | cloudflare',
      'enable javascript and cookies to continue',
      '_cf_chl_opt',
    ];

    for (const phrase of challengePhrases) {
      const fetchMock = vi.fn<FetchLike>(async () => {
        return new Response(
          JSON.stringify({
            state: 'SUCCESS',
            status_code: 11,
            status_msg: 'Wrong Answer',
            run_success: true,
            code_output: phrase,
            std_output: `program output: ${phrase}`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const res = await new LeetCodeSubmissionStatusClient({ fetch: fetchMock }).check(
        makeRequest(),
      );
      expect(res.payload.status_msg, phrase).toBe('Wrong Answer');
      expect(fetchMock, phrase).toHaveBeenCalledTimes(1);
    }
  });

  it('classifies HTTP 429, conclusive expired-session, non-conclusive 401/403, and HTTP 5xx', async () => {
    const rateLimitErr = await new LeetCodeSubmissionStatusClient({
      fetch: async () => new Response(`Too Many Requests ${SENTINEL_SESSION}`, { status: 429 }),
    })
      .check(makeRequest())
      .catch((e: unknown) => e);
    expect(rateLimitErr).toBeInstanceOf(RemoteRateLimitError);
    expect((rateLimitErr as RemoteRateLimitError).httpStatus).toBe(429);
    assertNoSecretsInError(rateLimitErr);

    for (const expiredRes of [
      new Response(JSON.stringify({ detail: 'Authentication credentials were not provided.' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify({ data: { userStatus: { isSignedIn: false, username: '' } } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    ]) {
      const err = await new LeetCodeSubmissionStatusClient({ fetch: async () => expiredRes })
        .check(makeRequest())
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SessionExpiredError);
      assertNoSecretsInError(err);
    }

    for (const [status, body] of [
      [401, JSON.stringify({ detail: `Unauthorized ${SENTINEL_SESSION}` })],
      [403, JSON.stringify({ detail: `Forbidden ${SENTINEL_CSRF}` })],
      [502, `Bad Gateway ${SENTINEL_SESSION}`],
    ] as const) {
      const err = await new LeetCodeSubmissionStatusClient({
        fetch: async () =>
          new Response(body, { status, headers: { 'content-type': 'application/json' } }),
      })
        .check(makeRequest())
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteProviderUnavailableError);
      expect(err).not.toBeInstanceOf(SessionExpiredError);
      expect(err).not.toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
      expect((err as RemoteProviderUnavailableError).httpStatus).toBe(status);
      assertNoSecretsInError(err);
    }
  });

  it('classifies network failures, fetch timeout, and body-read timeout as RemoteProviderUnavailableError (never RemoteSubmissionOutcomeUnknownError)', async () => {
    const netErr = await new LeetCodeSubmissionStatusClient({
      fetch: async () => {
        throw new Error(`ECONNREFUSED ${SENTINEL_SESSION}`);
      },
    })
      .check(makeRequest())
      .catch((e: unknown) => e);
    expect(netErr).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(netErr).not.toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    assertNoSecretsInError(netErr);

    const fetchTimeoutMock = vi.fn<FetchLike>(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error(`aborted ${SENTINEL_SESSION}`);
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const timeoutErr = await new LeetCodeSubmissionStatusClient({
      fetch: fetchTimeoutMock,
      timeoutMs: 20,
    })
      .check(makeRequest())
      .catch((e: unknown) => e);
    expect(fetchTimeoutMock).toHaveBeenCalledTimes(1);
    expect(timeoutErr).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(timeoutErr).not.toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect((timeoutErr as RemoteProviderUnavailableError).message).toContain('timed out');
    assertNoSecretsInError(timeoutErr);

    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    let cancelCalls = 0;
    const stalledBodyFetch = vi.fn<FetchLike>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controllers.push(controller);
        },
        cancel() {
          cancelCalls += 1;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      const bodyTimeoutErr = await new LeetCodeSubmissionStatusClient({
        fetch: stalledBodyFetch,
        timeoutMs: 20,
      })
        .check(makeRequest())
        .catch((e: unknown) => e);

      expect(stalledBodyFetch).toHaveBeenCalledTimes(1);
      expect(cancelCalls).toBe(1);
      expect(bodyTimeoutErr).toBeInstanceOf(RemoteProviderUnavailableError);
      expect(bodyTimeoutErr).not.toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
      expect((bodyTimeoutErr as RemoteProviderUnavailableError).message).toContain('Timed out');
      assertNoSecretsInError(bodyTimeoutErr);
    } finally {
      for (const controller of controllers) {
        try {
          controller.close();
        } catch {
          // Ignore if already closed.
        }
      }
    }
  });

  it('classifies malformed JSON, non-JSON content types, and invalid payloads as RemoteSchemaError', async () => {
    const badResponses = [
      new Response(`{broken ${SENTINEL_SESSION}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      new Response('{"state":"PENDING"}', {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      }),
      new Response(JSON.stringify({ ok: true, token: SENTINEL_CSRF }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ];

    for (const res of badResponses) {
      const fetchMock = vi.fn<FetchLike>(async () => res);
      const err = await new LeetCodeSubmissionStatusClient({ fetch: fetchMock })
        .check(makeRequest())
        .catch((e: unknown) => e);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(RemoteSchemaError);
      assertNoSecretsInError(err);
    }
  });

  it('accepts responses just below MAX_SUBMISSION_STATUS_RESPONSE_BYTES and cancels/rejects oversized responses with RemoteSchemaError', async () => {
    // 1. Just below the 1 MiB byte limit -> accepted
    const prefix = '{"state":"PENDING","pad":"';
    const suffix = '"}';
    const padBytes = MAX_SUBMISSION_STATUS_RESPONSE_BYTES - prefix.length - suffix.length - 1;
    const nearLimitPayload = `${prefix}${'a'.repeat(padBytes)}${suffix}`;
    expect(Buffer.byteLength(nearLimitPayload, 'utf8')).toBe(
      MAX_SUBMISSION_STATUS_RESPONSE_BYTES - 1,
    );

    const okClient = new LeetCodeSubmissionStatusClient({
      fetch: async () =>
        new Response(nearLimitPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const okResult = await okClient.check(makeRequest());
    expect(okResult.payload.state).toBe('PENDING');

    // 2. Streamed response exceeding 1 MiB -> cancels stream, releases lock, throws RemoteSchemaError
    let cancelCalls = 0;
    let streamRef: ReadableStream<Uint8Array> | undefined;
    const overLimitChunk = new Uint8Array(MAX_SUBMISSION_STATUS_RESPONSE_BYTES / 2 + 1).fill(0x61);
    const marker = `OVERSIZED_BODY_MARKER_${SENTINEL_SESSION}`;
    const firstChunk = new TextEncoder().encode(`{"state":"PENDING","secret":"${marker}","a":"`);

    const oversizedFetch = vi.fn<FetchLike>(async () => {
      const pendingChunks = [firstChunk, overLimitChunk, overLimitChunk];
      streamRef = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = pendingChunks.shift();
          if (next) {
            controller.enqueue(next);
          }
        },
        cancel() {
          cancelCalls += 1;
        },
      });
      return new Response(streamRef, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const oversizedErr = await new LeetCodeSubmissionStatusClient({ fetch: oversizedFetch })
      .check(makeRequest())
      .catch((e: unknown) => e);

    expect(oversizedFetch).toHaveBeenCalledTimes(1);
    expect(cancelCalls).toBe(1);
    expect(streamRef?.locked).toBe(false);
    expect(oversizedErr).toBeInstanceOf(RemoteSchemaError);
    expect(oversizedErr).not.toBeInstanceOf(RemoteProviderUnavailableError);
    expect((oversizedErr as RemoteSchemaError).message).not.toContain('OVERSIZED_BODY_MARKER');
    assertNoSecretsInError(oversizedErr);

    // 3. Multi-byte UTF-8 streamed response: JS string length < 1 MiB, UTF-8 byte length > 1 MiB
    let utf8CancelCalls = 0;
    let utf8Stream: ReadableStream<Uint8Array> | undefined;
    const rocketChunk = new TextEncoder().encode('🚀'.repeat(150_000)); // 600,000 bytes, 300,000 JS chars
    const utf8Err = await new LeetCodeSubmissionStatusClient({
      fetch: async () => {
        const pendingChunks = [rocketChunk, rocketChunk];
        utf8Stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            const next = pendingChunks.shift();
            if (next) {
              controller.enqueue(next);
            }
          },
          cancel() {
            utf8CancelCalls += 1;
          },
        });
        return new Response(utf8Stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    })
      .check(makeRequest())
      .catch((e: unknown) => e);

    expect(utf8CancelCalls).toBe(1);
    expect(utf8Stream?.locked).toBe(false);
    expect(utf8Err).toBeInstanceOf(RemoteSchemaError);
    assertNoSecretsInError(utf8Err);

    // 4. response.body === null returns empty string without calling response.text() -> RemoteSchemaError
    const textSpy = vi.fn(async () => `${'x'.repeat(MAX_SUBMISSION_STATUS_RESPONSE_BYTES + 1)}${SENTINEL_SESSION}`);
    const nullBodyResponse = {
      type: 'basic',
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: textSpy,
    } as unknown as Response;

    const nullBodyErr = await new LeetCodeSubmissionStatusClient({
      fetch: async () => nullBodyResponse,
    })
      .check(makeRequest())
      .catch((e: unknown) => e);

    expect(textSpy).not.toHaveBeenCalled();
    expect(nullBodyErr).toBeInstanceOf(RemoteSchemaError);
    assertNoSecretsInError(nullBodyErr);
  });
});
