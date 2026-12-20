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
import {
  DEFAULT_LEETCODE_MAX_RESPONSE_BYTES,
  LEETCODE_GRAPHQL_ENDPOINT,
  LEETCODE_REFERER,
  LeetCodeGraphQLClient,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-graphql-client.js';
import { LEETCODE_SUBMISSION_DETAILS_QUERY } from '../../src/providers/leetcode/leetcode-graphql-queries.js';
import {
  LeetCodeSubmissionStatusClient,
  MAX_SUBMISSION_STATUS_RESPONSE_BYTES,
  type LeetCodeSubmissionStatusClientOptions,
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

function makeVerifiedAcceptedGraphQLResponse(): Record<string, unknown> {
  return {
    data: {
      submissionDetails: {
        runtime: 45,
        memory: 47032000,
        statusCode: 10,
        totalCorrect: 65,
        totalTestcases: 65,
        lang: { name: 'java' },
        question: { questionId: '1', titleSlug: 'two-sum' },
      },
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
  it('enforces positive timeout configuration', () => {
    expect(() => new LeetCodeSubmissionStatusClient({ timeoutMs: 0 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeSubmissionStatusClient({ timeoutMs: -5 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeSubmissionStatusClient({ timeoutMs: Number.NaN })).toThrow(
      ProviderConfigurationError,
    );
  });

  it('sends a single GraphQL POST to the fixed endpoint with manual redirect, auth headers, and minimal submissionDetails query', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(JSON.stringify(makeVerifiedAcceptedGraphQLResponse()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new LeetCodeSubmissionStatusClient({
      fetch: fetchMock,
      userAgent: 'LeetX-Status-Test/1.0',
    });

    const result = await client.check(makeRequest({ submissionId: '  123456 ' }));
    expect(result.submissionId).toBe('123456');
    expect(result.payload).toEqual({
      runtime: 45,
      memory: 47032000,
      statusCode: 10,
      totalCorrect: 65,
      totalTestcases: 65,
      lang: { name: 'java' },
      question: { questionId: '1', titleSlug: 'two-sum' },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(LEETCODE_GRAPHQL_ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');

    const headers = init?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Accept']).toBe('application/json');
    expect(headers['Referer']).toBe(LEETCODE_REFERER);
    expect(headers['User-Agent']).toBe('LeetX-Status-Test/1.0');
    expect(headers['Cookie']).toBe(
      `LEETCODE_SESSION=${SENTINEL_SESSION}; csrftoken=${SENTINEL_CSRF}`,
    );
    expect(headers['x-csrftoken']).toBe(SENTINEL_CSRF);

    const parsedBody = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    expect(parsedBody).toEqual({
      query: LEETCODE_SUBMISSION_DETAILS_QUERY,
      variables: { submissionId: '123456' },
    });

    // Ensure submitted code and other private fields are never requested.
    for (const forbiddenField of [
      'code',
      'typedCode',
      'lastTestcase',
      'expectedOutput',
      'codeOutput',
      'stdOutput',
      'compileError',
      'runtimeError',
      'fullCompileError',
    ]) {
      expect(parsedBody.query).not.toMatch(new RegExp(`\\b${forbiddenField}\\b`));
    }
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

  it('does not misclassify valid 2xx GraphQL JSON responses containing Cloudflare challenge phrases', async () => {
    const challengePhrases = [
      'just-a-moment',
      'cf-browser-verification',
      'challenge-platform',
      'attention-required-cloudflare',
      'enable-javascript-and-cookies',
      '_cf_chl_opt',
    ];

    for (const phrase of challengePhrases) {
      const fetchMock = vi.fn<FetchLike>(async () => {
        return new Response(
          JSON.stringify({
            data: {
              submissionDetails: {
                statusCode: 11,
                runtime: 12,
                memory: 15000000,
                totalCorrect: 1,
                totalTestcases: 10,
                question: { questionId: '1', titleSlug: phrase },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const res = await new LeetCodeSubmissionStatusClient({ fetch: fetchMock }).check(
        makeRequest(),
      );
      expect(res.payload.statusCode, phrase).toBe(11);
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
      expect((bodyTimeoutErr as RemoteProviderUnavailableError).message).toContain('timed out');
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

  it('classifies GraphQL errors, null submissionDetails, malformed JSON, non-JSON content types, and invalid payloads as RemoteSchemaError', async () => {
    const badResponses = [
      new Response(`{broken ${SENTINEL_SESSION}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify(makeVerifiedAcceptedGraphQLResponse()), {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      }),
      new Response(
        JSON.stringify({
          errors: [{ message: `Submission lookup failed ${SENTINEL_SESSION}` }],
          data: { submissionDetails: null },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
      new Response(
        JSON.stringify({
          data: { submissionDetails: null },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
      new Response(JSON.stringify({ data: {}, token: SENTINEL_CSRF }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(
        JSON.stringify({
          data: {
            submissionDetails: {
              runtime: 45,
              memory: 47032000,
            },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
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
    expect(MAX_SUBMISSION_STATUS_RESPONSE_BYTES).toBe(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES);
    // 1. Just below the 1 MiB byte limit -> accepted
    const prefix = '{"data":{"submissionDetails":{"statusCode":10,"pad":"';
    const suffix = '"}}}';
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
    expect(okResult.payload.statusCode).toBe(10);

    // 2. Streamed response exceeding 1 MiB -> cancels stream, releases lock, throws RemoteSchemaError
    let cancelCalls = 0;
    let streamRef: ReadableStream<Uint8Array> | undefined;
    const overLimitChunk = new Uint8Array(MAX_SUBMISSION_STATUS_RESPONSE_BYTES / 2 + 1).fill(0x61);
    const marker = `OVERSIZED_BODY_MARKER_${SENTINEL_SESSION}`;
    const firstChunk = new TextEncoder().encode(
      `{"data":{"submissionDetails":{"statusCode":10,"secret":"${marker}","a":"`,
    );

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

  it('ignores any runtime-injected client option and always enforces MAX_SUBMISSION_STATUS_RESPONSE_BYTES', async () => {
    let cancelCalls = 0;
    const overLimitChunk = new Uint8Array(MAX_SUBMISSION_STATUS_RESPONSE_BYTES + 64).fill(0x61);
    const oversizedFetch = vi.fn<FetchLike>(async () => {
      const pending = [overLimitChunk, overLimitChunk];
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = pending.shift();
          if (next) {
            controller.enqueue(next);
          }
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

    const unconfiguredClient = new LeetCodeGraphQLClient({ fetch: oversizedFetch });
    const statusClient = new LeetCodeSubmissionStatusClient({
      client: unconfiguredClient,
      fetch: oversizedFetch,
    } as unknown as LeetCodeSubmissionStatusClientOptions);

    const err = await statusClient.check(makeRequest()).catch((e: unknown) => e);
    expect(oversizedFetch).toHaveBeenCalledTimes(1);
    expect(cancelCalls).toBe(1);
    expect(err).toBeInstanceOf(RemoteSchemaError);
    assertNoSecretsInError(err);
  });

  it('retains specific classification for oversized cf-mitigated challenges and oversized HTTP 429 responses without weakening size limits', async () => {
    // 1. Oversized response with cf-mitigated: challenge cancels body without reading and throws RemoteChallengeError
    let cfReaderCalled = false;
    let cfCancelCalls = 0;
    const cfChallengeResponse = {
      type: 'basic',
      status: 403,
      headers: new Headers({
        'content-type': 'text/html',
        'cf-mitigated': 'challenge',
      }),
      body: {
        locked: false,
        cancel: async () => {
          cfCancelCalls += 1;
        },
        getReader: () => {
          cfReaderCalled = true;
          throw new Error('Should not read cf-mitigated challenge body');
        },
      },
    } as unknown as Response;

    const cfErr = await new LeetCodeSubmissionStatusClient({
      fetch: async () => cfChallengeResponse,
    })
      .check(makeRequest())
      .catch((e: unknown) => e);

    expect(cfReaderCalled).toBe(false);
    expect(cfCancelCalls).toBe(1);
    expect(cfErr).toBeInstanceOf(RemoteChallengeError);
    assertNoSecretsInError(cfErr);

    // 2. Oversized HTTP 429 cancels stream at 1 MiB and still classifies as RemoteRateLimitError
    let rateCancelCalls = 0;
    let rateStreamRef: ReadableStream<Uint8Array> | undefined;
    const overChunk = new Uint8Array(MAX_SUBMISSION_STATUS_RESPONSE_BYTES / 2 + 1).fill(0x78);
    const rateErr = await new LeetCodeSubmissionStatusClient({
      fetch: async () => {
        const pending = [overChunk, overChunk, overChunk];
        rateStreamRef = new ReadableStream<Uint8Array>({
          pull(controller) {
            const next = pending.shift();
            if (next) {
              controller.enqueue(next);
            }
          },
          cancel() {
            rateCancelCalls += 1;
          },
        });
        return new Response(rateStreamRef, {
          status: 429,
          headers: { 'content-type': 'text/plain' },
        });
      },
    })
      .check(makeRequest())
      .catch((e: unknown) => e);

    expect(rateCancelCalls).toBe(1);
    expect(rateStreamRef?.locked).toBe(false);
    expect(rateErr).toBeInstanceOf(RemoteRateLimitError);
    expect((rateErr as RemoteRateLimitError).httpStatus).toBe(429);
    assertNoSecretsInError(rateErr);
  });

  it('classifies HTTP 200 GraphQL responses with conclusive authentication errors as SessionExpiredError and ordinary/vague errors as RemoteSchemaError', async () => {
    const conclusiveGraphQLAuthErrors = [
      {
        errors: [{ message: `Authentication credentials were not provided. ${SENTINEL_SESSION}` }],
        data: { submissionDetails: null },
      },
      {
        errors: [{ message: 'User is not authenticated' }],
        data: null,
      },
      {
        errors: [{ message: 'Your session has expired. Please sign in again.' }],
      },
      {
        errors: [{ message: 'Please log in to view this submission.' }],
        data: { submissionDetails: null },
      },
    ];

    for (const payload of conclusiveGraphQLAuthErrors) {
      const fetchMock = vi.fn<FetchLike>(async () => {
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const err = await new LeetCodeSubmissionStatusClient({ fetch: fetchMock })
        .check(makeRequest())
        .catch((e: unknown) => e);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(SessionExpiredError);
      assertNoSecretsInError(err);
    }

    const nonSessionGraphQLErrors = [
      {
        errors: [{ message: `Internal resolver failure ${SENTINEL_SESSION}` }],
        data: { submissionDetails: null },
      },
      {
        errors: [{ message: 'Unauthorized' }],
        data: { submissionDetails: null },
      },
      {
        errors: [{ message: 'Login service temporarily unavailable' }],
        data: null,
      },
      {
        errors: [{ message: 'Submission does not exist' }],
        data: { submissionDetails: null },
      },
      {
        // Contradictory non-null submissionDetails alongside auth text stays conservative
        errors: [{ message: 'Authentication credentials were not provided.' }],
        data: { submissionDetails: { statusCode: 10 } },
      },
    ];

    for (const payload of nonSessionGraphQLErrors) {
      const fetchMock = vi.fn<FetchLike>(async () => {
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const err = await new LeetCodeSubmissionStatusClient({ fetch: fetchMock })
        .check(makeRequest())
        .catch((e: unknown) => e);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(RemoteSchemaError);
      expect(err).not.toBeInstanceOf(SessionExpiredError);
      assertNoSecretsInError(err);
    }
  });
});
