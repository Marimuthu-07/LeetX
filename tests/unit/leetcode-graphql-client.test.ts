import { describe, expect, it, vi } from 'vitest';
import {
  InvalidCredentialsError,
  LeetxError,
  ProviderConfigurationError,
  RemoteProviderUnavailableError,
  RemoteSchemaError,
} from '../../src/core/errors.js';
import { LeetCodeGraphQLClient as ExportedClient } from '../../src/index.js';
import {
  DEFAULT_LEETCODE_MAX_RESPONSE_BYTES,
  LEETCODE_GRAPHQL_ENDPOINT,
  LEETCODE_REFERER,
  LeetCodeGraphQLClient,
  readBoundedResponseText,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-graphql-client.js';

const SENTINEL_SESSION = 'GQL_CLIENT_SESSION_SECRET_777';
const SENTINEL_CSRF = 'GQL_CLIENT_CSRF_SECRET_666';

describe('LeetCodeGraphQLClient', () => {
  it('exports LeetCodeGraphQLClient and enforces HTTPS-only endpoint and positive timeout', () => {
    expect(ExportedClient).toBe(LeetCodeGraphQLClient);

    expect(
      () => new LeetCodeGraphQLClient({ endpoint: 'http://leetcode.com/graphql/' }),
    ).toThrow(ProviderConfigurationError);
    expect(() => new LeetCodeGraphQLClient({ endpoint: 'not-a-url' })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeGraphQLClient({ timeoutMs: 0 })).toThrow(ProviderConfigurationError);
    expect(() => new LeetCodeGraphQLClient({ timeoutMs: -5 })).toThrow(
      ProviderConfigurationError,
    );
  });

  it('sends unauthenticated and authenticated POST requests with redirect=manual and parses data', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({
          data: {
            question: { titleSlug: 'two-sum' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const client = new LeetCodeGraphQLClient({ fetch: fetchMock });

    // Unauthenticated request omits Cookie and x-csrftoken
    const publicData = await client.execute(
      {
        query: 'query q($slug: String!) { question(titleSlug: $slug) { titleSlug } }',
        variables: { slug: 'two-sum' },
      },
      (data) => (typeof data['question'] === 'object' ? data['question'] : null),
    );
    expect(publicData).toEqual({ titleSlug: 'two-sum' });

    const [pubUrl, pubInit] = fetchMock.mock.calls[0]!;
    expect(pubUrl).toBe(LEETCODE_GRAPHQL_ENDPOINT);
    expect(pubInit?.method).toBe('POST');
    expect(pubInit?.redirect).toBe('manual');
    const pubHeaders = pubInit?.headers as Record<string, string>;
    expect(pubHeaders['Content-Type']).toBe('application/json');
    expect(pubHeaders['Referer']).toBe(LEETCODE_REFERER);
    expect(pubHeaders['Cookie']).toBeUndefined();
    expect(pubHeaders['x-csrftoken']).toBeUndefined();
    expect(JSON.parse(String(pubInit?.body))).toEqual({
      query: 'query q($slug: String!) { question(titleSlug: $slug) { titleSlug } }',
      variables: { slug: 'two-sum' },
    });

    // Authenticated request attaches Cookie and matching x-csrftoken
    await client.execute({
      query: 'query { userStatus { isSignedIn } }',
      credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
    });

    const [, authInit] = fetchMock.mock.calls[1]!;
    const authHeaders = authInit?.headers as Record<string, string>;
    expect(authHeaders['Cookie']).toBe(
      `LEETCODE_SESSION=${SENTINEL_SESSION}; csrftoken=${SENTINEL_CSRF}`,
    );
    expect(authHeaders['x-csrftoken']).toBe(SENTINEL_CSRF);
  });

  it('accepts only the canonical LeetCode GraphQL endpoint and never invokes fetch on rejected endpoints', () => {
    const validFetch = vi.fn<FetchLike>();
    const validClient = new LeetCodeGraphQLClient({
      endpoint: LEETCODE_GRAPHQL_ENDPOINT,
      fetch: validFetch,
    });
    expect(validClient.endpoint).toBe('https://leetcode.com/graphql/');

    const rejectedEndpoints = [
      { label: 'untrusted HTTPS hostname', endpoint: 'https://evil.example/graphql/' },
      { label: 'subdomain hostname', endpoint: 'https://sub.leetcode.com/graphql/' },
      { label: 'unexpected path', endpoint: 'https://leetcode.com/api/graphql/' },
      { label: 'missing trailing slash', endpoint: 'https://leetcode.com/graphql' },
      { label: 'dot-segment path', endpoint: 'https://leetcode.com/a/../graphql/' },
      { label: 'non-default port', endpoint: 'https://leetcode.com:8443/graphql/' },
      { label: 'explicit default port', endpoint: 'https://leetcode.com:443/graphql/' },
      { label: 'URL username and password', endpoint: 'https://user:pass@leetcode.com/graphql/' },
      { label: 'URL username only', endpoint: 'https://user@leetcode.com/graphql/' },
      { label: 'query string', endpoint: 'https://leetcode.com/graphql/?debug=1' },
      { label: 'empty query string', endpoint: 'https://leetcode.com/graphql/?' },
      { label: 'fragment', endpoint: 'https://leetcode.com/graphql/#frag' },
      { label: 'empty fragment', endpoint: 'https://leetcode.com/graphql/#' },
    ];

    for (const item of rejectedEndpoints) {
      const fetchMock = vi.fn<FetchLike>();
      expect(
        () => new LeetCodeGraphQLClient({ endpoint: item.endpoint, fetch: fetchMock }),
        item.label,
      ).toThrow(ProviderConfigurationError);
      expect(fetchMock, item.label).not.toHaveBeenCalled();
    }
  });

  it('rejects malformed credentials before calling fetch', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const client = new LeetCodeGraphQLClient({ fetch: fetchMock });

    await expect(
      client.execute({
        query: 'query { userStatus { isSignedIn } }',
        credentials: { leetcodeSession: `bad;${SENTINEL_SESSION}`, csrfToken: SENTINEL_CSRF },
      }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('aborts on timeout without automatic retries and throws RemoteProviderUnavailableError', async () => {
    const abortObserved: boolean[] = [];
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortObserved.push(true);
          const err = new Error(`aborted with ${SENTINEL_SESSION}`);
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const client = new LeetCodeGraphQLClient({ fetch: fetchMock, timeoutMs: 20 });

    let caught: unknown;
    try {
      await client.execute({
        query: 'query { userStatus { isSignedIn } }',
        credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
      });
    } catch (error) {
      caught = error;
    }

    expect(abortObserved).toEqual([true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(caught).toBeInstanceOf(LeetxError);
    const err = caught as RemoteProviderUnavailableError;
    expect(err.code).toBe('REMOTE_PROVIDER_UNAVAILABLE');
    expect(err.message).toContain('timed out');
    expect(err.message).not.toContain(SENTINEL_SESSION);
    expect(err.message).not.toContain(SENTINEL_CSRF);
    expect(err.cause).toBeUndefined();
  });

  it('aborts, cancels underlying stream reader, and returns timed-out network_error when response body read stalls', async () => {
    const streamControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const streams: ReadableStream<Uint8Array>[] = [];
    let cancelCalls = 0;

    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamControllers.push(controller);
        },
        cancel() {
          cancelCalls += 1;
        },
      });
      streams.push(stream);
      expect(init?.signal?.aborted).toBe(false);
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new LeetCodeGraphQLClient({ fetch: fetchMock, timeoutMs: 20 });

    try {
      const rawResult = await client.executeRaw({
        query: 'query { userStatus { isSignedIn } }',
        credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(cancelCalls).toBe(1);
      expect(streams[0]?.locked).toBe(false);
      expect(rawResult.kind).toBe('network_error');
      if (rawResult.kind === 'network_error') {
        expect(rawResult.timedOut).toBe(true);
        expect(rawResult.reason).toContain('timed out');
        expect(rawResult.reason).not.toContain(SENTINEL_SESSION);
        expect(rawResult.reason).not.toContain(SENTINEL_CSRF);
      }

      let caught: unknown;
      try {
        await client.execute({
          query: 'query { userStatus { isSignedIn } }',
          credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
        });
      } catch (error) {
        caught = error;
      }

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(cancelCalls).toBe(2);
      expect(streams[1]?.locked).toBe(false);
      expect(caught).toBeInstanceOf(RemoteProviderUnavailableError);
      const err = caught as RemoteProviderUnavailableError;
      expect(err.message).toContain('timed out');
      expect(err.message).not.toContain(SENTINEL_SESSION);
      expect(err.message).not.toContain(SENTINEL_CSRF);
      expect(err.cause).toBeUndefined();
    } finally {
      for (const controller of streamControllers) {
        try {
          controller.close();
        } catch {
          // Ignore if stream is already closed or errored.
        }
      }
    }
  });

  it('decodes multi-chunk UTF-8 stream bodies and releases reader lock on completion', async () => {
    const payload = JSON.stringify({ data: { question: { title: 'Two Sum 🚀' } } });
    const bytes = new TextEncoder().encode(payload);
    const splitAt = payload.indexOf('🚀') + 2; // Split inside the 4-byte UTF-8 sequence.
    let streamRef: ReadableStream<Uint8Array> | undefined;

    const fetchMock = vi.fn<FetchLike>(async () => {
      streamRef = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, splitAt));
          controller.enqueue(bytes.subarray(splitAt));
          controller.close();
        },
      });
      return new Response(streamRef, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new LeetCodeGraphQLClient({ fetch: fetchMock, timeoutMs: 200 });
    const data = await client.execute({ query: 'query { question { title } }' });

    expect(data).toEqual({ question: { title: 'Two Sum 🚀' } });
    expect(streamRef?.locked).toBe(false);
  });

  it('keeps timedOut=false on normal body-read failure and sanitizes error details', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(
            new Error(`stream failure leaking ${SENTINEL_SESSION} and ${SENTINEL_CSRF}`),
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new LeetCodeGraphQLClient({ fetch: fetchMock, timeoutMs: 200 });

    const rawResult = await client.executeRaw({
      query: 'query { userStatus { isSignedIn } }',
      credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rawResult).toEqual({
      kind: 'network_error',
      timedOut: false,
      reason: 'Failed to read response from LeetCode.',
    });

    let caught: unknown;
    try {
      await client.execute({
        query: 'query { userStatus { isSignedIn } }',
        credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RemoteProviderUnavailableError);
    const err = caught as RemoteProviderUnavailableError;
    expect(err.message).toBe('Failed to read response from LeetCode.');
    expect(err.message).not.toContain(SENTINEL_SESSION);
    expect(err.message).not.toContain(SENTINEL_CSRF);
    expect(err.cause).toBeUndefined();
  });

  it('maps redirects, HTTP 429, HTTP 5xx, and Cloudflare HTML (200 & 403) to RemoteProviderUnavailableError', async () => {
    const responses: Array<{ readonly label: string; readonly make: () => Response; readonly status?: number }> = [
      {
        label: 'HTTP 302 redirect',
        make: () => new Response(null, { status: 302, headers: { location: 'https://leetcode.com/accounts/login/' } }),
        status: 302,
      },
      {
        label: 'HTTP 429 rate limit',
        make: () => new Response('Too Many Requests', { status: 429 }),
        status: 429,
      },
      {
        label: 'HTTP 503 server error',
        make: () => new Response('Service Unavailable', { status: 503 }),
        status: 503,
      },
      {
        label: 'HTTP 200 Cloudflare HTML',
        make: () =>
          new Response(`<!DOCTYPE html><html>Just a moment... ${SENTINEL_SESSION}</html>`, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        status: 200,
      },
      {
        label: 'HTTP 403 Cloudflare HTML',
        make: () =>
          new Response(`<html>Attention Required! | Cloudflare ${SENTINEL_CSRF}</html>`, {
            status: 403,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        status: 403,
      },
    ];

    for (const item of responses) {
      const fetchMock = vi.fn<FetchLike>(async () => item.make());
      const client = new LeetCodeGraphQLClient({ fetch: fetchMock });

      let caught: unknown;
      try {
        await client.execute({
          query: 'query { userStatus { isSignedIn } }',
          credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
        });
      } catch (error) {
        caught = error;
      }

      expect(fetchMock, item.label).toHaveBeenCalledTimes(1);
      expect(caught, item.label).toBeInstanceOf(RemoteProviderUnavailableError);
      const err = caught as RemoteProviderUnavailableError;
      expect(err.code, item.label).toBe('REMOTE_PROVIDER_UNAVAILABLE');
      expect(err.httpStatus, item.label).toBe(item.status);
      expect(err.message, item.label).not.toContain(SENTINEL_SESSION);
      expect(err.message, item.label).not.toContain(SENTINEL_CSRF);
      expect(err.cause, item.label).toBeUndefined();
    }
  });

  it('maps malformed JSON, GraphQL errors, and unexpected shapes to RemoteSchemaError without leaking secrets', async () => {
    const badResponses: Array<{
      readonly label: string;
      readonly make: () => Response;
      readonly parseData?: (data: Record<string, unknown>) => unknown | null;
    }> = [
      {
        label: 'malformed JSON',
        make: () =>
          new Response(`{broken ${SENTINEL_SESSION}`, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'GraphQL errors',
        make: () =>
          new Response(
            JSON.stringify({
              errors: [{ message: `Secret leaked here ${SENTINEL_SESSION} ${SENTINEL_CSRF}` }],
              data: null,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      },
      {
        label: 'non-object JSON array',
        make: () =>
          new Response(JSON.stringify([1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'missing data field',
        make: () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        label: 'non-JSON content type',
        make: () =>
          new Response('{"data":{}}', {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          }),
      },
      {
        label: 'custom parser returns null',
        make: () =>
          new Response(JSON.stringify({ data: { unexpected: true } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        parseData: () => null,
      },
      {
        label: 'custom parser throws',
        make: () =>
          new Response(JSON.stringify({ data: { unexpected: true } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        parseData: () => {
          throw new Error(`parser exploded with ${SENTINEL_SESSION}`);
        },
      },
    ];

    for (const item of badResponses) {
      const client = new LeetCodeGraphQLClient({ fetch: async () => item.make() });

      let caught: unknown;
      try {
        await client.execute(
          {
            query: 'query { userStatus { isSignedIn } }',
            credentials: { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF },
          },
          item.parseData,
        );
      } catch (error) {
        caught = error;
      }

      expect(caught, item.label).toBeInstanceOf(RemoteSchemaError);
      const err = caught as RemoteSchemaError;
      expect(err.code, item.label).toBe('REMOTE_SCHEMA_ERROR');
      expect(err.message, item.label).not.toContain(SENTINEL_SESSION);
      expect(err.message, item.label).not.toContain(SENTINEL_CSRF);
      expect(err.cause, item.label).toBeUndefined();
    }
  });

  it('enforces maxResponseBytes configuration, cancels oversized streams, and detects conclusive GraphQL auth errors without storing raw messages', async () => {
    expect(() => new LeetCodeGraphQLClient({ maxResponseBytes: 0 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeGraphQLClient({ maxResponseBytes: -1 })).toThrow(
      ProviderConfigurationError,
    );
    expect(() => new LeetCodeGraphQLClient({ maxResponseBytes: 1.5 })).toThrow(
      ProviderConfigurationError,
    );

    let cancelCalls = 0;
    let streamRef: ReadableStream<Uint8Array> | undefined;
    const client = new LeetCodeGraphQLClient({
      maxResponseBytes: 32,
      fetch: async () => {
        const chunks = [
          new TextEncoder().encode('{"data":{"submissionDetails":'),
          new TextEncoder().encode(`{"secret":"${SENTINEL_SESSION}"}}}`),
        ];
        streamRef = new ReadableStream<Uint8Array>({
          pull(controller) {
            const next = chunks.shift();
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
      },
    });

    const err = await client.execute({ query: 'query { ok }' }).catch((e: unknown) => e);
    expect(cancelCalls).toBe(1);
    expect(streamRef?.locked).toBe(false);
    expect(err).toBeInstanceOf(RemoteSchemaError);
    expect((err as RemoteSchemaError).message).not.toContain(SENTINEL_SESSION);

    // Raw GraphQL errors retain only safe boolean hasSessionRejectionEvidence without raw message text.
    const rawAuthClient = new LeetCodeGraphQLClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            errors: [{ message: `Authentication credentials were not provided. ${SENTINEL_SESSION}` }],
            data: { submissionDetails: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const rawAuthResult = await rawAuthClient.executeRaw({ query: 'query { submissionDetails { statusCode } }' });
    expect(rawAuthResult).toEqual({
      kind: 'graphql_errors',
      status: 200,
      reason: 'LeetCode GraphQL returned errors.',
      hasSessionRejectionEvidence: true,
    });
    expect(JSON.stringify(rawAuthResult)).not.toContain(SENTINEL_SESSION);
  });

  it('applies DEFAULT_LEETCODE_MAX_RESPONSE_BYTES by default, validates safe integer bounds, handles null bodies safely, and swallows cancel failures', async () => {
    expect(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES).toBe(1024 * 1024);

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
          new LeetCodeGraphQLClient({
            maxResponseBytes: invalid as unknown as number,
          }),
      ).toThrow(ProviderConfigurationError);
    }

    // Default limit allows response strictly within 1 MiB.
    const prefix = '{"data":{"pad":"';
    const suffix = '"}}';
    const okPayload = `${prefix}${'a'.repeat(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES - prefix.length - suffix.length)}${suffix}`;
    expect(Buffer.byteLength(okPayload, 'utf8')).toBe(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES);
    const okDefaultClient = new LeetCodeGraphQLClient({
      fetch: async () =>
        new Response(okPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const okData = await okDefaultClient.execute({ query: 'query { pad }' });
    expect(typeof okData['pad']).toBe('string');

    // Default limit cancels oversized streams, releases reader lock, and does not leak payload content.
    let defaultCancelCalls = 0;
    let defaultStreamRef: ReadableStream<Uint8Array> | undefined;
    const overChunk = new Uint8Array(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES / 2 + 1).fill(0x61);
    const markerChunk = new TextEncoder().encode(`{"data":{"secret":"${SENTINEL_SESSION}","a":"`);
    const defaultOversizedClient = new LeetCodeGraphQLClient({
      fetch: async () => {
        const pending = [markerChunk, overChunk, overChunk];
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
      },
    });
    const rawOversized = await defaultOversizedClient.executeRaw({ query: 'query { pad }' });
    expect(defaultCancelCalls).toBe(1);
    expect(defaultStreamRef?.locked).toBe(false);
    expect(rawOversized.kind).toBe('response_too_large');
    expect(JSON.stringify(rawOversized)).not.toContain(SENTINEL_SESSION);
    if (rawOversized.kind === 'response_too_large') {
      expect(rawOversized.reason).toContain(`${DEFAULT_LEETCODE_MAX_RESPONSE_BYTES}-byte`);
    }

    // Null response body never calls response.text() under the default limit.
    const textSpy = vi.fn(async () => `${'x'.repeat(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES + 1)}${SENTINEL_SESSION}`);
    const nullBodyResponse = {
      type: 'basic',
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: textSpy,
    } as unknown as Response;
    const nullBodyResult = await readBoundedResponseText(
      nullBodyResponse,
      new AbortController().signal,
    );
    expect(nullBodyResult).toEqual({ kind: 'ok', text: '' });
    expect(textSpy).not.toHaveBeenCalled();

    // Shared reader handles invalid maxBytes directly.
    await expect(
      readBoundedResponseText(
        new Response('ok'),
        new AbortController().signal,
        Number.NaN,
      ),
    ).rejects.toThrow(ProviderConfigurationError);

    // Rejecting and synchronously throwing cancel() do not cause unhandled rejections or leave locks held.
    let rejectingCancelCalls = 0;
    const rejectingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(0x61));
      },
      cancel() {
        rejectingCancelCalls += 1;
        return Promise.reject(new Error(`cancel failed ${SENTINEL_SESSION}`));
      },
    });
    const rejectingResult = await readBoundedResponseText(
      new Response(rejectingStream),
      new AbortController().signal,
      32,
    );
    expect(rejectingResult).toEqual({ kind: 'too_large' });
    expect(rejectingCancelCalls).toBe(1);
    expect(rejectingStream.locked).toBe(false);

    let throwingCancelCalls = 0;
    let mockLockReleased = false;
    const throwingCancelResponse = {
      body: {
        locked: false,
        getReader() {
          return {
            async read() {
              return { done: false, value: new Uint8Array(64).fill(0x61) };
            },
            cancel() {
              throwingCancelCalls += 1;
              throw new Error(`sync cancel failure ${SENTINEL_CSRF}`);
            },
            releaseLock() {
              mockLockReleased = true;
            },
          };
        },
      },
    } as unknown as Response;
    const throwingResult = await readBoundedResponseText(
      throwingCancelResponse,
      new AbortController().signal,
      32,
    );
    expect(throwingResult).toEqual({ kind: 'too_large' });
    expect(throwingCancelCalls).toBe(1);
    expect(mockLockReleased).toBe(true);
  });

  it('matches cf-mitigated challenge headers exactly (trimmed, case-insensitive) without misclassifying non-exact values', async () => {
    for (const challengeHeader of ['challenge', 'CHALLENGE', '  ChAlLeNgE  ']) {
      let readerCalled = false;
      let cancelCalls = 0;
      const resp = {
        type: 'basic',
        status: 200,
        headers: new Headers({
          'content-type': 'application/json',
          'cf-mitigated': challengeHeader,
        }),
        body: {
          locked: false,
          getReader() {
            readerCalled = true;
            throw new Error('Should not read body');
          },
          async cancel() {
            cancelCalls += 1;
          },
        },
      } as unknown as Response;

      const raw = await new LeetCodeGraphQLClient({ fetch: async () => resp }).executeRaw({
        query: 'query { ok }',
      });
      expect(readerCalled, challengeHeader).toBe(false);
      expect(cancelCalls, challengeHeader).toBe(1);
      expect(raw.kind, challengeHeader).toBe('html_challenge');
    }

    for (const nonChallengeHeader of [undefined, '', 'challenge-bypass', 'no-challenge']) {
      const headers = new Headers({ 'content-type': 'application/json' });
      if (nonChallengeHeader !== undefined) {
        headers.set('cf-mitigated', nonChallengeHeader);
      }
      const raw = await new LeetCodeGraphQLClient({
        fetch: async () =>
          new Response(JSON.stringify({ data: { ok: true } }), { status: 200, headers }),
      }).executeRaw({ query: 'query { ok }' });
      expect(raw, String(nonChallengeHeader)).toEqual({
        kind: 'ok',
        status: 200,
        data: { ok: true },
      });
    }
  });
});
