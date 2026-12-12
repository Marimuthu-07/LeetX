import { describe, expect, it } from 'vitest';
import { RemoteConversionError } from '../../src/core/errors.js';
import { normalizeQuestionData } from '../../src/providers/leetcode/leetcode-normalizers.js';
import type { NormalizedLeetCodeQuestion } from '../../src/providers/leetcode/leetcode-normalizers.js';
import { adaptNormalizedQuestionToProblemDetail } from '../../src/providers/leetcode/leetcode-problem-adapter.js';

const TWO_SUM_HTML = `
  <p>Given an array of integers <code>nums</code>&nbsp;and an integer <code>target</code>, return <em>indices of the two numbers</em> such that they add up to <code>target</code>.</p>
  <p><strong class="example">Example 1:</strong></p>
  <pre>
  <strong>Input:</strong> nums = [2,7,11,15], target = 9
  <strong>Output:</strong> [0,1]
  <strong>Explanation:</strong> Because nums[0] + nums[1] == 9, we return [0, 1].
  </pre>
  <p><strong class="example">Example 2:</strong></p>
  <pre>
  <strong>Input:</strong> nums = [3,2,4], target = 6
  <strong>Output:</strong> [1,2]
  </pre>
  <p><strong>Constraints:</strong></p>
  <ul>
    <li><code>2 &lt;= nums.length &lt;= 10<sup>4</sup></code></li>
    <li><code>-10<sup>9</sup> &lt;= nums[i] &lt;= 10<sup>9</sup></code></li>
  </ul>
`;

function makeTwoSumNormalized(
  overrides: Partial<NormalizedLeetCodeQuestion> = {},
): NormalizedLeetCodeQuestion {
  const base = normalizeQuestionData({
    question: {
      questionId: '1',
      questionFrontendId: '1',
      title: 'Two Sum',
      titleSlug: 'two-sum',
      difficulty: 'Easy',
      isPaidOnly: false,
      topicTags: [
        { name: 'Array', slug: 'array' },
        { name: 'Hash Table', slug: 'hash-table' },
      ],
      content: TWO_SUM_HTML,
      codeSnippets: [
        {
          langSlug: 'java',
          code: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n    }\n}',
        },
        {
          langSlug: 'python3',
          code: 'class Solution:\n    def twoSum(self, nums: List[int], target: int) -> List[int]:\n        pass',
        },
      ],
      exampleTestcases: '[999,1]\n1000\n[42,0]\n42',
    },
  });

  return {
    ...base!,
    ...overrides,
  };
}

