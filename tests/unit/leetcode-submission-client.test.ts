import { describe, expect, it, vi } from 'vitest';
import {
  InvalidCredentialsError,
  InvalidIdentifierError,
  LeetxError,
  ProviderConfigurationError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  RemoteSubmissionError,
  RemoteSubmissionOutcomeUnknownError,
  SessionExpiredError,
  UnsupportedLanguageError,
} from '../../src/core/errors.js';
import { LeetCodeSubmissionClient as ExportedSubmissionClient } from '../../src/index.js';
import {
  RemoteChallengeError as ExportedChallengeError,
  RemoteRateLimitError as ExportedRateLimitError,
  RemoteSubmissionOutcomeUnknownError as ExportedOutcomeUnknownError,
} from '../../src/index.js';
import {
  DEFAULT_LEETCODE_MAX_RESPONSE_BYTES,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-graphql-client.js';
import {
  buildLeetCodeSubmissionUrl,
  LeetCodeSubmissionClient,
  type LeetCodeSubmissionRequest,
} from '../../src/providers/leetcode/leetcode-submission-client.js';

const SENTINEL_SESSION = 'SUBMIT_SESSION_SECRET_111';
const SENTINEL_CSRF = 'SUBMIT_CSRF_SECRET_222';
const SENTINEL_CODE = 'class Solution:\n    def twoSum(self, nums, target):\n        return [0, 1] # SECRET_CODE_TOKEN_333';

function makeRequest(
  overrides: Partial<LeetCodeSubmissionRequest> = {},
): LeetCodeSubmissionRequest {
  return {
    slug: overrides.slug ?? 'two-sum',
    questionId: overrides.questionId ?? '1',
    lang: overrides.lang ?? 'python3',
    typedCode: overrides.typedCode ?? SENTINEL_CODE,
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
  expect(String(error)).not.toContain(SENTINEL_CODE);
  expect(String(error)).not.toContain('SECRET_CODE_TOKEN_333');
  expect(errObj.stack ?? '').not.toContain(SENTINEL_SESSION);
  expect(errObj.stack ?? '').not.toContain(SENTINEL_CSRF);
  expect(errObj.stack ?? '').not.toContain('SECRET_CODE_TOKEN_333');
  expect(errObj.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(SENTINEL_SESSION);
  expect(JSON.stringify(error)).not.toContain(SENTINEL_CSRF);
  expect(JSON.stringify(error)).not.toContain('SECRET_CODE_TOKEN_333');
}

describe('LeetCodeSubmissionClient', () => {
  it('exports LeetCodeSubmissionClient and error classes, and enforces positive timeout without endpoint override', () => {
    expect(ExportedSubmissionClient).toBe(LeetCodeSubmissionClient);
    expect(ExportedOutcomeUnknownError).toBe(RemoteSubmissionOutcomeUnknownError);
    expect(ExportedChallengeError).toBe(RemoteChallengeError);
    expect(ExportedRateLimitError).toBe(RemoteRateLimitError);

    expect(() => new LeetCodeSubmissionClient({ timeoutMs: 0 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeSubmissionClient({ timeoutMs: -1 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeSubmissionClient({ timeoutMs: Number.NaN })).toThrow(
      ProviderConfigurationError,
    );
  });

  it('constructs the fixed HTTPS endpoint and sends POST with manual redirect, headers, and JSON body', async () => {
    const built = buildLeetCodeSubmissionUrl('  Two-Sum ');
    expect(built).toEqual({
      slug: 'two-sum',
      url: 'https://leetcode.com/problems/two-sum/submit/',
      referer: 'https://leetcode.com/problems/two-sum/',
    });

    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(JSON.stringify({ submission_id: 987654321 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new LeetCodeSubmissionClient({
      fetch: fetchMock,
      userAgent: 'LeetX-Test/1.0',
    });

    const result = await client.submit(makeRequest({ slug: '  Two-Sum ', lang: 'golang' }));
    expect(result).toEqual({ submissionId: '987654321' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://leetcode.com/problems/two-sum/submit/');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');

    const headers = init?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Accept']).toBe('application/json');
    expect(headers['Origin']).toBe('https://leetcode.com');
    expect(headers['Referer']).toBe('https://leetcode.com/problems/two-sum/');
    expect(headers['User-Agent']).toBe('LeetX-Test/1.0');
    expect(headers['Cookie']).toBe(
      `LEETCODE_SESSION=${SENTINEL_SESSION}; csrftoken=${SENTINEL_CSRF}`,
    );
    expect(headers['x-csrftoken']).toBe(SENTINEL_CSRF);

    expect(JSON.parse(String(init?.body))).toEqual({
      question_id: '1',
      lang: 'golang',
      typed_code: SENTINEL_CODE,
    });
  });

  it('rejects invalid slugs, question IDs, languages, code, and credential tokens before network access', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const client = new LeetCodeSubmissionClient({ fetch: fetchMock });

    for (const badSlug of ['', '   ', '../two-sum', 'two/sum', 'two.sum', '1', 'two_sum', 'https://evil.com/two-sum']) {
      await expect(client.submit(makeRequest({ slug: badSlug }))).rejects.toThrow(
        InvalidIdentifierError,
      );
    }

    for (const badQuestionId of ['', '0', '-1', '01', '1.5', 'abc']) {
      await expect(client.submit(makeRequest({ questionId: badQuestionId }))).rejects.toThrow(
        InvalidIdentifierError,
      );
    }

    for (const badLang of ['', '   ', 'python 3']) {
      await expect(client.submit(makeRequest({ lang: badLang }))).rejects.toThrow(
        UnsupportedLanguageError,
      );
    }

    for (const badCode of ['', '   \n\t  ']) {
      await expect(client.submit(makeRequest({ typedCode: badCode }))).rejects.toThrow(LeetxError);
    }

    await expect(
      client.submit(
        makeRequest({
          credentials: { leetcodeSession: `bad;${SENTINEL_SESSION}`, csrfToken: SENTINEL_CSRF },
        }),
      ),
    ).rejects.toThrow(InvalidCredentialsError);

    await expect(
      client.submit(
        makeRequest({
          credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: `bad\n${SENTINEL_CSRF}` },
        }),
      ),
    ).rejects.toThrow(InvalidCredentialsError);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws RemoteSubmissionOutcomeUnknownError on timeout without retrying or leaking secrets', async () => {
    const abortObserved: boolean[] = [];
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortObserved.push(true);
          const err = new Error(`aborted ${SENTINEL_SESSION} ${SENTINEL_CODE}`);
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const client = new LeetCodeSubmissionClient({ fetch: fetchMock, timeoutMs: 20 });

    const caught = await client.submit(makeRequest()).catch((e: unknown) => e);

    expect(abortObserved).toEqual([true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect(caught).not.toBeInstanceOf(RemoteSubmissionError);
    const err = caught as RemoteSubmissionOutcomeUnknownError;
    expect(err.code).toBe('REMOTE_SUBMISSION_OUTCOME_UNKNOWN');
    expect(err.message).toContain('may have been received');
    expect(err.message).toContain('Check your remote submissions before attempting to resubmit');
    assertNoSecretsInError(err);
  });

  it('throws RemoteSubmissionOutcomeUnknownError on network failure after dispatch without retrying', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      throw new Error(`ECONNRESET ${SENTINEL_SESSION} ${SENTINEL_CSRF} ${SENTINEL_CODE}`);
    });

    const client = new LeetCodeSubmissionClient({ fetch: fetchMock });
    const caught = await client.submit(makeRequest()).catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect(caught).not.toBeInstanceOf(RemoteSubmissionError);
    const err = caught as RemoteSubmissionOutcomeUnknownError;
    expect(err.code).toBe('REMOTE_SUBMISSION_OUTCOME_UNKNOWN');
    expect(err.message).toContain('may have been received');
    assertNoSecretsInError(err);
  });

  it('handles response-body read failures conservatively (unknown outcome for 200/5xx, definitive rejection for 429/400)', async () => {
    const makeBrokenBodyResponse = (status: number) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error(`stream error ${SENTINEL_SESSION} ${SENTINEL_CODE}`));
        },
      });
      return new Response(stream, {
        status,
        headers: { 'content-type': 'application/json' },
      });
    };

    const okReadFailFetch = vi.fn<FetchLike>(async () => makeBrokenBodyResponse(200));
    const okReadFailErr = await new LeetCodeSubmissionClient({ fetch: okReadFailFetch })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(okReadFailFetch).toHaveBeenCalledTimes(1);
    expect(okReadFailErr).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect((okReadFailErr as RemoteSubmissionOutcomeUnknownError).httpStatus).toBe(200);
    assertNoSecretsInError(okReadFailErr);

    const rateLimitReadFailFetch = vi.fn<FetchLike>(async () => makeBrokenBodyResponse(429));
    const rateLimitReadFailErr = await new LeetCodeSubmissionClient({ fetch: rateLimitReadFailFetch })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(rateLimitReadFailErr).toBeInstanceOf(RemoteRateLimitError);
    assertNoSecretsInError(rateLimitReadFailErr);

    const badReqReadFailFetch = vi.fn<FetchLike>(async () => makeBrokenBodyResponse(400));
    const badReqReadFailErr = await new LeetCodeSubmissionClient({ fetch: badReqReadFailFetch })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(badReqReadFailErr).toBeInstanceOf(RemoteSubmissionError);
    assertNoSecretsInError(badReqReadFailErr);
  });

  it('cancels stalled response stream on timeout and throws RemoteSubmissionOutcomeUnknownError', async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    let cancelCalls = 0;

    const fetchMock = vi.fn<FetchLike>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controllers.push(controller);
        },
        cancel() {
          cancelCalls += 1;
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    });

    try {
      const client = new LeetCodeSubmissionClient({ fetch: fetchMock, timeoutMs: 20 });
      const err = await client.submit(makeRequest()).catch((e: unknown) => e);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(cancelCalls).toBe(1);
      expect(err).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
      assertNoSecretsInError(err);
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

  it('classifies Cloudflare challenges distinctly and never as InvalidCredentialsError or SessionExpiredError', async () => {
    const challengeResponses: Array<{ readonly label: string; readonly make: () => Response; readonly status: number }> = [
      {
        label: 'HTTP 403 HTML challenge',
        status: 403,
        make: () =>
          new Response(`<!DOCTYPE html><html><title>Just a moment...</title>${SENTINEL_SESSION}</html>`, {
            status: 403,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      },
      {
        label: 'HTTP 200 Cloudflare HTML challenge',
        status: 200,
        make: () =>
          new Response(`<html><body>Attention Required! | Cloudflare ${SENTINEL_CODE}</body></html>`, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      },
      {
        label: 'HTTP 503 Cloudflare challenge',
        status: 503,
        make: () =>
          new Response('<html><body>cf-browser-verification</body></html>', {
            status: 503,
            headers: { 'content-type': 'text/html' },
          }),
      },
      {
        label: 'HTTP 403 with cf-mitigated challenge header',
        status: 403,
        make: () =>
          new Response('challenge required', {
            status: 403,
            headers: { 'content-type': 'text/plain', 'cf-mitigated': 'challenge' },
          }),
      },
      {
        label: 'HTTP 403 non-JSON text/plain Cloudflare challenge',
        status: 403,
        make: () =>
          new Response(`Attention Required! | Cloudflare (${SENTINEL_SESSION})`, {
            status: 403,
            headers: { 'content-type': 'text/plain' },
          }),
      },
      {
        label: 'HTTP 503 non-JSON text/plain Cloudflare challenge',
        status: 503,
        make: () =>
          new Response('Just a moment... cf-browser-verification challenge-platform', {
            status: 503,
            headers: { 'content-type': 'text/plain' },
          }),
      },
    ];

    for (const item of challengeResponses) {
      const fetchMock = vi.fn<FetchLike>(async () => item.make());
      const client = new LeetCodeSubmissionClient({ fetch: fetchMock });
      const err = await client.submit(makeRequest()).catch((e: unknown) => e);

      expect(fetchMock, item.label).toHaveBeenCalledTimes(1);
      expect(err, item.label).toBeInstanceOf(RemoteChallengeError);
      expect(err, item.label).toBeInstanceOf(RemoteProviderUnavailableError);
      expect(err, item.label).not.toBeInstanceOf(InvalidCredentialsError);
      expect(err, item.label).not.toBeInstanceOf(SessionExpiredError);
      expect((err as RemoteChallengeError).code, item.label).toBe('REMOTE_CHALLENGE');
      expect((err as RemoteChallengeError).httpStatus, item.label).toBe(item.status);
      assertNoSecretsInError(err);
    }
  });

  it('does not misclassify 2xx JSON containing Cloudflare challenge phrases as RemoteChallengeError', async () => {
    const phrases = [
      'just a moment',
      'cf-browser-verification',
      'challenge-platform',
      'attention required! | cloudflare',
      'enable javascript and cookies to continue',
      '_cf_chl_opt',
    ];

    for (const phrase of phrases) {
      const fetchMock = vi.fn<FetchLike>(async () => {
        return new Response(
          JSON.stringify({
            submission_id: 123456,
            std_output: phrase,
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      });

      const result = await new LeetCodeSubmissionClient({ fetch: fetchMock }).submit(makeRequest());
      expect(result, phrase).toEqual({ submissionId: '123456' });
      expect(fetchMock, phrase).toHaveBeenCalledTimes(1);
    }

    // Explicit rejection JSON containing challenge-like phrase remains RemoteSubmissionError
    const rejectionErr = await new LeetCodeSubmissionClient({
      fetch: async () =>
        new Response(JSON.stringify({ error: 'Please wait just a moment before resubmitting.' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(rejectionErr).toBeInstanceOf(RemoteSubmissionError);
    expect(rejectionErr).not.toBeInstanceOf(RemoteChallengeError);
  });

  it('classifies ordinary HTML 200 as RemoteSubmissionOutcomeUnknownError and ordinary HTML 403 as RemoteProviderUnavailableError without treating content-type alone as Cloudflare', async () => {
    for (const contentType of ['text/html; charset=utf-8', 'application/xhtml+xml']) {
      const html200Fetch = vi.fn<FetchLike>(async () => {
        return new Response(
          `<!DOCTYPE html><html><body><p>Unexpected page ${SENTINEL_SESSION} ${SENTINEL_CODE}</p></body></html>`,
          {
            status: 200,
            headers: { 'content-type': contentType },
          },
        );
      });

      const err200 = await new LeetCodeSubmissionClient({ fetch: html200Fetch })
        .submit(makeRequest())
        .catch((e: unknown) => e);

      expect(html200Fetch, contentType).toHaveBeenCalledTimes(1);
      expect(err200, contentType).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
      expect(err200, contentType).not.toBeInstanceOf(RemoteSchemaError);
      expect(err200, contentType).not.toBeInstanceOf(RemoteChallengeError);
      expect((err200 as RemoteSubmissionOutcomeUnknownError).httpStatus, contentType).toBe(200);
      assertNoSecretsInError(err200);
    }

    const html403Fetch = vi.fn<FetchLike>(async () => {
      return new Response(
        `<!DOCTYPE html><html><body><h1>403 Forbidden</h1><p>${SENTINEL_SESSION} ${SENTINEL_CODE}</p></body></html>`,
        {
          status: 403,
          headers: { 'content-type': 'text/html' },
        },
      );
    });

    const err403 = await new LeetCodeSubmissionClient({ fetch: html403Fetch })
      .submit(makeRequest())
      .catch((e: unknown) => e);

    expect(html403Fetch).toHaveBeenCalledTimes(1);
    expect(err403).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(err403).not.toBeInstanceOf(RemoteChallengeError);
    expect(err403).not.toBeInstanceOf(SessionExpiredError);
    expect(err403).not.toBeInstanceOf(InvalidCredentialsError);
    expect((err403 as RemoteProviderUnavailableError).code).toBe('REMOTE_PROVIDER_UNAVAILABLE');
    expect((err403 as RemoteProviderUnavailableError).httpStatus).toBe(403);
    assertNoSecretsInError(err403);
  });

  it('does not treat generic HTTP 403 as expired session and requires reliable evidence for SessionExpiredError', async () => {
    for (const generic403 of [
      new Response(JSON.stringify({ detail: `Forbidden for ${SENTINEL_SESSION}` }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify({ detail: 'CSRF Failed: CSRF token missing or incorrect.' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
      new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain' } }),
    ]) {
      const fetchMock = vi.fn<FetchLike>(async () => generic403);
      const client = new LeetCodeSubmissionClient({ fetch: fetchMock });
      const err = await client.submit(makeRequest()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(RemoteProviderUnavailableError);
      expect(err).not.toBeInstanceOf(SessionExpiredError);
      expect(err).not.toBeInstanceOf(InvalidCredentialsError);
      expect((err as RemoteProviderUnavailableError).httpStatus).toBe(403);
      assertNoSecretsInError(err);
    }

    for (const expiredResponse of [
      new Response(
        JSON.stringify({ detail: 'Authentication credentials were not provided.' }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      ),
      new Response(
        JSON.stringify({ data: { userStatus: { isSignedIn: false, username: '' } } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    ]) {
      const fetchMock = vi.fn<FetchLike>(async () => expiredResponse);
      const client = new LeetCodeSubmissionClient({ fetch: fetchMock });
      const err = await client.submit(makeRequest()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SessionExpiredError);
      expect((err as SessionExpiredError).code).toBe('AUTH_SESSION_EXPIRED');
      assertNoSecretsInError(err);
    }
  });

  it('classifies HTTP 429 as RemoteRateLimitError without retrying', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(`Too Many Requests ${SENTINEL_SESSION}`, { status: 429 });
    });

    const client = new LeetCodeSubmissionClient({ fetch: fetchMock });
    const err = await client.submit(makeRequest()).catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(RemoteRateLimitError);
    expect(err).toBeInstanceOf(RemoteProviderUnavailableError);
    expect((err as RemoteRateLimitError).code).toBe('REMOTE_RATE_LIMITED');
    expect((err as RemoteRateLimitError).httpStatus).toBe(429);
    assertNoSecretsInError(err);
  });

  it('classifies non-challenge HTTP 5xx as RemoteSubmissionOutcomeUnknownError without retrying', async () => {
    for (const status of [500, 502, 503, 504]) {
      const fetchMock = vi.fn<FetchLike>(async () => {
        return new Response(`Server error ${SENTINEL_SESSION} ${SENTINEL_CODE}`, {
          status,
          headers: { 'content-type': 'application/json' },
        });
      });

      const client = new LeetCodeSubmissionClient({ fetch: fetchMock });
      const err = await client.submit(makeRequest()).catch((e: unknown) => e);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
      expect(err).not.toBeInstanceOf(RemoteSubmissionError);
      expect((err as RemoteSubmissionOutcomeUnknownError).httpStatus).toBe(status);
      expect((err as RemoteSubmissionOutcomeUnknownError).message).toContain(
        'may have been received and processed remotely',
      );
      assertNoSecretsInError(err);
    }
  });

  it('classifies unexpected redirects (302 and opaqueredirect) as RemoteSubmissionOutcomeUnknownError without following, reading body, or leaking secrets', async () => {
    const cancelSpy = vi.fn(async () => {});
    const getReaderSpy = vi.fn();
    const redirectBody = {
      locked: false,
      cancel: cancelSpy,
      getReader: getReaderSpy,
    } as unknown as ReadableStream<Uint8Array>;

    const redirect302Response = {
      type: 'basic',
      status: 302,
      headers: new Headers({
        location: `https://leetcode.com/accounts/login/?secret=${SENTINEL_SESSION}&code=${encodeURIComponent(SENTINEL_CODE)}`,
      }),
      body: redirectBody,
    } as unknown as Response;

    const fetch302 = vi.fn<FetchLike>(async () => redirect302Response);
    const err302 = await new LeetCodeSubmissionClient({ fetch: fetch302 })
      .submit(makeRequest())
      .catch((e: unknown) => e);

    expect(fetch302).toHaveBeenCalledTimes(1);
    expect(fetch302.mock.calls[0]?.[1]?.redirect).toBe('manual');
    expect(getReaderSpy).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(err302).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect(err302).not.toBeInstanceOf(RemoteProviderUnavailableError);
    expect(err302).not.toBeInstanceOf(SessionExpiredError);
    const typed302 = err302 as RemoteSubmissionOutcomeUnknownError;
    expect(typed302.code).toBe('REMOTE_SUBMISSION_OUTCOME_UNKNOWN');
    expect(typed302.httpStatus).toBe(302);
    expect(typed302.message).toContain('may have been received and processed remotely');
    expect(typed302.message).toContain('Check your remote submissions before attempting to resubmit');
    expect(typed302.message).not.toContain('accounts/login');
    assertNoSecretsInError(err302);

    const opaqueRedirect = {
      type: 'opaqueredirect',
      status: 0,
      headers: new Headers(),
      body: null,
    } as unknown as Response;

    const fetchOpaque = vi.fn<FetchLike>(async () => opaqueRedirect);
    const opaqueErr = await new LeetCodeSubmissionClient({ fetch: fetchOpaque })
      .submit(makeRequest())
      .catch((e: unknown) => e);

    expect(fetchOpaque).toHaveBeenCalledTimes(1);
    expect(opaqueErr).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect(opaqueErr).not.toBeInstanceOf(RemoteProviderUnavailableError);
    expect(opaqueErr).not.toBeInstanceOf(SessionExpiredError);
    const typedOpaque = opaqueErr as RemoteSubmissionOutcomeUnknownError;
    expect(typedOpaque.code).toBe('REMOTE_SUBMISSION_OUTCOME_UNKNOWN');
    expect(typedOpaque.httpStatus).toBeUndefined();
    expect(typedOpaque.message).toContain('may have been received and processed remotely');
    expect(typedOpaque.message).toContain('Check your remote submissions before attempting to resubmit');
    assertNoSecretsInError(opaqueErr);
  });

  it('classifies explicit remote rejections as RemoteSubmissionError and redacts echoed secrets/code', async () => {
    const cooldownFetch = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({
          error: `You have attempted to run code too soon. ${SENTINEL_SESSION} ${SENTINEL_CODE}`,
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    });

    const cooldownErr = await new LeetCodeSubmissionClient({ fetch: cooldownFetch })
      .submit(makeRequest())
      .catch((e: unknown) => e);

    expect(cooldownFetch).toHaveBeenCalledTimes(1);
    expect(cooldownErr).toBeInstanceOf(RemoteSubmissionError);
    expect((cooldownErr as RemoteSubmissionError).code).toBe('REMOTE_SUBMISSION_ERROR');
    expect((cooldownErr as RemoteSubmissionError).message).toContain(
      'You have attempted to run code too soon.',
    );
    assertNoSecretsInError(cooldownErr);

    const http200RejectionFetch = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({ error: 'Submission cooldown active.' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const http200RejectionErr = await new LeetCodeSubmissionClient({ fetch: http200RejectionFetch })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(http200RejectionErr).toBeInstanceOf(RemoteSubmissionError);
    const http200DetailRejectionErr = await new LeetCodeSubmissionClient({
      fetch: async () =>
        new Response(JSON.stringify({ detail: 'Submission limit reached.' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(http200DetailRejectionErr).toBeInstanceOf(RemoteSubmissionError);
  });

  it('maps ambiguous 2xx responses (non-JSON, malformed/truncated JSON, and unexpected shapes) to RemoteSubmissionOutcomeUnknownError without retrying', async () => {
    const ambiguousResponses = [
      {
        label: 'malformed JSON',
        make: () =>
          new Response(`{broken ${SENTINEL_SESSION} ${SENTINEL_CODE}`, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'truncated JSON',
        make: () =>
          new Response('{"submission_id": 123', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'non-JSON content type (application/xml)',
        make: () =>
          new Response('{"submission_id": 123}', {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          }),
      },
      {
        label: 'plain-text non-JSON 200 body',
        make: () =>
          new Response(`Submission queued ${SENTINEL_SESSION} ${SENTINEL_CODE}`, {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
      },
      {
        label: 'unexpected JSON object shape',
        make: () =>
          new Response(JSON.stringify({ ok: true, secret: SENTINEL_SESSION }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'invalid submission_id value',
        make: () =>
          new Response(JSON.stringify({ submission_id: 0 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'non-object JSON array',
        make: () =>
          new Response(JSON.stringify([123]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
    ];

    for (const item of ambiguousResponses) {
      const fetchMock = vi.fn<FetchLike>(async () => item.make());
      const err = await new LeetCodeSubmissionClient({ fetch: fetchMock })
        .submit(makeRequest())
        .catch((e: unknown) => e);

      expect(fetchMock, item.label).toHaveBeenCalledTimes(1);
      expect(err, item.label).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
      expect(err, item.label).not.toBeInstanceOf(RemoteSchemaError);
      expect(err, item.label).not.toBeInstanceOf(RemoteSubmissionError);
      const typed = err as RemoteSubmissionOutcomeUnknownError;
      expect(typed.code, item.label).toBe('REMOTE_SUBMISSION_OUTCOME_UNKNOWN');
      expect(typed.httpStatus, item.label).toBe(200);
      expect(typed.message, item.label).toContain('may have been received and processed remotely');
      expect(typed.message, item.label).toContain(
        'Check your remote submissions before attempting to resubmit',
      );
      assertNoSecretsInError(err);
    }
  });

  it('handles non-conclusive HTTP 401, HTTP 400 non-JSON, and HTTP 404 safely', async () => {
    const nonConclusive401Err = await new LeetCodeSubmissionClient({
      fetch: async () =>
        new Response(JSON.stringify({ detail: `Unauthorized ${SENTINEL_SESSION}` }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(nonConclusive401Err).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(nonConclusive401Err).not.toBeInstanceOf(SessionExpiredError);
    assertNoSecretsInError(nonConclusive401Err);

    const bad400Err = await new LeetCodeSubmissionClient({
      fetch: async () =>
        new Response(`Bad Request ${SENTINEL_CODE}`, {
          status: 400,
          headers: { 'content-type': 'text/plain' },
        }),
    })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(bad400Err).toBeInstanceOf(RemoteSubmissionError);
    assertNoSecretsInError(bad400Err);

    const notFound404Err = await new LeetCodeSubmissionClient({
      fetch: async () =>
        new Response(`Not Found ${SENTINEL_SESSION}`, {
          status: 404,
          headers: { 'content-type': 'text/plain' },
        }),
    })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(notFound404Err).toBeInstanceOf(RemoteProviderUnavailableError);
    expect((notFound404Err as RemoteProviderUnavailableError).httpStatus).toBe(404);
    assertNoSecretsInError(notFound404Err);
  });

  it('validates maxResponseBytes, enforces default and custom limits, cancels oversized streams, and preserves ambiguous outcome semantics without retries', async () => {
    for (const invalid of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      null,
    ]) {
      expect(
        () =>
          new LeetCodeSubmissionClient({
            maxResponseBytes: invalid as unknown as number,
          }),
      ).toThrow(ProviderConfigurationError);
    }

    // 1. Custom limit: oversized HTTP 200 is cancelled, lock released, never treated as success, no retry.
    let cancelCalls = 0;
    let streamRef: ReadableStream<Uint8Array> | undefined;
    const oversized200Fetch = vi.fn<FetchLike>(async () => {
      const pending = [
        new TextEncoder().encode('{"submission_id": 123456, "pad":"'),
        new TextEncoder().encode(`${'x'.repeat(128)}${SENTINEL_SESSION}${SENTINEL_CODE}"}`),
      ];
      streamRef = new ReadableStream<Uint8Array>({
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
      return new Response(streamRef, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const err200 = await new LeetCodeSubmissionClient({
      fetch: oversized200Fetch,
      maxResponseBytes: 40,
    })
      .submit(makeRequest())
      .catch((e: unknown) => e);

    expect(oversized200Fetch).toHaveBeenCalledTimes(1);
    expect(cancelCalls).toBe(1);
    expect(streamRef?.locked).toBe(false);
    expect(err200).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect(err200).not.toBeInstanceOf(RemoteSubmissionError);
    expect((err200 as RemoteSubmissionOutcomeUnknownError).httpStatus).toBe(200);
    expect((err200 as RemoteSubmissionOutcomeUnknownError).message).toContain(
      'may have been received and processed remotely',
    );
    expect((err200 as RemoteSubmissionOutcomeUnknownError).message).toContain('40-byte');
    assertNoSecretsInError(err200);

    // 2. Default 1 MiB limit applies when maxResponseBytes is omitted.
    let defaultCancelCalls = 0;
    let defaultStreamRef: ReadableStream<Uint8Array> | undefined;
    const overHalf = new Uint8Array(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES / 2 + 1).fill(0x61);
    const defaultOversizedFetch = vi.fn<FetchLike>(async () => {
      const pending = [overHalf, overHalf];
      defaultStreamRef = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = pending.shift();
          if (next) {
            controller.enqueue(next);
          }
        },
        cancel() {
          defaultCancelCalls += 1;
        },
      });
      return new Response(defaultStreamRef, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const defaultErr = await new LeetCodeSubmissionClient({ fetch: defaultOversizedFetch })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(defaultOversizedFetch).toHaveBeenCalledTimes(1);
    expect(defaultCancelCalls).toBe(1);
    expect(defaultStreamRef?.locked).toBe(false);
    expect(defaultErr).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect((defaultErr as RemoteSubmissionOutcomeUnknownError).message).toContain(
      `${DEFAULT_LEETCODE_MAX_RESPONSE_BYTES}-byte`,
    );
    assertNoSecretsInError(defaultErr);

    // 3. Oversized HTTP 5xx remains ambiguous; oversized 429 and 400/422 retain their classifications.
    const makeOversizedFetch = (status: number) =>
      vi.fn<FetchLike>(async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(128).fill(0x78));
          },
        });
        return new Response(stream, {
          status,
          headers: { 'content-type': 'application/json' },
        });
      });

    const fetch503 = makeOversizedFetch(503);
    const err503 = await new LeetCodeSubmissionClient({ fetch: fetch503, maxResponseBytes: 32 })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(fetch503).toHaveBeenCalledTimes(1);
    expect(err503).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    expect((err503 as RemoteSubmissionOutcomeUnknownError).httpStatus).toBe(503);
    assertNoSecretsInError(err503);

    const fetch429 = makeOversizedFetch(429);
    const err429 = await new LeetCodeSubmissionClient({ fetch: fetch429, maxResponseBytes: 32 })
      .submit(makeRequest())
      .catch((e: unknown) => e);
    expect(fetch429).toHaveBeenCalledTimes(1);
    expect(err429).toBeInstanceOf(RemoteRateLimitError);
    assertNoSecretsInError(err429);

    for (const rejectStatus of [400, 422]) {
      const fetchReject = makeOversizedFetch(rejectStatus);
      const errReject = await new LeetCodeSubmissionClient({
        fetch: fetchReject,
        maxResponseBytes: 32,
      })
        .submit(makeRequest())
        .catch((e: unknown) => e);
      expect(fetchReject).toHaveBeenCalledTimes(1);
      expect(errReject).toBeInstanceOf(RemoteSubmissionError);
      assertNoSecretsInError(errReject);
    }
  });

  it('detects cf-mitigated: challenge case-insensitively before reading the body and cancels unread streams safely', async () => {
    for (const testCase of [
      { status: 403, headerValue: 'challenge' },
      { status: 200, headerValue: 'CHALLENGE' },
      { status: 503, headerValue: '  Challenge  ' },
    ]) {
      const getReaderSpy = vi.fn(() => {
        throw new Error('Should not consume cf-mitigated challenge body');
      });
      const textSpy = vi.fn(async () => {
        throw new Error('Should not call text() on cf-mitigated challenge body');
      });
      const cancelSpy = vi.fn(async () => {
        if (testCase.status === 503) {
          throw new Error(`cancel rejected ${SENTINEL_SESSION}`);
        }
      });

      const challengeResponse = {
        type: 'basic',
        status: testCase.status,
        headers: new Headers({
          'content-type': 'text/html',
          'cf-mitigated': testCase.headerValue,
        }),
        body: {
          locked: false,
          getReader: getReaderSpy,
          cancel: cancelSpy,
        },
        text: textSpy,
      } as unknown as Response;

      const fetchMock = vi.fn<FetchLike>(async () => challengeResponse);
      const err = await new LeetCodeSubmissionClient({ fetch: fetchMock })
        .submit(makeRequest())
        .catch((e: unknown) => e);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getReaderSpy).not.toHaveBeenCalled();
      expect(textSpy).not.toHaveBeenCalled();
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(RemoteChallengeError);
      expect((err as RemoteChallengeError).code).toBe('REMOTE_CHALLENGE');
      expect((err as RemoteChallengeError).httpStatus).toBe(testCase.status);
      assertNoSecretsInError(err);
    }

    // Non-exact or missing cf-mitigated header values must not trigger challenge classification on valid 2xx JSON.
    for (const nonChallengeHeader of [undefined, '', 'challenge-bypass', 'no-challenge']) {
      const headers = new Headers({ 'content-type': 'application/json' });
      if (nonChallengeHeader !== undefined) {
        headers.set('cf-mitigated', nonChallengeHeader);
      }
      const result = await new LeetCodeSubmissionClient({
        fetch: async () =>
          new Response(JSON.stringify({ submission_id: 555666 }), { status: 200, headers }),
      }).submit(makeRequest());
      expect(result, String(nonChallengeHeader)).toEqual({ submissionId: '555666' });
    }
  });
});
