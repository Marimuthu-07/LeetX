import {
  isValidHeaderToken,
  type LeetCodeSessionCredentials,
} from '../../auth/auth-status.js';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  KeychainUnavailableError,
  RemoteProblemNotFoundError,
} from '../../core/errors.js';
import type {
  ProblemDetail,
  ProblemProvider,
  ProblemSearchQuery,
  ProblemSummary,
  ProviderCapabilities,
} from '../provider.interface.js';
import {
  LeetCodeGraphQLClient,
  type FetchLike,
} from './leetcode-graphql-client.js';
import {
  buildProblemSearchVariables,
  LEETCODE_DAILY_CHALLENGE_QUERY,
  LEETCODE_PROBLEM_LIST_QUERY,
  LEETCODE_QUESTION_DATA_QUERY,
  validateLeetCodeSlugInput,
} from './leetcode-graphql-queries.js';
import {
  normalizeDailyChallenge,
  normalizeProblemList,
  normalizeQuestionData,
  type LeetCodeContentStatus,
  type NormalizedLeetCodeDailyChallenge,
  type NormalizedLeetCodeQuestion,
} from './leetcode-normalizers.js';
import { adaptNormalizedQuestionToProblemDetail } from './leetcode-problem-adapter.js';
import {
  parseDailyChallengeResponse,
  parseProblemListResponse,
  parseQuestionDataResponse,
} from './leetcode-response-schemas.js';

export interface LeetCodeCredentialSource {
  getSessionCredentials(): Promise<LeetCodeSessionCredentials>;
}

export interface LeetCodeProblemProviderOptions {
  readonly client?: LeetCodeGraphQLClient | undefined;
  readonly credentials?: LeetCodeCredentialSource | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
}

/**
 * Remote LeetCode fetching layer built on `LeetCodeGraphQLClient` and Phase 4.3.3 schemas and
 * normalizers. Uses anonymous requests by default and retries restricted paid-only content
 * once only when an explicit credential source is injected and yields valid session tokens.
 */
export class LeetCodeProblemProvider implements ProblemProvider {
  readonly id = 'leetcode';
  readonly displayName = 'LeetCode';
  readonly capabilities: ProviderCapabilities = Object.freeze({
    remoteSearch: true,
    dailyChallenge: true,
    authentication: true,
    submission: true,
    submissionStatus: false,
  });

  private readonly client: LeetCodeGraphQLClient;
  private readonly credentials?: LeetCodeCredentialSource | undefined;

  constructor(options: LeetCodeProblemProviderOptions = {}) {
    this.client =
      options.client ??
      new LeetCodeGraphQLClient({
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
      });
    this.credentials = options.credentials;
  }

  /**
   * Searches LeetCode problems anonymously and returns normalized summaries.
   */
  async searchProblems(query: ProblemSearchQuery = {}): Promise<readonly ProblemSummary[]> {
    const variables = buildProblemSearchVariables(query);
    const validated = await this.client.execute(
      {
        query: LEETCODE_PROBLEM_LIST_QUERY,
        variables: { ...variables },
      },
      parseProblemListResponse,
    );
    return normalizeProblemList(validated);
  }

  /**
   * Fetches a LeetCode question by its canonical `titleSlug`, returning the normalized
   * intermediate representation. Retries once with stored credentials only when the anonymous
   * response is classified as `restricted_inferred` and a credential source is injected.
   */
  async fetchQuestionBySlug(slug: string): Promise<NormalizedLeetCodeQuestion> {
    const canonicalSlug = validateLeetCodeSlugInput(slug);
    const initial = await this.queryQuestionBySlug(canonicalSlug);

    return this.withPaidContentRetry(
      initial,
      (question) => question.contentStatus,
      (credentials) => this.queryQuestionBySlug(canonicalSlug, credentials),
    );
  }

