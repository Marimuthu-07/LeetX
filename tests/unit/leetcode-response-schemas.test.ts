import { describe, expect, it } from 'vitest';
import {
  LeetxError,
  RemoteProviderUnavailableError,
  RemoteSchemaError,
} from '../../src/core/errors.js';
import { LeetCodeGraphQLClient } from '../../src/providers/leetcode/leetcode-graphql-client.js';
import {
  parseDailyChallengeResponse,
  parseProblemListResponse,
  parseQuestionDataResponse,
} from '../../src/providers/leetcode/leetcode-response-schemas.js';

describe('LeetCode GraphQL response schemas', () => {
  it('validates problemsetQuestionList responses and tolerates extra upstream fields', () => {
    const parsed = parseProblemListResponse({
      problemsetQuestionList: {
        total: 3200,
        hasMore: true,
        questions: [
          {
            questionId: '1',
            questionFrontendId: '1',
            title: 'Two Sum',
            titleSlug: 'two-sum',
            difficulty: 'Easy',
            isPaidOnly: false,
            acRate: 54.2,
            status: 'ac',
            topicTags: [
              { name: 'Array', slug: 'array', id: 'VG9waWNUYWdOb2RlOjU=' },
              { name: 'Hash Table', slug: null },
            ],
          },
        ],
      },
      extraRootField: 'ignored',
    });

    expect(parsed.problemsetQuestionList.questions).toHaveLength(1);
    expect(parsed.problemsetQuestionList.questions[0]?.titleSlug).toBe('two-sum');
  });

  it('validates questionData responses including nullable and optional fields', () => {
    const full = parseQuestionDataResponse({
      question: {
        questionId: '146',
        questionFrontendId: '146',
        title: 'LRU Cache',
        titleSlug: 'lru-cache',
        difficulty: 'Medium',
        isPaidOnly: false,
        content: '<p>Design a data structure...</p>',
        topicTags: null,
        codeSnippets: [{ lang: 'Java', langSlug: 'java', code: 'class LRUCache {}', extra: 1 }],
        exampleTestcases: '["LRUCache","put"]\n[[2],[1,1]]',
        hints: [],
        metaData: '{"classname":"LRUCache"}',
      },
    });
    expect(full.question?.questionId).toBe('146');

    const minimalMissingOptionals = parseQuestionDataResponse({
      question: {
        questionId: '200',
        questionFrontendId: '200',
        title: 'Number of Islands',
        titleSlug: 'number-of-islands',
        difficulty: 'Medium',
        isPaidOnly: false,
      },
    });
    expect(minimalMissingOptionals.question?.content).toBeUndefined();

    const nullableQuestion = parseQuestionDataResponse({ question: null });
    expect(nullableQuestion.question).toBeNull();
  });

  it('validates activeDailyCodingChallengeQuestion responses and nullable challenges', () => {
    const valid = parseDailyChallengeResponse({
      activeDailyCodingChallengeQuestion: {
        date: '2026-12-12',
        link: '/problems/two-sum/',
        userStatus: 'NotStart',
        question: {
          questionId: '1',
          questionFrontendId: '1',
          title: 'Two Sum',
          titleSlug: 'two-sum',
          difficulty: 'Easy',
          isPaidOnly: false,
          topicTags: [{ name: 'Array', slug: 'array' }],
        },
      },
    });
    expect(valid.activeDailyCodingChallengeQuestion?.date).toBe('2026-12-12');

    expect(
      parseDailyChallengeResponse({ activeDailyCodingChallengeQuestion: null })
        .activeDailyCodingChallengeQuestion,
    ).toBeNull();

    expect(
      parseDailyChallengeResponse({
        activeDailyCodingChallengeQuestion: {
          date: '2026-12-12',
          question: null,
        },
      }).activeDailyCodingChallengeQuestion?.question,
    ).toBeNull();
  });

  it('rejects missing required fields, wrong types, null required fields, and malformed nested objects with RemoteSchemaError', () => {
    const invalidListPayloads: unknown[] = [
      null,
      'string',
      [],
      {},
      { problemsetQuestionList: null },
      { problemsetQuestionList: { total: 1 } },
      {
        problemsetQuestionList: {
          questions: [{ questionFrontendId: '1', title: 'X', titleSlug: 'x', difficulty: 'Easy', isPaidOnly: false }],
        },
      },
      {
        problemsetQuestionList: {
          questions: [
            {
              questionId: 1,
              questionFrontendId: '1',
              title: 'Two Sum',
              titleSlug: 'two-sum',
              difficulty: 'Easy',
              isPaidOnly: false,
            },
          ],
        },
      },
      {
        problemsetQuestionList: {
          questions: [
            {
              questionId: null,
              questionFrontendId: '1',
              title: 'Two Sum',
              titleSlug: 'two-sum',
              difficulty: 'Easy',
              isPaidOnly: false,
            },
          ],
        },
      },
      {
        problemsetQuestionList: {
          questions: [
            {
              questionId: '1',
              questionFrontendId: '1',
              title: 'Two Sum',
              titleSlug: 'two-sum',
              difficulty: 'Easy',
              isPaidOnly: false,
              topicTags: [{ slug: 'array' }],
            },
          ],
        },
      },
    ];

    for (const payload of invalidListPayloads) {
      expect(() => parseProblemListResponse(payload)).toThrow(RemoteSchemaError);
    }

    const invalidQuestionPayloads: unknown[] = [
      {},
      {
        question: {
          questionId: '1',
          questionFrontendId: '1',
          title: 'Two Sum',
          titleSlug: 'two-sum',
          difficulty: 'Extreme',
          isPaidOnly: false,
        },
      },
      {
        question: {
          questionId: '1',
          questionFrontendId: '1',
          title: 'Two Sum',
          titleSlug: 'two-sum',
          difficulty: 'Easy',
          isPaidOnly: false,
          codeSnippets: [{ code: 'class Solution {}' }],
        },
      },
      {
        question: {
          questionId: '1',
          questionFrontendId: '1',
          title: 'Two Sum',
          titleSlug: 'two-sum',
          difficulty: 'Easy',
          isPaidOnly: 'no',
        },
      },
    ];

    for (const payload of invalidQuestionPayloads) {
      expect(() => parseQuestionDataResponse(payload)).toThrow(RemoteSchemaError);
    }

    const invalidDailyPayloads: unknown[] = [
      {},
      { activeDailyCodingChallengeQuestion: { question: null } },
      { activeDailyCodingChallengeQuestion: { date: '12-12-2026', question: null } },
      { activeDailyCodingChallengeQuestion: { date: '2026-12-12' } },
    ];

    for (const payload of invalidDailyPayloads) {
      expect(() => parseDailyChallengeResponse(payload)).toThrow(RemoteSchemaError);
    }
  });

  it('never leaks raw response values, cookies, or CSRF tokens in RemoteSchemaError or transport errors', async () => {
    const sentinelSecret = 'LEETCODE_SCHEMA_SENTINEL_9999';
    const sentinelCsrf = 'CSRF_SCHEMA_SENTINEL_8888';

    let schemaErr: unknown;
    try {
      parseProblemListResponse({
        problemsetQuestionList: {
          questions: [
            {
              questionId: `bad-${sentinelSecret}`,
              questionFrontendId: '1',
              title: sentinelCsrf,
              titleSlug: `invalid/${sentinelSecret}`,
              difficulty: `Weird-${sentinelCsrf}`,
              isPaidOnly: false,
            },
          ],
        },
      });
    } catch (error) {
      schemaErr = error;
    }

    expect(schemaErr).toBeInstanceOf(RemoteSchemaError);
    expect(schemaErr).toBeInstanceOf(LeetxError);
    const rse = schemaErr as RemoteSchemaError;
    expect(rse.message).not.toContain(sentinelSecret);
    expect(rse.message).not.toContain(sentinelCsrf);
    expect(rse.cause).toBeUndefined();

    // Verify transport unavailable errors stay distinct from RemoteSchemaError
    const client = new LeetCodeGraphQLClient({
      fetch: async () =>
        new Response('<html>Just a moment...</html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
    });

    let transportErr: unknown;
    try {
      await client.execute(
        {
          query: 'query { problemsetQuestionList { questions { questionId } } }',
          credentials: { leetcodeSession: sentinelSecret, csrfToken: sentinelCsrf },
        },
        parseProblemListResponse,
      );
    } catch (error) {
      transportErr = error;
    }

    expect(transportErr).toBeInstanceOf(RemoteProviderUnavailableError);
    expect(transportErr).not.toBeInstanceOf(RemoteSchemaError);
    expect((transportErr as RemoteProviderUnavailableError).message).not.toContain(sentinelSecret);
    expect((transportErr as RemoteProviderUnavailableError).message).not.toContain(sentinelCsrf);
  });
});
