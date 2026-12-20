import { describe, expect, it, vi } from 'vitest';
import type { LeetCodeSessionCredentials } from '../../src/auth/auth-status.js';
import { AuthValidationError, LeetxError } from '../../src/core/errors.js';
import { DEFAULT_LEETCODE_MAX_RESPONSE_BYTES } from '../../src/providers/leetcode/leetcode-graphql-client.js';
import {
  LEETCODE_GRAPHQL_ENDPOINT,
  LEETCODE_REFERER,
  LEETCODE_USER_STATUS_QUERY,
  LeetCodeSessionValidator,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-session-validator.js';

const SENTINEL_SESSION = 'LEETCODE_SESSION_SENTINEL_SECRET_XYZ';
const SENTINEL_CSRF = 'CSRF_SENTINEL_SECRET_ABC';

function makeCreds(overrides?: Partial<LeetCodeSessionCredentials>): LeetCodeSessionCredentials {
  return {
    leetcodeSession: overrides?.leetcodeSession ?? SENTINEL_SESSION,
    csrfToken: overrides?.csrfToken ?? SENTINEL_CSRF,
    ...(overrides?.username !== undefined ? { username: overrides.username } : {}),
    ...(overrides?.validatedAt !== undefined ? { validatedAt: overrides.validatedAt } : {}),
  };
}

describe('LeetCodeSessionValidator', () => {
  it('enforces HTTPS endpoint URL and positive timeout configuration', () => {
    expect(
      () => new LeetCodeSessionValidator({ endpoint: 'http://leetcode.com/graphql/' }),
    ).toThrow(AuthValidationError);
    expect(() => new LeetCodeSessionValidator({ endpoint: 'not-a-url' })).toThrow(
      AuthValidationError,
    );
    expect(() => new LeetCodeSessionValidator({ timeoutMs: 0 })).toThrow(AuthValidationError);
    expect(() => new LeetCodeSessionValidator({ timeoutMs: -10 })).toThrow(AuthValidationError);
  });

  it('sends the exact GraphQL POST request and classifies signed-in responses as authenticated', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({
          data: {
            userStatus: {
              isSignedIn: true,
              username: 'alice_dev',
            },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        },
      );
    });

    const validator = new LeetCodeSessionValidator({
      fetch: fetchMock,
      now: () => new Date('2026-12-11T12:00:00.000Z'),
    });

    const result = await validator.validate(makeCreds());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(LEETCODE_GRAPHQL_ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    const headers = init?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Referer']).toBe(LEETCODE_REFERER);
    expect(headers['x-csrftoken']).toBe(SENTINEL_CSRF);
    expect(headers['Cookie']).toBe(
      `LEETCODE_SESSION=${SENTINEL_SESSION}; csrftoken=${SENTINEL_CSRF}`,
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      query: LEETCODE_USER_STATUS_QUERY,
    });

    expect(result).toEqual({
      state: 'authenticated',
      authenticated: true,
      username: 'alice_dev',
      checkedAt: '2026-12-11T12:00:00.000Z',
    });
    expect(JSON.stringify(result)).not.toContain(SENTINEL_SESSION);
    expect(JSON.stringify(result)).not.toContain(SENTINEL_CSRF);
  });

  it('classifies explicit signed-out userStatus responses (HTTP 200, 401, 403) as unauthenticated', async () => {
    for (const status of [200, 401, 403]) {
      const fetchMock = vi.fn<FetchLike>(async () => {
        return new Response(
          JSON.stringify({
            data: {
              userStatus: {
                isSignedIn: false,
                username: '',
              },
            },
          }),
          { status, headers: { 'content-type': 'application/json' } },
        );
      });

      const validator = new LeetCodeSessionValidator({ fetch: fetchMock });
      const result = await validator.validate(makeCreds());

      expect(result.state, `status ${status}`).toBe('unauthenticated');
      expect(result.authenticated, `status ${status}`).toBe(false);
      expect(result.username, `status ${status}`).toBeUndefined();
      expect(result.reason, `status ${status}`).toBe('LeetCode reports the session is signed out.');
    }
  });

  it('rejects malformed header tokens before calling fetch', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const validator = new LeetCodeSessionValidator({ fetch: fetchMock });

    for (const badCreds of [
      makeCreds({ leetcodeSession: '' }),
      makeCreds({ csrfToken: 'bad;token' }),
      makeCreds({ leetcodeSession: 'bad\r\nX-Injected: 1' }),
      makeCreds({ csrfToken: 'has space' }),
    ]) {
      const result = await validator.validate(badCreds);
      expect(result.state).toBe('unverified');
      expect(result.authenticated).toBe(false);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('classifies network rejections and timeouts as unavailable without leaking error text', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      throw new Error(`connect ECONNREFUSED using ${SENTINEL_SESSION} and ${SENTINEL_CSRF}`);
    });

    const validator = new LeetCodeSessionValidator({ fetch: fetchMock });
    const networkResult = await validator.validate(makeCreds());

    expect(networkResult.state).toBe('unavailable');
    expect(networkResult.authenticated).toBe(false);
    expect(networkResult.reason).not.toContain(SENTINEL_SESSION);
    expect(networkResult.reason).not.toContain(SENTINEL_CSRF);
    expect(networkResult.reason).not.toContain('ECONNREFUSED');

    const abortFetch = vi.fn<FetchLike>(async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    });
    const timeoutValidator = new LeetCodeSessionValidator({ fetch: abortFetch });
    const timeoutResult = await timeoutValidator.validate(makeCreds());
    expect(timeoutResult.state).toBe('unavailable');
    expect(timeoutResult.authenticated).toBe(false);
    expect(timeoutResult.reason).toContain('timed out');
  });

  it('classifies HTTP 403 challenges, HTTP 429, HTTP 5xx, and HTML/Cloudflare responses as unavailable (not expired)', async () => {
    const scenarios: Array<{ readonly response: () => Response; readonly label: string }> = [
      {
        label: 'HTTP 403 Cloudflare HTML',
        response: () =>
          new Response('<!DOCTYPE html><html><title>Just a moment...</title></html>', {
            status: 403,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      },
      {
        label: 'HTTP 403 generic JSON without signed-out userStatus',
        response: () =>
          new Response(JSON.stringify({ detail: `Forbidden for ${SENTINEL_SESSION}` }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'HTTP 401 generic JSON without signed-out userStatus',
        response: () =>
          new Response(JSON.stringify({ detail: 'Unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'HTTP 403 with GraphQL errors alongside isSignedIn=false',
        response: () =>
          new Response(
            JSON.stringify({
              errors: [{ message: 'rate/auth middleware error' }],
              data: { userStatus: { isSignedIn: false, username: '' } },
            }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          ),
      },
      {
        label: 'HTTP 302 redirect response',
        response: () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://leetcode.com/accounts/login/' },
          }),
      },
      {
        label: 'HTTP 429 rate limit',
        response: () => new Response('Too Many Requests', { status: 429 }),
      },
      {
        label: 'HTTP 502 server error',
        response: () => new Response('Bad Gateway', { status: 502 }),
      },
      {
        label: 'HTTP 200 HTML Cloudflare challenge',
        response: () =>
          new Response('<html><body>Attention Required! | Cloudflare</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      },
    ];

    for (const scenario of scenarios) {
      const validator = new LeetCodeSessionValidator({
        fetch: async () => scenario.response(),
      });
      const result = await validator.validate(makeCreds());
      expect(result.state, scenario.label).toBe('unavailable');
      expect(result.authenticated, scenario.label).toBe(false);
      expect(result.reason ?? '').not.toContain(SENTINEL_SESSION);
      expect(result.reason ?? '').not.toContain(SENTINEL_CSRF);
    }
  });

  it('classifies malformed JSON, GraphQL errors, and unexpected shapes as unverified (not expired)', async () => {
    const payloads: Array<{ readonly body: string; readonly contentType?: string }> = [
      { body: '{not-valid-json', contentType: 'application/json' },
      {
        body: JSON.stringify({
          errors: [{ message: `GraphQL error near ${SENTINEL_SESSION}` }],
          data: null,
        }),
        contentType: 'application/json',
      },
      {
        body: JSON.stringify({
          errors: [{ message: 'Internal resolver failure' }],
          data: { userStatus: { isSignedIn: false, username: '' } },
        }),
        contentType: 'application/json',
      },
      {
        body: JSON.stringify({ data: {} }),
        contentType: 'application/json',
      },
      {
        body: JSON.stringify({ data: { userStatus: null } }),
        contentType: 'application/json',
      },
      {
        body: JSON.stringify({ data: { userStatus: { isSignedIn: 'yes', username: 'alice' } } }),
        contentType: 'application/json',
      },
      {
        body: JSON.stringify({ data: { userStatus: { isSignedIn: true, username: '   ' } } }),
        contentType: 'application/json',
      },
      {
        body: JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'alice' } } }),
        contentType: 'application/xml',
      },
    ];

    for (const payload of payloads) {
      const validator = new LeetCodeSessionValidator({
        fetch: async () =>
          new Response(payload.body, {
            status: 200,
            headers: payload.contentType ? { 'content-type': payload.contentType } : {},
          }),
      });
      const result = await validator.validate(makeCreds());
      expect(result.state).toBe('unverified');
      expect(result.authenticated).toBe(false);
      expect(result.reason ?? '').not.toContain(SENTINEL_SESSION);
      expect(result.reason ?? '').not.toContain(SENTINEL_CSRF);
      expect(result).toBeDefined();
    }

    // Also verify AuthValidationError extends LeetxError
    expect(new AuthValidationError()).toBeInstanceOf(LeetxError);
  });

  it('classifies conclusive GraphQL authentication rejection as unauthenticated and keeps ordinary or contradictory GraphQL errors unverified without leaking secrets', async () => {
    const conclusivePayloads: Array<Record<string, unknown>> = [
      {
        errors: [{ message: `Authentication credentials were not provided. ${SENTINEL_SESSION}` }],
        data: null,
      },
      {
        errors: [{ message: `User is not authenticated (${SENTINEL_CSRF})` }],
        data: { userStatus: null },
      },
      {
        errors: [{ message: 'Your session has expired. Please sign in.' }],
      },
    ];

    for (const body of conclusivePayloads) {
      const validator = new LeetCodeSessionValidator({
        fetch: async () =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        now: () => new Date('2026-12-13T18:40:00.000Z'),
      });
      const result = await validator.validate(makeCreds());
      expect(result).toEqual({
        state: 'unauthenticated',
        authenticated: false,
        checkedAt: '2026-12-13T18:40:00.000Z',
        reason: 'LeetCode reports the session is signed out.',
      });
      expect(JSON.stringify(result)).not.toContain(SENTINEL_SESSION);
      expect(JSON.stringify(result)).not.toContain(SENTINEL_CSRF);
    }

    const nonConclusiveOrContradictoryPayloads: Array<{
      readonly label: string;
      readonly body: Record<string, unknown>;
    }> = [
      {
        label: 'ordinary GraphQL error',
        body: {
          errors: [{ message: `Upstream resolver timeout near ${SENTINEL_SESSION}` }],
          data: null,
        },
      },
      {
        label: 'vague unauthorized message without conclusive context',
        body: {
          errors: [{ message: `Unauthorized ${SENTINEL_CSRF}` }],
          data: null,
        },
      },
      {
        label: 'vague login message without conclusive context',
        body: {
          errors: [{ message: 'Login service unavailable' }],
          data: null,
        },
      },
      {
        label: 'contradictory signed-in userStatus alongside auth error message',
        body: {
          errors: [{ message: `Authentication credentials were not provided. ${SENTINEL_SESSION}` }],
          data: { userStatus: { isSignedIn: true, username: 'alice' } },
        },
      },
    ];

    for (const scenario of nonConclusiveOrContradictoryPayloads) {
      const validator = new LeetCodeSessionValidator({
        fetch: async () =>
          new Response(JSON.stringify(scenario.body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        now: () => new Date('2026-12-13T18:40:00.000Z'),
      });
      const result = await validator.validate(makeCreds());
      expect(result, scenario.label).toEqual({
        state: 'unverified',
        authenticated: false,
        checkedAt: '2026-12-13T18:40:00.000Z',
        reason: 'LeetCode GraphQL returned errors.',
      });
      expect(result.state, scenario.label).not.toBe('unauthenticated');
      expect(JSON.stringify(result), scenario.label).not.toContain(SENTINEL_SESSION);
      expect(JSON.stringify(result), scenario.label).not.toContain(SENTINEL_CSRF);
      expect(result.reason ?? '', scenario.label).not.toContain('Upstream resolver timeout');
    }
  });

  it('bounds GraphQL responses by default without requiring caller maxResponseBytes configuration', async () => {
    let cancelCalls = 0;
    let streamRef: ReadableStream<Uint8Array> | undefined;
    const overHalf = new Uint8Array(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES / 2 + 1).fill(0x61);
    const marker = new TextEncoder().encode(`{"data":{"userStatus":{"username":"${SENTINEL_SESSION}","a":"`);

    const fetchMock = vi.fn<FetchLike>(async () => {
      const pending = [marker, overHalf, overHalf];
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

    const validator = new LeetCodeSessionValidator({
      fetch: fetchMock,
      now: () => new Date('2026-12-20T12:00:00.000Z'),
    });
    const result = await validator.validate(makeCreds());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancelCalls).toBe(1);
    expect(streamRef?.locked).toBe(false);
    expect(result.state).toBe('unverified');
    expect(result.authenticated).toBe(false);
    expect(result.reason).toContain(`${DEFAULT_LEETCODE_MAX_RESPONSE_BYTES}-byte`);
    expect(JSON.stringify(result)).not.toContain(SENTINEL_SESSION);
    expect(JSON.stringify(result)).not.toContain(SENTINEL_CSRF);
  });
});
