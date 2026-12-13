import { describe, expect, it, vi } from 'vitest';
import {
  ProviderCapabilityError,
  ProviderConfigurationError,
  RemoteSubmissionOutcomeUnknownError,
} from '../../src/core/errors.js';
import { createDefaultProviderRegistry } from '../../src/providers/default-registry.js';
import type { FetchLike } from '../../src/providers/leetcode/leetcode-graphql-client.js';
import { LeetCodeProblemProvider } from '../../src/providers/leetcode/leetcode-problem-provider.js';
import { LeetCodeSubmissionProvider } from '../../src/providers/leetcode/leetcode-submission-provider.js';
import { ProviderRegistry } from '../../src/providers/provider-registry.js';

const SENTINEL_SESSION = 'REGISTRY_SESSION_SECRET_123';
const SENTINEL_CSRF = 'REGISTRY_CSRF_SECRET_456';

describe('createDefaultProviderRegistry submission integration', () => {
  it('registers local (submission: false) and leetcode (submission: true, submissionStatus: true) without eager auth or network calls', () => {
    const createAuthSpy = vi.fn();
    const fetchSpy = vi.fn<FetchLike>();

    const registry = createDefaultProviderRegistry({
      fetch: fetchSpy,
      createAuthService: createAuthSpy,
    });

    expect(registry.getCapabilities('local')).toEqual({
      remoteSearch: false,
      dailyChallenge: false,
      authentication: false,
      submission: false,
      submissionStatus: false,
    });
    expect(() => registry.getSubmissionProvider('local')).toThrow(ProviderCapabilityError);

    expect(registry.getCapabilities('leetcode')).toEqual({
      remoteSearch: true,
      dailyChallenge: true,
      authentication: true,
      submission: true,
      submissionStatus: true,
    });

    const submissionProvider = registry.getSubmissionProvider('leetcode');
    expect(submissionProvider).toBeInstanceOf(LeetCodeSubmissionProvider);
    expect(typeof submissionProvider.getSubmissionStatus).toBe('function');

    expect(createAuthSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reuses lazy getAuth() credentials and preserves fetch/userAgent DI for getSubmissionStatus and rejects capability mismatches', async () => {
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

    const registry = createDefaultProviderRegistry({
      fetch: fetchMock,
      userAgent: 'LeetX-Status-Registry/1.0',
      credentials: {
        getSessionCredentials: async () => ({
          leetcodeSession: SENTINEL_SESSION,
          csrfToken: SENTINEL_CSRF,
        }),
      },
    });

    const outcome = await registry.getSubmissionProvider('leetcode').getSubmissionStatus!({
      submissionId: '555666',
    });
    expect(outcome.submissionId).toBe('555666');
    expect(outcome.status).toBe('accepted');
    expect(outcome.runtimeMs).toBe(45);
    expect(outcome.memoryKb).toBe(47032);
    expect(outcome.passedTestcases).toBe(65);
    expect(outcome.totalTestcases).toBe(65);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://leetcode.com/graphql/');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['User-Agent']).toBe(
      'LeetX-Status-Registry/1.0',
    );

    // Capability mismatch: LeetCodeProblemProvider declares submissionStatus: true, but supplied
    // SubmissionProvider lacks getSubmissionStatus().
    const mismatchRegistry = new ProviderRegistry();
    expect(() =>
      mismatchRegistry.register({
        problem: new LeetCodeProblemProvider(),
        auth: {
          isAuthenticated: async () => false,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: {
          submitSolution: async () => ({ submissionId: '1', status: 'pending' }),
        },
      }),
    ).toThrow(ProviderConfigurationError);
  });

  it('reuses lazy getAuth() credentials and preserves fetch, timeoutMs, and userAgent DI for submission', async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(JSON.stringify({ submission_id: 778899 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const getSessionCredentialsSpy = vi.fn(async () => ({
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    }));
    const createAuthSpy = vi.fn(() => ({
      isAuthenticated: async () => true,
      loginInteractive: async () => {},
      logout: async () => {},
      getStatus: async () => ({
        providerId: 'leetcode' as const,
        state: 'authenticated' as const,
        authenticated: true,
      }),
      getSessionCredentials: getSessionCredentialsSpy,
    }));

    const registry = createDefaultProviderRegistry({
      fetch: fetchMock,
      timeoutMs: 5000,
      userAgent: 'LeetX-Registry-Test/1.0',
      createAuthService: createAuthSpy,
    });

    expect(createAuthSpy).not.toHaveBeenCalled();
    expect(getSessionCredentialsSpy).not.toHaveBeenCalled();

    const submissionProvider = registry.getSubmissionProvider('leetcode');
    const receipt = await submissionProvider.submitSolution({
      problem: { externalId: '1', slug: 'two-sum' },
      languageId: 'python3',
      code: 'class Solution:\n    pass',
    });

    expect(receipt.submissionId).toBe('778899');
    expect(receipt.status).toBe('pending');
    expect(createAuthSpy).toHaveBeenCalledTimes(1);
    expect(getSessionCredentialsSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://leetcode.com/problems/two-sum/submit/');
    const headers = init?.headers as Record<string, string>;
    expect(headers['User-Agent']).toBe('LeetX-Registry-Test/1.0');
    expect(headers['x-csrftoken']).toBe(SENTINEL_CSRF);
    expect(headers['Cookie']).toBe(
      `LEETCODE_SESSION=${SENTINEL_SESSION}; csrftoken=${SENTINEL_CSRF}`,
    );
  });

  it('propagates injected timeoutMs into the registered LeetCode submission client', async () => {
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const registry = createDefaultProviderRegistry({
      fetch: fetchMock,
      timeoutMs: 20,
      credentials: {
        getSessionCredentials: async () => ({
          leetcodeSession: SENTINEL_SESSION,
          csrfToken: SENTINEL_CSRF,
        }),
      },
    });

    const err = await registry
      .getSubmissionProvider('leetcode')
      .submitSolution({
        problem: { externalId: '1', slug: 'two-sum' },
        languageId: 'python3',
        code: 'class Solution:\n    pass',
      })
      .catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(RemoteSubmissionOutcomeUnknownError);
  });
});
