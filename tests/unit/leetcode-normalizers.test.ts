import { describe, expect, it } from 'vitest';
import { RemoteSchemaError } from '../../src/core/errors.js';
import {
  LEETCODE_PROBLEM_BASE_URL,
  mapLeetCodeStarterSnippets,
  normalizeDailyChallenge,
  normalizeProblemList,
  normalizeQuestionData,
  tryExtractLeetCodeSignature,
} from '../../src/providers/leetcode/leetcode-normalizers.js';

describe('LeetCode response normalizers', () => {
  it('normalizes problemsetQuestionList preserving separate questionId, frontendId, canonical slug, difficulty, tags, and paid-only flag', () => {
    const summaries = normalizeProblemList({
      problemsetQuestionList: {
        total: 2,
        questions: [
          {
            questionId: '2900',
            questionFrontendId: '2696',
            title: 'Minimum String Length After Removing Substrings',
            titleSlug: 'minimum-string-length-after-removing-substrings',
            difficulty: 'Easy',
            isPaidOnly: false,
            topicTags: [
              { name: 'String', slug: 'string' },
              { name: 'Stack', slug: 'stack' },
              { name: 'String', slug: 'string' },
            ],
          },
          {
            questionId: '100042',
            questionFrontendId: 'LCR 001',
            title: 'Integer Division',
            titleSlug: 'xoh6oh',
            difficulty: 'HARD',
            isPaidOnly: true,
            topicTags: null,
          },
        ],
      },
    });

    expect(summaries).toEqual([
      {
        id: 2900,
        frontendId: '2696',
        slug: 'minimum-string-length-after-removing-substrings',
        title: 'Minimum String Length After Removing Substrings',
        difficulty: 'easy',
        tags: ['String', 'Stack'],
        isPaidOnly: false,
      },
      {
        id: 100042,
        frontendId: 'LCR 001',
        slug: 'xoh6oh',
        title: 'Integer Division',
        difficulty: 'hard',
        tags: [],
        isPaidOnly: true,
      },
    ]);
  });

  it('never substitutes questionFrontendId for questionId and rejects invalid IDs or slugs', () => {
    for (const badItem of [
      {
        questionId: '0',
        questionFrontendId: '1',
        title: 'Zero',
        titleSlug: 'zero',
        difficulty: 'Easy',
        isPaidOnly: false,
      },
      {
        questionId: '-5',
        questionFrontendId: '1',
        title: 'Neg',
        titleSlug: 'neg',
        difficulty: 'Easy',
        isPaidOnly: false,
      },
      {
        questionId: 'LCR 1',
        questionFrontendId: '1',
        title: 'NonNumeric',
        titleSlug: 'non-numeric',
        difficulty: 'Easy',
        isPaidOnly: false,
      },
      {
        questionId: '1',
        questionFrontendId: '1',
        title: 'Two Sum',
        titleSlug: '../escape',
        difficulty: 'Easy',
        isPaidOnly: false,
      },
      {
        questionId: '1',
        questionFrontendId: '1',
        title: 'Two Sum',
        titleSlug: 'Bad_Slug',
        difficulty: 'Easy',
        isPaidOnly: false,
      },
    ]) {
      expect(() =>
        normalizeProblemList({
          problemsetQuestionList: { questions: [badItem] },
        }),
      ).toThrow(RemoteSchemaError);
    }
  });

  it('maps supported LeetCode langSlugs to LeetX IDs, ignores unsupported languages, and handles duplicates', () => {
    const snippets = mapLeetCodeStarterSnippets([
      { lang: 'Python', langSlug: 'python', code: 'class Solution(object): pass' }, // Python 2 ignored
      { lang: 'Python3', langSlug: 'python3', code: 'class Solution:\n    def twoSum(self): pass' },
      { lang: 'Python3', langSlug: 'python3', code: '# duplicate should be ignored' },
      { lang: 'Java', langSlug: 'java', code: 'class Solution { public int[] twoSum(int[] nums, int target) {} }' },
      { lang: 'C++', langSlug: 'cpp', code: 'class Solution {};' },
      { lang: 'C', langSlug: 'c', code: 'int* twoSum() {}' },
      { lang: 'Go', langSlug: 'golang', code: 'func twoSum() []int {}' },
      { lang: 'JavaScript', langSlug: 'javascript', code: 'var twoSum = function() {};' },
      { lang: 'TypeScript', langSlug: 'typescript', code: 'function twoSum(): number[] {}' },
      { lang: 'C#', langSlug: 'csharp', code: 'public class Solution {}' },
      { lang: 'Rust', langSlug: 'rust', code: 'impl Solution {}' },
      { lang: 'MySQL', langSlug: 'mysql', code: 'SELECT 1;' },
      { lang: 'Kotlin', langSlug: 'kotlin', code: '   ' },
    ]);

    expect(snippets).toEqual({
      python3: 'class Solution:\n    def twoSum(self): pass',
      java: 'class Solution { public int[] twoSum(int[] nums, int target) {} }',
      cpp: 'class Solution {};',
      c: 'int* twoSum() {}',
      go: 'func twoSum() []int {}',
      javascript: 'var twoSum = function() {};',
      typescript: 'function twoSum(): number[] {}',
      csharp: 'public class Solution {}',
    });
    expect(snippets['golang']).toBeUndefined();
    expect(snippets['python']).toBeUndefined();
    expect(snippets['rust']).toBeUndefined();
    expect(snippets['mysql']).toBeUndefined();

    expect(mapLeetCodeStarterSnippets(null)).toEqual({});
    expect(mapLeetCodeStarterSnippets([])).toEqual({});
  });

  it('extracts valid function signatures and degrades to undefined on design problems or unsupported/ambiguous stubs', () => {
    const twoSumSig = tryExtractLeetCodeSignature({
      java: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n        \n    }\n}',
    });
    expect(twoSumSig).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'twoSum',
      params: [
        { name: 'nums', type: 'int[]' },
        { name: 'target', type: 'int' },
      ],
      returnType: 'int[]',
    });

    // Unambiguous single-mutable void problem
    const reverseStringSig = tryExtractLeetCodeSignature({
      java: 'class Solution {\n    public void reverseString(char[] s) {\n    }\n}',
    });
    expect(reverseStringSig).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'reverseString',
      params: [{ name: 's', type: 'char[]' }],
      returnType: 'void',
      mutates: 's',
    });

    // Ambiguous void with two mutable arrays -> undefined (never guesses)
    expect(
      tryExtractLeetCodeSignature({
        java: 'class Solution { public void merge(int[] nums1, int m, int[] nums2, int n) {} }',
      }),
    ).toBeUndefined();

    // Design class or systemdesign metadata -> undefined
    expect(
      tryExtractLeetCodeSignature({
        java: 'class LRUCache { public LRUCache(int capacity) {} }',
      }),
    ).toBeUndefined();
    expect(
      tryExtractLeetCodeSignature(
        { java: 'class Solution { public int[] twoSum(int[] nums, int target) {} }' },
        JSON.stringify({ systemdesign: true }),
      ),
    ).toBeUndefined();

    // Unsupported parameter/return types -> undefined
    expect(
      tryExtractLeetCodeSignature({
        java: 'class Solution { public double[][] matrix(double[][] grid) {} }',
      }),
    ).toBeUndefined();

    // Missing Java snippet -> undefined
    expect(tryExtractLeetCodeSignature({ python3: 'class Solution: pass' })).toBeUndefined();
  });

  it('normalizes accessible questionData preserving raw HTML and raw exampleTestcases without fabricating Markdown or examples', () => {
    const normalized = normalizeQuestionData({
      question: {
        questionId: '1',
        questionFrontendId: '1',
        title: 'Two Sum',
        titleSlug: 'two-sum',
        difficulty: 'Easy',
        isPaidOnly: false,
        content: '<p>Given an array of integers <code>nums</code>...</p>',
        topicTags: [{ name: 'Array', slug: 'array' }],
        codeSnippets: [
          {
            lang: 'Java',
            langSlug: 'java',
            code: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n    }\n}',
          },
          {
            lang: 'Go',
            langSlug: 'golang',
            code: 'func twoSum(nums []int, target int) []int {\n}',
          },
        ],
        exampleTestcases: '[2,7,11,15]\n9\n[3,2,4]\n6',
        hints: ['  Use a hash map.  ', ''],
      },
    });

    expect(normalized).toEqual({
      summary: {
        id: 1,
        frontendId: '1',
        slug: 'two-sum',
        title: 'Two Sum',
        difficulty: 'easy',
        tags: ['Array'],
        isPaidOnly: false,
      },
      url: `${LEETCODE_PROBLEM_BASE_URL}two-sum/`,
      contentHtml: '<p>Given an array of integers <code>nums</code>...</p>',
      contentAvailable: true,
      contentStatus: 'accessible',
      starterSnippets: {
        java: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n    }\n}',
        go: 'func twoSum(nums []int, target int) []int {\n}',
      },
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'twoSum',
        params: [
          { name: 'nums', type: 'int[]' },
          { name: 'target', type: 'int' },
        ],
        returnType: 'int[]',
      },
      rawExampleTestcases: '[2,7,11,15]\n9\n[3,2,4]\n6',
      hints: ['Use a hash map.'],
    });
  });

  it('classifies contentStatus accurately across accessible, restricted_inferred, and missing states while normalizing independent fields independently', () => {
    // 1. Paid-only + explicit content: null -> restricted_inferred
    const paidNull = normalizeQuestionData({
      question: {
        questionId: '158',
        questionFrontendId: '158',
        title: 'Read N Characters Given read4 II',
        titleSlug: 'read-n-characters-given-read4-ii-call-multiple-times',
        difficulty: 'Hard',
        isPaidOnly: true,
        content: null,
        codeSnippets: null,
        exampleTestcases: null,
      },
    });
    expect(paidNull).toEqual({
      summary: {
        id: 158,
        frontendId: '158',
        slug: 'read-n-characters-given-read4-ii-call-multiple-times',
        title: 'Read N Characters Given read4 II',
        difficulty: 'hard',
        tags: [],
        isPaidOnly: true,
      },
      url: `${LEETCODE_PROBLEM_BASE_URL}read-n-characters-given-read4-ii-call-multiple-times/`,
      contentHtml: null,
      contentAvailable: false,
      contentStatus: 'restricted_inferred',
      starterSnippets: {},
      rawExampleTestcases: null,
      hints: [],
    });

    // 2. Paid-only + omitted content (undefined) -> missing (never inferred restricted), preserving snippets/testcases/signature
    const paidOmitted = normalizeQuestionData({
      question: {
        questionId: '158',
        questionFrontendId: '158',
        title: 'Read N Characters Given read4 II',
        titleSlug: 'read-n-characters-given-read4-ii-call-multiple-times',
        difficulty: 'Hard',
        isPaidOnly: true,
        codeSnippets: [
          {
            langSlug: 'java',
            code: 'class Solution {\n    public int read(char[] buf, int n) {\n    }\n}',
          },
        ],
        exampleTestcases: '"abc"\n[1,2,1]',
        hints: ['Keep an internal buffer.'],
      },
    });
    expect(paidOmitted?.contentHtml).toBeNull();
    expect(paidOmitted?.contentAvailable).toBe(false);
    expect(paidOmitted?.contentStatus).toBe('missing');
    expect(paidOmitted?.starterSnippets).toEqual({
      java: 'class Solution {\n    public int read(char[] buf, int n) {\n    }\n}',
    });
    expect(paidOmitted?.signature).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'read',
      params: [
        { name: 'buf', type: 'char[]' },
        { name: 'n', type: 'int' },
      ],
      returnType: 'int',
    });
    expect(paidOmitted?.rawExampleTestcases).toBe('"abc"\n[1,2,1]');
    expect(paidOmitted?.hints).toEqual(['Keep an internal buffer.']);

    // 3. Paid-only + empty/whitespace content -> missing
    const paidEmpty = normalizeQuestionData({
      question: {
        questionId: '159',
        questionFrontendId: '159',
        title: 'Longest Substring with At Most Two Distinct Characters',
        titleSlug: 'longest-substring-with-at-most-two-distinct-characters',
        difficulty: 'Medium',
        isPaidOnly: true,
        content: '   ',
      },
    });
    expect(paidEmpty?.contentHtml).toBeNull();
    expect(paidEmpty?.contentAvailable).toBe(false);
    expect(paidEmpty?.contentStatus).toBe('missing');

    // 4. Entitled paid-only + non-empty content -> accessible
    const paidAccessible = normalizeQuestionData({
      question: {
        questionId: '159',
        questionFrontendId: '159',
        title: 'Longest Substring with At Most Two Distinct Characters',
        titleSlug: 'longest-substring-with-at-most-two-distinct-characters',
        difficulty: 'Medium',
        isPaidOnly: true,
        content: '<p>Given a string <code>s</code>...</p>',
      },
    });
    expect(paidAccessible?.contentHtml).toBe('<p>Given a string <code>s</code>...</p>');
    expect(paidAccessible?.contentAvailable).toBe(true);
    expect(paidAccessible?.contentStatus).toBe('accessible');

    // 5. Non-paid + explicit content: null -> missing, preserving independent fields
    const nonPaidNull = normalizeQuestionData({
      question: {
        questionId: '2',
        questionFrontendId: '2',
        title: 'Add Two Numbers',
        titleSlug: 'add-two-numbers',
        difficulty: 'Medium',
        isPaidOnly: false,
        content: null,
        codeSnippets: [
          { langSlug: 'python3', code: 'class Solution: pass' },
          {
            langSlug: 'java',
            code: 'class Solution {\n    public int addDigits(int num) {\n    }\n}',
          },
        ],
        exampleTestcases: '38\n0',
        hints: ['Simulate digit sums.'],
      },
    });
    expect(nonPaidNull?.contentHtml).toBeNull();
    expect(nonPaidNull?.contentAvailable).toBe(false);
    expect(nonPaidNull?.contentStatus).toBe('missing');
    expect(nonPaidNull?.starterSnippets).toEqual({
      python3: 'class Solution: pass',
      java: 'class Solution {\n    public int addDigits(int num) {\n    }\n}',
    });
    expect(nonPaidNull?.signature).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'addDigits',
      params: [{ name: 'num', type: 'int' }],
      returnType: 'int',
    });
    expect(nonPaidNull?.rawExampleTestcases).toBe('38\n0');
    expect(nonPaidNull?.hints).toEqual(['Simulate digit sums.']);

    // 6. Paid-only + null content still preserves independent metadata if upstream provided it
    const paidNullWithMetadata = normalizeQuestionData({
      question: {
        questionId: '160',
        questionFrontendId: '160',
        title: 'Sample Paid',
        titleSlug: 'sample-paid',
        difficulty: 'Easy',
        isPaidOnly: true,
        content: null,
        codeSnippets: [
          {
            langSlug: 'java',
            code: 'class Solution {\n    public int solve(int x) {\n    }\n}',
          },
        ],
        exampleTestcases: '42',
        hints: ['Hint 1'],
      },
    });
    expect(paidNullWithMetadata?.contentStatus).toBe('restricted_inferred');
    expect(paidNullWithMetadata?.starterSnippets).toEqual({
      java: 'class Solution {\n    public int solve(int x) {\n    }\n}',
    });
    expect(paidNullWithMetadata?.signature).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'solve',
      params: [{ name: 'x', type: 'int' }],
      returnType: 'int',
    });
    expect(paidNullWithMetadata?.rawExampleTestcases).toBe('42');
    expect(paidNullWithMetadata?.hints).toEqual(['Hint 1']);

    // 7. Missing question returns null (not auth failure)
    expect(normalizeQuestionData({ question: null })).toBeNull();
  });

  it('normalizes activeDailyCodingChallengeQuestion and validates calendar dates', () => {
    const daily = normalizeDailyChallenge({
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
          topicTags: [{ name: 'Array', slug: 'array' }],
          content: '<p>Problem</p>',
        },
      },
    });

    expect(daily).toMatchObject({
      date: '2026-12-12',
      link: '/problems/two-sum/',
      question: {
        summary: {
          id: 1,
          frontendId: '1',
          slug: 'two-sum',
          difficulty: 'easy',
        },
        contentAvailable: true,
        contentStatus: 'accessible',
      },
    });

    expect(normalizeDailyChallenge({ activeDailyCodingChallengeQuestion: null })).toBeNull();
    expect(
      normalizeDailyChallenge({
        activeDailyCodingChallengeQuestion: { date: '2026-12-12', question: null },
      }),
    ).toBeNull();

    expect(() =>
      normalizeDailyChallenge({
        activeDailyCodingChallengeQuestion: {
          date: '2026-02-30',
          question: null,
        },
      }),
    ).toThrow(RemoteSchemaError);
  });
});
