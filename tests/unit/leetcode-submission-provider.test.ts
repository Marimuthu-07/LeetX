import { describe, expect, it, vi } from 'vitest';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  LeetxError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  RemoteSubmissionOutcomeUnknownError,
  SessionExpiredError,
  UnsupportedLanguageError,
} from '../../src/core/errors.js';
import { LeetCodeSubmissionProvider as ExportedSubmissionProvider } from '../../src/index.js';
import type { LanguageDescriptor } from '../../src/languages/catalog.js';
import {
  LEETCODE_GRAPHQL_ENDPOINT,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-graphql-client.js';
import { LEETCODE_SUBMISSION_DETAILS_QUERY } from '../../src/providers/leetcode/leetcode-graphql-queries.js';
import type { LeetCodeCredentialSource } from '../../src/providers/leetcode/leetcode-problem-provider.js';
import { LeetCodeSubmissionProvider } from '../../src/providers/leetcode/leetcode-submission-provider.js';
import { LeetCodeSubmissionStatusClient } from '../../src/providers/leetcode/leetcode-submission-status-client.js';
import type {
  SubmissionRequest,
  SubmissionStatusQuery,
} from '../../src/providers/provider.interface.js';

const SENTINEL_SESSION = 'PROVIDER_SUBMIT_SESSION_SECRET_444';
const SENTINEL_CSRF = 'PROVIDER_SUBMIT_CSRF_SECRET_555';
const SENTINEL_CODE = 'package solution\nfunc twoSum() {} // SECRET_PROVIDER_CODE_666';

function validCredentialsSource(): LeetCodeCredentialSource {
  return {
    getSessionCredentials: vi.fn(async () => ({
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    })),
  };
}

function assertNoSecretsInError(error: unknown): void {
  const errObj = error as { stack?: string; cause?: unknown };
  expect(String(error)).not.toContain(SENTINEL_SESSION);
  expect(String(error)).not.toContain(SENTINEL_CSRF);
  expect(String(error)).not.toContain(SENTINEL_CODE);
  expect(String(error)).not.toContain('SECRET_PROVIDER_CODE_666');
  expect(errObj.stack ?? '').not.toContain(SENTINEL_SESSION);
  expect(errObj.stack ?? '').not.toContain(SENTINEL_CSRF);
  expect(errObj.stack ?? '').not.toContain('SECRET_PROVIDER_CODE_666');
  expect(errObj.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain(SENTINEL_SESSION);
  expect(JSON.stringify(error)).not.toContain(SENTINEL_CSRF);
  expect(JSON.stringify(error)).not.toContain('SECRET_PROVIDER_CODE_666');
}

describe('LeetCodeSubmissionProvider', () => {
  it('exports LeetCodeSubmissionProvider and exposes getSubmissionStatus', () => {
    expect(ExportedSubmissionProvider).toBe(LeetCodeSubmissionProvider);
    const provider = new LeetCodeSubmissionProvider();
    expect(typeof provider.getSubmissionStatus).toBe('function');
  });

  it('submits valid solution using externalId, canonical slug, mapped language slug, and returns pending receipt', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(JSON.stringify({ submission_id: 55443322 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const credentials = validCredentialsSource();
    const provider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials,
      now: () => new Date('2026-12-13T10:15:30.000Z'),
    });

    // Include extra local/frontend ID properties at runtime to ensure only externalId is used.
    const requestWithExtraIds = {
      problem: {
        id: 9999,
        workspaceId: 42,
        frontendId: '2696',
        externalId: '2900',
        slug: '  Minimum-String-Length-After-Removing-Substrings ',
      },
      languageId: 'go',
      code: SENTINEL_CODE,
    } as unknown as SubmissionRequest;

    const receipt = await provider.submitSolution(requestWithExtraIds);

    expect(receipt).toEqual({
      submissionId: '55443322',
      status: 'pending',
      submittedAt: '2026-12-13T10:15:30.000Z',
    });
    expect(credentials.getSessionCredentials).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://leetcode.com/problems/minimum-string-length-after-removing-substrings/submit/',
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      question_id: '2900',
      lang: 'golang',
      typed_code: SENTINEL_CODE,
    });
  });

  it('maps language aliases via catalog (e.g. py -> python3, cs -> csharp, c++ -> cpp)', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(JSON.stringify({ submission_id: 101 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const provider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials: validCredentialsSource(),
    });

    for (const [alias, expectedLang] of [
      ['py', 'python3'],
      ['cs', 'csharp'],
      ['c++', 'cpp'],
      ['js', 'javascript'],
      ['ts', 'typescript'],
    ] as const) {
      await provider.submitSolution({
        problem: { externalId: '1', slug: 'two-sum' },
        languageId: alias,
        code: 'code',
      });
      const lastCall = fetchMock.mock.calls.at(-1)!;
      expect(JSON.parse(String(lastCall[1]?.body)).lang).toBe(expectedLang);
    }
  });

  it('rejects malformed requests, unsupported languages, empty code, invalid externalId, and invalid slug before credentials or network', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const getCredentialsSpy = vi.fn(async () => ({
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    }));

    const provider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials: { getSessionCredentials: getCredentialsSpy },
    });

    await expect(provider.submitSolution(null as unknown as SubmissionRequest)).rejects.toThrow(
      LeetxError,
    );

    for (const badId of ['', '0', '-5', '01', '1.2', 'LCR 001', 'two-sum']) {
      await expect(
        provider.submitSolution({
          problem: { externalId: badId, slug: 'two-sum' },
          languageId: 'python3',
          code: 'class Solution: pass',
        }),
      ).rejects.toThrow(InvalidIdentifierError);
    }

    for (const badSlug of [undefined, '', '   ', '../two-sum', '1', 'two/sum', 'two.sum']) {
      await expect(
        provider.submitSolution({
          problem: { externalId: '1', slug: badSlug },
          languageId: 'python3',
          code: 'class Solution: pass',
        }),
      ).rejects.toThrow(InvalidIdentifierError);
    }

    for (const badLang of ['', '   ', 'brainfuck', 'rust-unknown']) {
      await expect(
        provider.submitSolution({
          problem: { externalId: '1', slug: 'two-sum' },
          languageId: badLang,
          code: 'class Solution: pass',
        }),
      ).rejects.toThrow(UnsupportedLanguageError);
    }

    for (const badCode of ['', '   \n\t  ']) {
      await expect(
        provider.submitSolution({
          problem: { externalId: '1', slug: 'two-sum' },
          languageId: 'python3',
          code: badCode,
        }),
      ).rejects.toThrow(LeetxError);
    }

    // Descriptor present in catalog without a valid LeetCode language slug
    const noSlugProvider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials: { getSessionCredentials: getCredentialsSpy },
      resolveLanguage: () =>
        ({
          id: 'custom',
          displayName: 'Custom',
          fileExtension: '.cst',
          defaultEntryFile: 'solution.cst',
          leetcodeSlug: '   ',
          aliases: ['custom'],
        }) satisfies LanguageDescriptor,
    });
    await expect(
      noSlugProvider.submitSolution({
        problem: { externalId: '1', slug: 'two-sum' },
        languageId: 'custom',
        code: 'print(1)',
      }),
    ).rejects.toThrow(UnsupportedLanguageError);

    expect(getCredentialsSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates missing, invalid, and keychain credential errors before network access', async () => {
    const fetchMock = vi.fn<FetchLike>();

    const noSourceProvider = new LeetCodeSubmissionProvider({ fetch: fetchMock });
    await expect(
      noSourceProvider.submitSolution({
        problem: { externalId: '1', slug: 'two-sum' },
        languageId: 'python3',
        code: 'pass',
      }),
    ).rejects.toThrow(AuthenticationRequiredError);

    for (const credErr of [
      new AuthenticationRequiredError(),
      new InvalidCredentialsError(),
      new KeychainUnavailableError('read'),
    ]) {
      const provider = new LeetCodeSubmissionProvider({
        fetch: fetchMock,
        credentials: {
          async getSessionCredentials() {
            throw credErr;
          },
        },
      });
      await expect(
        provider.submitSolution({
          problem: { externalId: '1', slug: 'two-sum' },
          languageId: 'python3',
          code: 'pass',
        }),
      ).rejects.toBe(credErr);
    }

    const malformedCredsProvider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials: {
        async getSessionCredentials() {
          return { leetcodeSession: `bad;${SENTINEL_SESSION}`, csrfToken: SENTINEL_CSRF };
        },
      },
    });
    const malformedErr = await malformedCredsProvider
      .submitSolution({
        problem: { externalId: '1', slug: 'two-sum' },
        languageId: 'python3',
        code: SENTINEL_CODE,
      })
      .catch((e: unknown) => e);
    expect(malformedErr).toBeInstanceOf(InvalidCredentialsError);
    assertNoSecretsInError(malformedErr);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never retries on ambiguous outcome and leaks no secrets', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      throw new Error(`socket hang up ${SENTINEL_SESSION} ${SENTINEL_CODE}`);
    });

    const provider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials: validCredentialsSource(),
    });

    const err = await provider
      .submitSolution({
        problem: { externalId: '1', slug: 'two-sum' },
        languageId: 'python3',
        code: SENTINEL_CODE,
      })
      .catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
    assertNoSecretsInError(err);
  });

  it('checks submission status via single GraphQL POST without requiring slug and uses injected clock', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({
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
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const credentials = validCredentialsSource();
    const provider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials,
      now: () => new Date('2026-12-13T16:00:00.000Z'),
    });

    const outcome = await provider.getSubmissionStatus({
      submissionId: '  1482910421 ',
    });

    expect(outcome).toEqual({
      submissionId: '1482910421',
      status: 'accepted',
      checkedAt: '2026-12-13T16:00:00.000Z',
      runtimeMs: 45,
      memoryKb: 47032,
      passedTestcases: 65,
      totalTestcases: 65,
      detail: 'Submission was accepted.',
      rawStatus: '10',
    });
    expect(credentials.getSessionCredentials).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(LEETCODE_GRAPHQL_ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    expect(body).toEqual({
      query: LEETCODE_SUBMISSION_DETAILS_QUERY,
      variables: { submissionId: '1482910421' },
    });
    expect(body.query).not.toMatch(/\bcode\b|\btypedCode\b|\blastTestcase\b|\bexpectedOutput\b|\bstdOutput\b/);
  });

  it('supports injected statusClient and validates status query and credentials before network access', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const getCredentialsSpy = vi.fn(async () => ({
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    }));

    const provider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials: { getSessionCredentials: getCredentialsSpy },
    });

    await expect(
      provider.getSubmissionStatus(null as unknown as SubmissionStatusQuery),
    ).rejects.toThrow(LeetxError);

    for (const badId of ['', '0', '-1', '01', 'abc', '12/34']) {
      await expect(provider.getSubmissionStatus({ submissionId: badId })).rejects.toThrow(
        InvalidIdentifierError,
      );
    }

    expect(getCredentialsSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    const noCredsProvider = new LeetCodeSubmissionProvider({ fetch: fetchMock });
    await expect(
      noCredsProvider.getSubmissionStatus({ submissionId: '12345' }),
    ).rejects.toThrow(AuthenticationRequiredError);

    const badCredsProvider = new LeetCodeSubmissionProvider({
      fetch: fetchMock,
      credentials: {
        async getSessionCredentials() {
          return { leetcodeSession: `bad\n${SENTINEL_SESSION}`, csrfToken: SENTINEL_CSRF };
        },
      },
    });
    const badCredsErr = await badCredsProvider
      .getSubmissionStatus({ submissionId: '12345' })
      .catch((e: unknown) => e);
    expect(badCredsErr).toBeInstanceOf(InvalidCredentialsError);
    assertNoSecretsInError(badCredsErr);
    expect(fetchMock).not.toHaveBeenCalled();

    const injectedStatusClient = new LeetCodeSubmissionStatusClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: {
              submissionDetails: {
                statusCode: 11,
                runtime: 0,
                memory: 15000000,
                totalCorrect: 12,
                totalTestcases: 65,
              },
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    });
    const customClientProvider = new LeetCodeSubmissionProvider({
      statusClient: injectedStatusClient,
      credentials: validCredentialsSource(),
      now: () => new Date('2026-12-13T16:05:00.000Z'),
    });
    await expect(customClientProvider.getSubmissionStatus({ submissionId: '999' })).resolves.toEqual({
      submissionId: '999',
      status: 'wrong_answer',
      checkedAt: '2026-12-13T16:05:00.000Z',
      runtimeMs: 0,
      memoryKb: 15000,
      passedTestcases: 12,
      totalTestcases: 65,
      detail: 'Submission failed with Wrong Answer.',
      rawStatus: '11',
    });
  });

  it('propagates auth rejection, Cloudflare challenge, rate limit, timeout, redirect, and schema errors on status lookup without retries', async () => {
    const scenarios: Array<{
      readonly label: string;
      readonly fetch: FetchLike;
      readonly expectedError: new (...args: never[]) => Error;
    }> = [
      {
        label: 'session expired 403',
        fetch: async () =>
          new Response(JSON.stringify({ detail: 'Authentication credentials were not provided.' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          }),
        expectedError: SessionExpiredError,
      },
      {
        label: 'Cloudflare challenge',
        fetch: async () =>
          new Response(`<!DOCTYPE html><html>Just a moment... ${SENTINEL_SESSION}</html>`, {
            status: 403,
            headers: { 'content-type': 'text/html' },
          }),
        expectedError: RemoteChallengeError,
      },
      {
        label: 'HTTP 429 rate limit',
        fetch: async () => new Response('Too Many Requests', { status: 429 }),
        expectedError: RemoteRateLimitError,
      },
      {
        label: 'HTTP 302 redirect',
        fetch: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://leetcode.com/accounts/login/' },
          }),
        expectedError: RemoteProviderUnavailableError,
      },
      {
        label: 'null submissionDetails',
        fetch: async () =>
          new Response(JSON.stringify({ data: { submissionDetails: null } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        expectedError: RemoteSchemaError,
      },
      {
        label: 'GraphQL errors',
        fetch: async () =>
          new Response(
            JSON.stringify({
              errors: [{ message: `Internal error ${SENTINEL_CSRF}` }],
              data: { submissionDetails: null },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        expectedError: RemoteSchemaError,
      },
    ];

    for (const scenario of scenarios) {
      const fetchSpy = vi.fn<FetchLike>(scenario.fetch);
      const provider = new LeetCodeSubmissionProvider({
        fetch: fetchSpy,
        credentials: validCredentialsSource(),
      });
      const err = await provider
        .getSubmissionStatus({ submissionId: '1482910421' })
        .catch((e: unknown) => e);
      expect(fetchSpy, scenario.label).toHaveBeenCalledTimes(1);
      expect(err, scenario.label).toBeInstanceOf(scenario.expectedError);
      assertNoSecretsInError(err);
    }

    const timeoutFetch = vi.fn<FetchLike>(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error(`Aborted ${SENTINEL_SESSION}`);
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const timeoutProvider = new LeetCodeSubmissionProvider({
      fetch: timeoutFetch,
      timeoutMs: 20,
      credentials: validCredentialsSource(),
    });
    const timeoutErr = await timeoutProvider
      .getSubmissionStatus({ submissionId: '1482910421' })
      .catch((e: unknown) => e);
    expect(timeoutFetch).toHaveBeenCalledTimes(1);
    expect(timeoutErr).toBeInstanceOf(RemoteProviderUnavailableError);
    assertNoSecretsInError(timeoutErr);
  });
});