describe('LeetCode ProblemDetail adapter', () => {
  it('adapts an accessible NormalizedLeetCodeQuestion to a validated ProblemDetail without using rawExampleTestcases', () => {
    const normalized = makeTwoSumNormalized();
    const detail = adaptNormalizedQuestionToProblemDetail(normalized);

    expect(detail.id).toBe(1);
    expect(detail.frontendId).toBe('1');
    expect(detail.slug).toBe('two-sum');
    expect(detail.title).toBe('Two Sum');
    expect(detail.difficulty).toBe('easy');
    expect(detail.tags).toEqual(['Array', 'Hash Table']);
    expect(detail.isPaidOnly).toBe(false);
    expect(detail.url).toBe('https://leetcode.com/problems/two-sum/');
    expect(detail.descriptionMarkdown).toContain('Given an array of integers `nums`');
    expect(detail.constraints).toEqual([
      '2 <= nums.length <= 10^4',
      '-10^9 <= nums[i] <= 10^9',
    ]);
    expect(detail.examples).toEqual([
      {
        id: 'ex-1',
        name: 'example-1',
        args: [[2, 7, 11, 15], 9],
        expected: [0, 1],
        comparisonMode: 'exact',
      },
      {
        id: 'ex-2',
        name: 'example-2',
        args: [[3, 2, 4], 6],
        expected: [1, 2],
        comparisonMode: 'exact',
      },
    ]);
    // Must never use rawExampleTestcases ([999,1]\n1000) as example inputs or outputs
    expect(JSON.stringify(detail.examples)).not.toContain('999');
    expect(detail.signature).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'twoSum',
      params: [
        { name: 'nums', type: 'int[]' },
        { name: 'target', type: 'int' },
      ],
      returnType: 'int[]',
    });
    expect(detail.starterSnippets).toHaveProperty('python3');
  });

  it('rejects restricted_inferred and missing content statuses explicitly', () => {
    const restricted = normalizeQuestionData({
      question: {
        questionId: '158',
        questionFrontendId: '158',
        title: 'Paid Problem',
        titleSlug: 'paid-problem',
        difficulty: 'Hard',
        isPaidOnly: true,
        content: null,
      },
    })!;

    const restrictedErr = (() => {
      try {
        adaptNormalizedQuestionToProblemDetail(restricted);
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(restrictedErr).toBeInstanceOf(RemoteConversionError);
    expect((restrictedErr as RemoteConversionError).stage).toBe('content_access');

    const missing = normalizeQuestionData({
      question: {
        questionId: '2',
        questionFrontendId: '2',
        title: 'Missing Body',
        titleSlug: 'missing-body',
        difficulty: 'Medium',
        isPaidOnly: false,
      },
    })!;

    const missingErr = (() => {
      try {
        adaptNormalizedQuestionToProblemDetail(missing);
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(missingErr).toBeInstanceOf(RemoteConversionError);
    expect((missingErr as RemoteConversionError).stage).toBe('content_access');
  });

  it('rejects missing contentHtml, empty descriptions, invalid examples, and existing schema violations', () => {
    // contentAvailable true / accessible mismatch with null HTML
    expect(() =>
      adaptNormalizedQuestionToProblemDetail(makeTwoSumNormalized({ contentHtml: null })),
    ).toThrow(RemoteConversionError);

    // HTML that leaves only whitespace after script/style stripping
    const emptyDescErr = (() => {
      try {
        adaptNormalizedQuestionToProblemDetail(
          makeTwoSumNormalized({
            contentHtml: '<script>alert(1)</script><p>&nbsp;</p>',
          }),
        );
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(emptyDescErr).toBeInstanceOf(RemoteConversionError);
    expect((emptyDescErr as RemoteConversionError).stage).toBe('description');

    // Invalid example against signature (wrong type string where int[] expected)
    const badExampleHtml = `
      <p>Description.</p>
      <p><strong>Example 1:</strong></p>
      <pre><strong>Input:</strong> nums = "not-an-array", target = 9
      <strong>Output:</strong> [0,1]</pre>
      <p><strong>Constraints:</strong></p>
      <ul><li><code>1 &lt;= target &lt;= 10</code></li></ul>
    `;
    const badExErr = (() => {
      try {
        adaptNormalizedQuestionToProblemDetail(
          makeTwoSumNormalized({ contentHtml: badExampleHtml }),
        );
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(badExErr).toBeInstanceOf(RemoteConversionError);
    expect((badExErr as RemoteConversionError).stage).toBe('examples');

    // Existing schema validation failure (e.g. invalid negative id or malformed slug)
    const invalidSchemaQuestion = makeTwoSumNormalized({
      summary: {
        id: -1,
        frontendId: '1',
        slug: '../Bad Slug',
        title: 'Two Sum',
        difficulty: 'easy',
        tags: [],
        isPaidOnly: false,
      },
    });
    const schemaErr = (() => {
      try {
        adaptNormalizedQuestionToProblemDetail(invalidSchemaQuestion);
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(schemaErr).toBeInstanceOf(RemoteConversionError);
    expect((schemaErr as RemoteConversionError).stage).toBe('schema');
  });

  it('applies unordered_array only for positive pre-example array-return hints, ignoring negative statements and explanations', () => {
    const unorderedHtml = `
      <p>Return the indices in any order.</p>
      <p><strong>Example 1:</strong></p>
      <pre><strong>Input:</strong> nums = [2,7,11,15], target = 9
      <strong>Output:</strong> [1,0]</pre>
      <p><strong>Constraints:</strong></p>
      <ul><li><code>2 &lt;= nums.length &lt;= 10</code></li></ul>
    `;
    const unorderedDetail = adaptNormalizedQuestionToProblemDetail(
      makeTwoSumNormalized({ contentHtml: unorderedHtml }),
    );
    expect(unorderedDetail.examples[0]?.comparisonMode).toBe('unordered_array');

    // Negative phrase must keep exact comparison mode
    const negatedHtml = `
      <p>The returned indices must not be in any order; sort ascending.</p>
      <p><strong>Example 1:</strong></p>
      <pre><strong>Input:</strong> nums = [2,7,11,15], target = 9
      <strong>Output:</strong> [0,1]</pre>
      <p><strong>Constraints:</strong></p>
      <ul><li><code>2 &lt;= nums.length &lt;= 10</code></li></ul>
    `;
    expect(
      adaptNormalizedQuestionToProblemDetail(makeTwoSumNormalized({ contentHtml: negatedHtml }))
        .examples[0]?.comparisonMode,
    ).toBe('exact');

    // Phrase inside Example Explanation only must keep exact comparison mode
    const explanationOnlyHtml = `
      <p>Return the two indices sorted ascending.</p>
      <p><strong>Example 1:</strong></p>
      <pre><strong>Input:</strong> nums = [2,7,11,15], target = 9
      <strong>Output:</strong> [0,1]
      <strong>Explanation:</strong> Even if checked in any order, 2+7=9.</pre>
      <p><strong>Constraints:</strong></p>
      <ul><li><code>2 &lt;= nums.length &lt;= 10</code></li></ul>
    `;
    expect(
      adaptNormalizedQuestionToProblemDetail(
        makeTwoSumNormalized({ contentHtml: explanationOnlyHtml }),
      ).examples[0]?.comparisonMode,
    ).toBe('exact');

    // Non-array return type keeps exact even with "in any order"
    const scalarHtml = `
      <p>Process elements in any order and return the sum.</p>
      <p><strong>Example 1:</strong></p>
      <pre><strong>Input:</strong> nums = [2,7,11,15]
      <strong>Output:</strong> 35</pre>
      <p><strong>Constraints:</strong></p>
      <ul><li><code>1 &lt;= nums.length &lt;= 10</code></li></ul>
    `;
    expect(
      adaptNormalizedQuestionToProblemDetail(
        makeTwoSumNormalized({
          contentHtml: scalarHtml,
          signature: {
            kind: 'function',
            className: 'Solution',
            methodName: 'sumAll',
            params: [{ name: 'nums', type: 'int[]' }],
            returnType: 'int',
          },
        }),
      ).examples[0]?.comparisonMode,
    ).toBe('exact');

    const pythonOnly = adaptNormalizedQuestionToProblemDetail(
      makeTwoSumNormalized({
        signature: undefined,
        starterSnippets: { python3: 'class Solution:\n    pass' },
      }),
    );
    expect(pythonOnly.signature).toBeUndefined();
    expect(pythonOnly.examples).toHaveLength(2);
  });

  it('never exposes raw HTML, cookies, CSRF tokens, or embedded secret literals in conversion errors', () => {
    const secretCookie = 'LEETCODE_SESSION=SECRET_COOKIE_999';
    const secretCsrf = 'CSRF_SECRET_888';

    const poisonHtml = `
      <p>Problem with secret ${secretCookie} and ${secretCsrf}</p>
      <p><strong>Example 1:</strong></p>
      <pre><strong>Input:</strong> nums = ${secretCookie}, target = ${secretCsrf}
      <strong>Output:</strong> [0,1]</pre>
      <p><strong>Constraints:</strong></p>
      <ul><li><code>1 &lt;= target &lt;= 10</code></li></ul>
    `;

    const caught = (() => {
      try {
        adaptNormalizedQuestionToProblemDetail(makeTwoSumNormalized({ contentHtml: poisonHtml }));
        return null;
      } catch (err) {
        return err;
      }
    })();

    expect(caught).toBeInstanceOf(RemoteConversionError);
    const errObj = caught as RemoteConversionError & { stack?: string; cause?: unknown };
    expect(String(caught)).not.toContain(secretCookie);
    expect(String(caught)).not.toContain(secretCsrf);
    expect(errObj.stack ?? '').not.toContain(secretCookie);
    expect(errObj.stack ?? '').not.toContain(secretCsrf);
    expect(errObj.cause).toBeUndefined();
    expect(JSON.stringify(caught)).not.toContain(secretCookie);
    expect(JSON.stringify(caught)).not.toContain(secretCsrf);
  });
});