  /**
   * Fetches the active daily coding challenge anonymously, retrying once with injected
   * credentials only if the daily problem is `restricted_inferred`.
   */
  async fetchDailyChallenge(): Promise<NormalizedLeetCodeDailyChallenge> {
    const initial = await this.queryDailyChallenge();

    return this.withPaidContentRetry(
      initial,
      (challenge) => challenge.question.contentStatus,
      (credentials) => this.queryDailyChallenge(credentials),
    );
  }

  /**
   * Fetches and converts a LeetCode problem by canonical slug into a strict `ProblemDetail`.
   */
  async getProblem(identifier: number | string): Promise<ProblemDetail> {
    const rawSlug = typeof identifier === 'number' ? String(identifier) : identifier;
    const normalized = await this.fetchQuestionBySlug(rawSlug);
    return adaptNormalizedQuestionToProblemDetail(normalized);
  }

  /**
   * Fetches and converts today's active LeetCode daily challenge into a strict `ProblemDetail`.
   */
  async getDailyChallenge(): Promise<ProblemDetail> {
    const challenge = await this.fetchDailyChallenge();
    return adaptNormalizedQuestionToProblemDetail(challenge.question);
  }

  private async queryQuestionBySlug(
    slug: string,
    credentials?: LeetCodeSessionCredentials,
  ): Promise<NormalizedLeetCodeQuestion> {
    const validated = await this.client.execute(
      {
        query: LEETCODE_QUESTION_DATA_QUERY,
        variables: { titleSlug: slug },
        ...(credentials !== undefined ? { credentials } : {}),
      },
      parseQuestionDataResponse,
    );

    const normalized = normalizeQuestionData(validated);
    if (normalized === null) {
      throw new RemoteProblemNotFoundError(this.id, slug);
    }
    return normalized;
  }

  private async queryDailyChallenge(
    credentials?: LeetCodeSessionCredentials,
  ): Promise<NormalizedLeetCodeDailyChallenge> {
    const validated = await this.client.execute(
      {
        query: LEETCODE_DAILY_CHALLENGE_QUERY,
        ...(credentials !== undefined ? { credentials } : {}),
      },
      parseDailyChallengeResponse,
    );

    const normalized = normalizeDailyChallenge(validated);
    if (normalized === null) {
      throw new RemoteProblemNotFoundError(
        this.id,
        'daily-challenge',
        'LeetCode did not return an active daily challenge question.',
      );
    }
    return normalized;
  }

  /**
   * Executes an optional single authenticated retry when an anonymous fetch yields
   * `restricted_inferred` and a credential source is injected.
   *
   * Retry policy:
   * - Expected credential acquisition failures (`AuthenticationRequiredError`,
   *   `InvalidCredentialsError`, `KeychainUnavailableError`) or malformed token values:
   *   return the original anonymous normalized result without modifying stored credentials.
   * - Programming errors (`TypeError`, `ReferenceError`, `RangeError`) and unexpected errors:
   *   propagate so caller bugs are never hidden.
   * - Valid authenticated responses (including still-restricted `restricted_inferred`):
   *   return the authenticated normalized result.
   * - Authenticated retry transport, schema, or not-found failures:
   *   propagate the sanitized error rather than converting a failed retry into a success.
   */
  private async withPaidContentRetry<T>(
    initial: T,
    getContentStatus: (value: T) => LeetCodeContentStatus,
    fetchAuthenticated: (credentials: LeetCodeSessionCredentials) => Promise<T>,
  ): Promise<T> {
    if (getContentStatus(initial) !== 'restricted_inferred' || this.credentials === undefined) {
      return initial;
    }

    let storedCredentials: LeetCodeSessionCredentials;
    try {
      storedCredentials = await this.credentials.getSessionCredentials();
    } catch (error) {
      if (
        error instanceof AuthenticationRequiredError ||
        error instanceof InvalidCredentialsError ||
        error instanceof KeychainUnavailableError
      ) {
        return initial;
      }
      throw error;
    }

    if (
      !isValidHeaderToken(storedCredentials.leetcodeSession) ||
      !isValidHeaderToken(storedCredentials.csrfToken)
    ) {
      return initial;
    }

    return fetchAuthenticated(storedCredentials);
  }
}
