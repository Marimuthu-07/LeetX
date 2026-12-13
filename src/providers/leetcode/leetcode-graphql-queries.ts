import { InvalidIdentifierError } from '../../core/errors.js';
import type { ProblemSearchQuery } from '../provider.interface.js';

export const DEFAULT_LEETCODE_SEARCH_LIMIT = 20;
export const MAX_LEETCODE_SEARCH_LIMIT = 100;

const CANONICAL_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGITS_ONLY_REGEX = /^\d+$/;

const QUESTION_DETAIL_FIELDS = `
  questionId
  questionFrontendId
  title
  titleSlug
  difficulty
  isPaidOnly
  content
  codeSnippets {
    lang
    langSlug
    code
  }
  exampleTestcases
  sampleTestCase
  hints
  metaData
  topicTags {
    name
    slug
  }
`.trim();

/**
 * GraphQL query for searching LeetCode's problem list.
 * Aliases `questionList` / `totalNum` / `data` to `problemsetQuestionList` / `total` /
 * `questions` to align with `LeetCodeProblemListDataSchema`.
 */
export const LEETCODE_PROBLEM_LIST_QUERY = `
query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
  problemsetQuestionList: questionList(
    categorySlug: $categorySlug
    limit: $limit
    skip: $skip
    filters: $filters
  ) {
    total: totalNum
    questions: data {
      questionId
      questionFrontendId
      title
      titleSlug
      difficulty
      isPaidOnly
      topicTags {
        name
        slug
      }
    }
  }
}
`.trim();

/**
 * GraphQL query for fetching full question metadata and starter code by canonical `titleSlug`.
 */
export const LEETCODE_QUESTION_DATA_QUERY = `
query questionData($titleSlug: String!) {
  question(titleSlug: $titleSlug) {
    ${QUESTION_DETAIL_FIELDS}
  }
}
`.trim();

/**
 * GraphQL query for fetching today's LeetCode daily coding challenge.
 */
export const LEETCODE_DAILY_CHALLENGE_QUERY = `
query questionOfToday {
  activeDailyCodingChallengeQuestion {
    date
    link
    userStatus
    question {
      ${QUESTION_DETAIL_FIELDS}
    }
  }
}
`.trim();

/**
 * GraphQL query for fetching minimal submission status and performance metrics by submission ID.
 * Intentionally excludes submitted source code, test inputs, expected outputs, and stdout.
 */
export const LEETCODE_SUBMISSION_DETAILS_QUERY = `
query submissionDetails($submissionId: ID!) {
  submissionDetails(submissionIdV2: $submissionId) {
    runtime
    memory
    statusCode
    totalCorrect
    totalTestcases
    lang {
      name
    }
    question {
      questionId
      titleSlug
    }
  }
}
`.trim();

export interface LeetCodeProblemSearchVariables {
  readonly categorySlug: string;
  readonly limit: number;
  readonly skip: number;
  readonly filters: Readonly<Record<string, unknown>>;
}

/**
 * Validates that a user-provided slug resolves to a canonical lowercase hyphenated LeetCode
 * `titleSlug` (without accepting numeric IDs, frontend IDs, or path traversal segments).
 */
export function validateLeetCodeSlugInput(rawSlug: string): string {
  const trimmed = rawSlug.trim();
  if (trimmed.length === 0) {
    throw new InvalidIdentifierError('problem slug', rawSlug, 'Slug cannot be empty.');
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('.') ||
    trimmed.includes('\0')
  ) {
    throw new InvalidIdentifierError(
      'problem slug',
      rawSlug,
      'Path separators, dots, and traversal segments are not allowed.',
    );
  }
  const normalized = trimmed.toLowerCase();
  if (DIGITS_ONLY_REGEX.test(normalized)) {
    throw new InvalidIdentifierError(
      'problem slug',
      rawSlug,
      'Expected a canonical problem slug rather than a numeric ID.',
    );
  }
  if (!CANONICAL_SLUG_REGEX.test(normalized)) {
    throw new InvalidIdentifierError(
      'problem slug',
      rawSlug,
      'Slug must use lowercase alphanumeric segments separated by single hyphens.',
    );
  }
  return normalized;
}

/**
 * Maps a `ProblemSearchQuery` into sanitized GraphQL variables for `problemsetQuestionList`.
 * Fixes `skip` at `0` because `ProblemSearchQuery` does not currently expose offset/pagination
 * and pagination is intentionally deferred.
 */
export function buildProblemSearchVariables(
  query: ProblemSearchQuery = {},
): LeetCodeProblemSearchVariables {
  let limit = DEFAULT_LEETCODE_SEARCH_LIMIT;
  if (query.limit !== undefined) {
    if (!Number.isInteger(query.limit) || query.limit <= 0) {
      throw new InvalidIdentifierError(
        'search limit',
        String(query.limit),
        'Search limit must be a positive integer.',
      );
    }
    limit = Math.min(query.limit, MAX_LEETCODE_SEARCH_LIMIT);
  }

  const filters: Record<string, unknown> = {};

  const keyword = query.query?.trim();
  if (keyword && keyword.length > 0) {
    filters['searchKeywords'] = keyword;
  }

  if (query.difficulty !== undefined) {
    filters['difficulty'] = query.difficulty.toUpperCase();
  }

  if (query.tags !== undefined && query.tags.length > 0) {
    const normalizedTags: string[] = [];
    const seen = new Set<string>();
    for (const rawTag of query.tags) {
      const cleanTag = rawTag.trim().toLowerCase();
      if (cleanTag.length > 0 && !seen.has(cleanTag)) {
        seen.add(cleanTag);
        normalizedTags.push(cleanTag);
      }
    }
    if (normalizedTags.length > 0) {
      filters['tags'] = normalizedTags;
    }
  }

  return {
    categorySlug: '',
    limit,
    // Fixed at 0: ProblemSearchQuery has no offset/pagination fields yet; pagination is deferred.
    skip: 0,
    filters,
  };
}
