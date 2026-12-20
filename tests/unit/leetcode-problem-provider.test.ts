import { describe, expect, it, vi } from 'vitest';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  RemoteProblemNotFoundError,
  RemoteProviderUnavailableError,
  RemoteSchemaError,
} from '../../src/core/errors.js';
import { LeetCodeProblemProvider as ExportedProvider } from '../../src/index.js';
import {
  DEFAULT_LEETCODE_MAX_RESPONSE_BYTES,
  LEETCODE_GRAPHQL_ENDPOINT,
  LEETCODE_REFERER,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-graphql-client.js';
import {
  LEETCODE_DAILY_CHALLENGE_QUERY,
  LEETCODE_PROBLEM_LIST_QUERY,
  LEETCODE_QUESTION_DATA_QUERY,
  MAX_LEETCODE_SEARCH_LIMIT,
} from '../../src/providers/leetcode/leetcode-graphql-queries.js';
import {
  LeetCodeProblemProvider,
  type LeetCodeCredentialSource,
} from '../../src/providers/leetcode/leetcode-problem-provider.js';

const SENTINEL_SESSION = 'PROVIDER_SESSION_SECRET_999';
const SENTINEL_CSRF = 'PROVIDER_CSRF_SECRET_888';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function getRequestHeaders(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('LeetCodeProblemProvider', () => {
  it('exports LeetCodeProblemProvider from the package entry point without registering it yet', () => {
    expect(ExportedProvider).toBe(LeetCodeProblemProvider);
  });

  it('searches problems anonymously with normalized variables and handles empty results', async () => {
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { variables?: { filters?: { searchKeywords?: string } } };
      if (body.variables?.filters?.searchKeywords === 'none') {
        return jsonResponse({
          data: {
            problemsetQuestionList: {
              total: 0,
              questions: [],
            },
          },
        });
      }

      return jsonResponse({
        data: {
          problemsetQuestionList: {
            total: 1,
            questions: [
              {
                questionId: '2900',
                questionFrontendId: '2696',
                title: 'Minimum String Length After Removing Substrings',
                titleSlug: 'minimum-string-length-after-removing-substrings',
                difficulty: 'Easy',
                isPaidOnly: false,
                topicTags: [{ name: 'String', slug: 'string' }],
              },
            ],
          },
        },
      });
    });

    const getCredentialsSpy = vi.fn(async () => ({
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    }));
    const validateSessionSpy = vi.fn();

    const provider = new LeetCodeProblemProvider({
      fetch: fetchMock,
      credentials: {
        getSessionCredentials: getCredentialsSpy,
        validateSession: validateSessionSpy,
      } as LeetCodeCredentialSource,
    });

    const results = await provider.searchProblems({
      query: '  substring ',
      difficulty: 'easy',
      tags: ['String', ' stack ', 'string'],
      limit: 500,
    });

    expect(results).toEqual([
      {
        id: 2900,
        frontendId: '2696',
        slug: 'minimum-string-length-after-removing-substrings',
        title: 'Minimum String Length After Removing Substrings',
        difficulty: 'easy',
        tags: ['String'],
        isPaidOnly: false,
      },
    ]);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(LEETCODE_GRAPHQL_ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    const headers = getRequestHeaders(init);
    expect(headers['Referer']).toBe(LEETCODE_REFERER);
    expect(headers['Cookie']).toBeUndefined();
    expect(headers['x-csrftoken']).toBeUndefined();

    expect(JSON.parse(String(init?.body))).toEqual({
      query: LEETCODE_PROBLEM_LIST_QUERY,
      variables: {
        categorySlug: '',
        limit: MAX_LEETCODE_SEARCH_LIMIT,
        skip: 0,
        filters: {
          searchKeywords: 'substring',
          difficulty: 'EASY',
          tags: ['string', 'stack'],
        },
      },
    });

    const emptyResults = await provider.searchProblems({ query: 'none' });
    expect(emptyResults).toEqual([]);
    expect(getCredentialsSpy).not.toHaveBeenCalled();
    expect(validateSessionSpy).not.toHaveBeenCalled();

    await expect(provider.searchProblems({ limit: 0 })).rejects.toThrow(InvalidIdentifierError);
    await expect(provider.searchProblems({ limit: -3 })).rejects.toThrow(InvalidIdentifierError);
  });

  it('fetches a canonical-slug question anonymously without accessing credentials', async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        data: {
          question: {
            questionId: '1',
            questionFrontendId: '1',
            title: 'Two Sum',
            titleSlug: 'two-sum',
            difficulty: 'Easy',
            isPaidOnly: false,
            content: '<p>Given an array of integers...</p>',
            codeSnippets: [
              {
                langSlug: 'java',
                code: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n    }\n}',
              },
            ],
            exampleTestcases: '[2,7,11,15]\n9',
            hints: ['Use a hash map.'],
          },
        },
      }),
    );

    const getCredentialsSpy = vi.fn(async () => ({
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    }));

    const provider = new LeetCodeProblemProvider({
      fetch: fetchMock,
      credentials: { getSessionCredentials: getCredentialsSpy },
    });

    const question = await provider.fetchQuestionBySlug('  Two-Sum ');
    expect(question.summary.slug).toBe('two-sum');
    expect(question.contentStatus).toBe('accessible');
    expect(question.starterSnippets).toHaveProperty('java');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getCredentialsSpy).not.toHaveBeenCalled();

    const [, init] = fetchMock.mock.calls[0]!;
    expect(getRequestHeaders(init)['Cookie']).toBeUndefined();
    expect(getRequestHeaders(init)['x-csrftoken']).toBeUndefined();
    expect(JSON.parse(String(init?.body))).toEqual({
      query: LEETCODE_QUESTION_DATA_QUERY,
      variables: { titleSlug: 'two-sum' },
    });
  });

  it('rejects empty, invalid, traversal, and numeric/frontend-ID slug inputs before any request', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const provider = new LeetCodeProblemProvider({ fetch: fetchMock });

    for (const badSlug of ['', '   ', '../two-sum', 'two/sum', 'two.sum', '1', '2696', 'LCR 001']) {
      await expect(provider.fetchQuestionBySlug(badSlug)).rejects.toThrow(InvalidIdentifierError);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches daily challenge anonymously and handles null question / null challenge payloads explicitly', async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            activeDailyCodingChallengeQuestion: {
              date: '2026-12-12',
              link: '/problems/two-sum/',
              question: {
                questionId: '1',
                questionFrontendId: '1',
                title: 'Two Sum',
                titleSlug: 'two-sum',
                difficulty: 'Easy',
                isPaidOnly: false,
                content: '<p>Problem</p>',
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            activeDailyCodingChallengeQuestion: null,
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            activeDailyCodingChallengeQuestion: {
              date: '2026-12-12',
              question: null,
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            activeDailyCodingChallengeQuestion: {
              date: '2026-02-30',
              question: null,
            },
          },
        }),
      );

    const provider = new LeetCodeProblemProvider({ fetch: fetchMock });

    const daily = await provider.fetchDailyChallenge();
    expect(daily.date).toBe('2026-12-12');
    expect(daily.question.summary.slug).toBe('two-sum');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      query: LEETCODE_DAILY_CHALLENGE_QUERY,
    });

    await expect(provider.fetchDailyChallenge()).rejects.toThrow(RemoteProblemNotFoundError);
    await expect(provider.fetchDailyChallenge()).rejects.toThrow(RemoteProblemNotFoundError);
    await expect(provider.fetchDailyChallenge()).rejects.toThrow(RemoteSchemaError);
  });

  it('maps valid question: null to RemoteProblemNotFoundError instead of RemoteSchemaError', async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        data: {
          question: null,
        },
      }),
    );

    const provider = new LeetCodeProblemProvider({ fetch: fetchMock });
    const err = await provider.fetchQuestionBySlug('nonexistent-slug').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteProblemNotFoundError);
    expect(err).not.toBeInstanceOf(RemoteSchemaError);
  });

  const restrictedPayload = {
    data: {
      question: {
        questionId: '158',
        questionFrontendId: '158',
        title: 'Read N Characters Given read4 II',
        titleSlug: 'read-n-characters-given-read4-ii-call-multiple-times',
        difficulty: 'Hard',
        isPaidOnly: true,
        content: null,
      },
    },
  };
  const entitledPayload = {
    data: {
      question: {
        questionId: '158',
        questionFrontendId: '158',
        title: 'Read N Characters Given read4 II',
        titleSlug: 'read-n-characters-given-read4-ii-call-multiple-times',
        difficulty: 'Hard',
        isPaidOnly: true,
        content: '<p>Paid problem statement unlocked.</p>',
      },
    },
  };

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

  it('retries restricted paid-only content once with injected credentials and preserves restricted result when absent or non-entitled', async () => {
    // Without credential source -> single anonymous call returns restricted_inferred
    const anonFetch = vi.fn<FetchLike>(async () => jsonResponse(restrictedPayload));
    const anonProvider = new LeetCodeProblemProvider({ fetch: anonFetch });
    const anonQuestion = await anonProvider.fetchQuestionBySlug(
      'read-n-characters-given-read4-ii-call-multiple-times',
    );
    expect(anonQuestion.contentStatus).toBe('restricted_inferred');
    expect(anonFetch).toHaveBeenCalledTimes(1);

    // With injected credential source (entitled) -> anonymous first, then single authenticated retry
    const retryFetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse(restrictedPayload))
      .mockResolvedValueOnce(jsonResponse(entitledPayload));
    const getCredentialsSpy = vi.fn(async () => ({
      leetcodeSession: SENTINEL_SESSION,
      csrfToken: SENTINEL_CSRF,
    }));

    const authProvider = new LeetCodeProblemProvider({
      fetch: retryFetch,
      credentials: { getSessionCredentials: getCredentialsSpy },
    });
    const unlocked = await authProvider.fetchQuestionBySlug(
      'read-n-characters-given-read4-ii-call-multiple-times',
    );
    expect(unlocked.contentStatus).toBe('accessible');
    expect(unlocked.contentHtml).toBe('<p>Paid problem statement unlocked.</p>');
    expect(retryFetch).toHaveBeenCalledTimes(2);
    expect(getCredentialsSpy).toHaveBeenCalledTimes(1);

    const firstHeaders = getRequestHeaders(retryFetch.mock.calls[0]?.[1]);
    const secondHeaders = getRequestHeaders(retryFetch.mock.calls[1]?.[1]);
    expect(firstHeaders['Cookie']).toBeUndefined();
    expect(secondHeaders['Cookie']).toBe(
      `LEETCODE_SESSION=${SENTINEL_SESSION}; csrftoken=${SENTINEL_CSRF}`,
    );
    expect(secondHeaders['x-csrftoken']).toBe(SENTINEL_CSRF);

    // Non-entitled paid question retry still returns valid restricted_inferred after 1 retry
    const nonEntitledQuestionFetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse(restrictedPayload))
      .mockResolvedValueOnce(jsonResponse(restrictedPayload));
    const nonEntitledProvider = new LeetCodeProblemProvider({
      fetch: nonEntitledQuestionFetch,
      credentials: { getSessionCredentials: getCredentialsSpy },
    });
    const nonEntitledQuestion = await nonEntitledProvider.fetchQuestionBySlug(
      'read-n-characters-given-read4-ii-call-multiple-times',
    );
    expect(nonEntitledQuestion.contentStatus).toBe('restricted_inferred');
    expect(nonEntitledQuestion.contentHtml).toBeNull();
    expect(nonEntitledQuestionFetch).toHaveBeenCalledTimes(2);

    // Entitled paid-only daily challenge retry unlocks content
    const dailyRetryFetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            activeDailyCodingChallengeQuestion: {
              date: '2026-12-12',
              question: restrictedPayload.data.question,
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            activeDailyCodingChallengeQuestion: {
              date: '2026-12-12',
              question: entitledPayload.data.question,
            },
          },
        }),
      );
    const dailyProvider = new LeetCodeProblemProvider({
      fetch: dailyRetryFetch,
      credentials: { getSessionCredentials: getCredentialsSpy },
    });
    const dailyUnlocked = await dailyProvider.fetchDailyChallenge();
    expect(dailyUnlocked.question.contentStatus).toBe('accessible');
    expect(dailyRetryFetch).toHaveBeenCalledTimes(2);

    // Non-entitled paid-only daily challenge retry preserves valid restricted_inferred result
    const dailyRestrictedPayload = jsonResponse({
      data: {
        activeDailyCodingChallengeQuestion: {
          date: '2026-12-12',
          question: restrictedPayload.data.question,
        },
      },
    });
    const dailyNonEntitledFetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(dailyRestrictedPayload)
      .mockResolvedValueOnce(dailyRestrictedPayload.clone());
    const dailyNonEntitledProvider = new LeetCodeProblemProvider({
      fetch: dailyNonEntitledFetch,
      credentials: { getSessionCredentials: getCredentialsSpy },
    });
    const dailyRestricted = await dailyNonEntitledProvider.fetchDailyChallenge();
    expect(dailyRestricted.question.contentStatus).toBe('restricted_inferred');
    expect(dailyRestricted.question.contentHtml).toBeNull();
    expect(dailyNonEntitledFetch).toHaveBeenCalledTimes(2);
  });

  it('recovers anonymous results on expected credential errors while propagating programming and unexpected errors', async () => {
    for (const failure of [
      new AuthenticationRequiredError(),
      new KeychainUnavailableError('read'),
      new InvalidCredentialsError(),
    ]) {
      const questionFetch = vi.fn<FetchLike>(async () => jsonResponse(restrictedPayload));
      const questionProvider = new LeetCodeProblemProvider({
        fetch: questionFetch,
        credentials: {
          async getSessionCredentials() {
            throw failure;
          },
        },
      });
      const questionResult = await questionProvider.fetchQuestionBySlug(
        'read-n-characters-given-read4-ii-call-multiple-times',
      );
      expect(questionResult.contentStatus).toBe('restricted_inferred');
      expect(questionFetch).toHaveBeenCalledTimes(1);

      const dailyFetch = vi.fn<FetchLike>(async () =>
        jsonResponse({
          data: {
            activeDailyCodingChallengeQuestion: {
              date: '2026-12-12',
              question: restrictedPayload.data.question,
            },
          },
        }),
      );
      const dailyProvider = new LeetCodeProblemProvider({
        fetch: dailyFetch,
        credentials: {
          async getSessionCredentials() {
            throw failure;
          },
        },
      });
      const dailyResult = await dailyProvider.fetchDailyChallenge();
      expect(dailyResult.question.contentStatus).toBe('restricted_inferred');
      expect(dailyFetch).toHaveBeenCalledTimes(1);
    }

    // Programming errors and unexpected errors from getSessionCredentials() must propagate
    for (const bug of [
      new TypeError('Cannot read properties of undefined'),
      new ReferenceError('missingCredentialHelper is not defined'),
      new Error('Unexpected credential store fault'),
    ]) {
      const fetchMock = vi.fn<FetchLike>(async () => jsonResponse(restrictedPayload));
      const provider = new LeetCodeProblemProvider({
        fetch: fetchMock,
        credentials: {
          async getSessionCredentials() {
            throw bug;
          },
        },
      });

      await expect(
        provider.fetchQuestionBySlug('read-n-characters-given-read4-ii-call-multiple-times'),
      ).rejects.toBe(bug);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    // Credentials containing invalid header chars are safely skipped without crash
    const invalidTokenFetch = vi.fn<FetchLike>(async () => jsonResponse(restrictedPayload));
    const invalidTokenProvider = new LeetCodeProblemProvider({
      fetch: invalidTokenFetch,
      credentials: {
        async getSessionCredentials() {
          return { leetcodeSession: 'bad\nsession', csrfToken: SENTINEL_CSRF };
        },
      },
    });
    const skipped = await invalidTokenProvider.fetchQuestionBySlug(
      'read-n-characters-given-read4-ii-call-multiple-times',
    );
    expect(skipped.contentStatus).toBe('restricted_inferred');
    expect(invalidTokenFetch).toHaveBeenCalledTimes(1);
  });

  it('propagates sanitized HTTP 403/429/5xx, timeout, GraphQL, malformed JSON, non-JSON, and schema errors without leaking secrets', async () => {
    const validCredentials: LeetCodeCredentialSource = {
      async getSessionCredentials() {
        return { leetcodeSession: SENTINEL_SESSION, csrfToken: SENTINEL_CSRF };
      },
    };

    // Paid retry fails with HTTP 403, 429, and 5xx containing secrets in upstream bodies -> sanitized
    for (const [status, contentType] of [
      [403, 'application/json'],
      [429, 'text/plain'],
      [503, 'text/plain'],
    ] as const) {
      const retryHttpFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(jsonResponse(restrictedPayload))
        .mockResolvedValueOnce(
          new Response(`Rejected ${SENTINEL_SESSION} ${SENTINEL_CSRF}`, {
            status,
            headers: { 'content-type': contentType },
          }),
        );
      const httpProvider = new LeetCodeProblemProvider({
        fetch: retryHttpFetch,
        credentials: validCredentials,
      });

      const retryErr = await httpProvider
        .fetchQuestionBySlug('read-n-characters-given-read4-ii-call-multiple-times')
        .catch((e: unknown) => e);
      expect(retryErr).toBeInstanceOf(RemoteProviderUnavailableError);
      expect((retryErr as RemoteProviderUnavailableError).httpStatus).toBe(status);
      assertNoSecretsInError(retryErr);
      expect(retryHttpFetch).toHaveBeenCalledTimes(2);
    }

    // Paid retry receives malformed JSON and non-JSON response -> RemoteSchemaError without leaking secrets
    for (const retryResponse of [
      new Response(`{broken json ${SENTINEL_SESSION} ${SENTINEL_CSRF}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(`plain text ${SENTINEL_SESSION} ${SENTINEL_CSRF}`, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      }),
    ]) {
      const retryBadBodyFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(jsonResponse(restrictedPayload))
        .mockResolvedValueOnce(retryResponse);
      const schemaRetryProvider = new LeetCodeProblemProvider({
        fetch: retryBadBodyFetch,
        credentials: validCredentials,
      });

      const retryErr = await schemaRetryProvider
        .fetchQuestionBySlug('read-n-characters-given-read4-ii-call-multiple-times')
        .catch((e: unknown) => e);
      expect(retryErr).toBeInstanceOf(RemoteSchemaError);
      assertNoSecretsInError(retryErr);
      expect(retryBadBodyFetch).toHaveBeenCalledTimes(2);
    }

    // Timeout -> RemoteProviderUnavailableError
    const abortFetch = vi.fn<FetchLike>(async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const timeoutProvider = new LeetCodeProblemProvider({ fetch: abortFetch, timeoutMs: 10 });
    await expect(timeoutProvider.searchProblems({ query: 'two' })).rejects.toThrow(
      RemoteProviderUnavailableError,
    );

    // GraphQL errors and renamed schema fields -> RemoteSchemaError
    const gqlErrorProvider = new LeetCodeProblemProvider({
      fetch: async () => jsonResponse({ errors: [{ message: 'Internal failure' }] }),
    });
    await expect(gqlErrorProvider.fetchQuestionBySlug('two-sum')).rejects.toThrow(RemoteSchemaError);

    const schemaMismatchProvider = new LeetCodeProblemProvider({
      fetch: async () => jsonResponse({ data: { wrongKey: {} } }),
    });
    await expect(schemaMismatchProvider.searchProblems({})).rejects.toThrow(RemoteSchemaError);
  });

  it('bounds GraphQL responses by default without requiring caller maxResponseBytes configuration', async () => {
    let cancelCalls = 0;
    let streamRef: ReadableStream<Uint8Array> | undefined;
    const overHalf = new Uint8Array(DEFAULT_LEETCODE_MAX_RESPONSE_BYTES / 2 + 1).fill(0x61);
    const marker = new TextEncoder().encode(`{"data":{"secret":"${SENTINEL_SESSION}","a":"`);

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

    const provider = new LeetCodeProblemProvider({ fetch: fetchMock });
    const err = await provider.searchProblems({}).catch((e: unknown) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancelCalls).toBe(1);
    expect(streamRef?.locked).toBe(false);
    expect(err).toBeInstanceOf(RemoteSchemaError);
    expect((err as RemoteSchemaError).message).toContain(
      `${DEFAULT_LEETCODE_MAX_RESPONSE_BYTES}-byte`,
    );
    expect(String(err)).not.toContain(SENTINEL_SESSION);
  });
});
