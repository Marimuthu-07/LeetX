import { describe, expect, it, vi } from 'vitest';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  LeetxError,
  RemoteSubmissionOutcomeUnknownError,
  UnsupportedLanguageError,
} from '../../src/core/errors.js';
import { LeetCodeSubmissionProvider as ExportedSubmissionProvider } from '../../src/index.js';
import type { LanguageDescriptor } from '../../src/languages/catalog.js';
import type { FetchLike } from '../../src/providers/leetcode/leetcode-graphql-client.js';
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

  it('checks submission status via single GET without requiring slug and uses injected clock', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({
          state: 'SUCCESS',
          status_code: 10,
          status_msg: 'Accepted',
          run_success: true,
          total_correct: 42,
          total_testcases: 42,
          runtime: 8,
          memory: 14200,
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
      runtimeMs: 8,
      passedTestcases: 42,
      totalTestcases: 42,
      detail: 'Submission was accepted.',
      rawStatus: 'Accepted',
    });
    expect(credentials.getSessionCredentials).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://leetcode.com/submissions/detail/1482910421/check/');
    expect(init?.method).toBe('GET');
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
        new Response(JSON.stringify({ state: 'PENDING' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const customClientProvider = new LeetCodeSubmissionProvider({
      statusClient: injectedStatusClient,
      credentials: validCredentialsSource(),
      now: () => new Date('2026-12-13T16:05:00.000Z'),
    });
    await expect(customClientProvider.getSubmissionStatus({ submissionId: '999' })).resolves.toEqual({
      submissionId: '999',
      status: 'pending',
      checkedAt: '2026-12-13T16:05:00.000Z',
      detail: 'Submission is queued and pending evaluation.',
      rawStatus: 'PENDING',
    });
  });
});
