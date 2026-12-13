import {
  isValidHeaderToken,
  type LeetCodeSessionCredentials,
} from '../../auth/auth-status.js';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  LeetxError,
  UnsupportedLanguageError,
} from '../../core/errors.js';
import {
  resolveLanguageDescriptor,
  type LanguageDescriptor,
} from '../../languages/catalog.js';
import type {
  SubmissionOutcome,
  SubmissionProvider,
  SubmissionReceipt,
  SubmissionRequest,
  SubmissionStatusQuery,
} from '../provider.interface.js';
import { isPlainRecord, type FetchLike } from './leetcode-graphql-client.js';
import { validateLeetCodeSlugInput } from './leetcode-graphql-queries.js';
import type { LeetCodeCredentialSource } from './leetcode-problem-provider.js';
import {
  LeetCodeSubmissionClient,
  validateLeetCodeQuestionId,
} from './leetcode-submission-client.js';
import {
  LeetCodeSubmissionStatusClient,
  validateLeetCodeSubmissionId,
} from './leetcode-submission-status-client.js';
import { normalizeLeetCodeSubmissionStatus } from './leetcode-submission-status-schemas.js';

export interface LeetCodeSubmissionProviderOptions {
  readonly client?: LeetCodeSubmissionClient | undefined;
  readonly statusClient?: LeetCodeSubmissionStatusClient | undefined;
  readonly credentials?: LeetCodeCredentialSource | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
  readonly resolveLanguage?: ((languageId: string) => LanguageDescriptor | undefined) | undefined;
  readonly now?: (() => Date) | undefined;
}

/**
 * Remote LeetCode implementation of `SubmissionProvider` for single-shot solution submission
 * and single-shot submission status checking.
 * Performs strict pre-flight validation of identifiers, language mapping, source code, and
 * stored credentials before dispatching at most one HTTPS request per call.
 */
export class LeetCodeSubmissionProvider implements SubmissionProvider {
  readonly id = 'leetcode';
  private readonly client: LeetCodeSubmissionClient;
  private readonly statusClient: LeetCodeSubmissionStatusClient;
  private readonly credentials?: LeetCodeCredentialSource | undefined;
  private readonly resolveLanguage: (languageId: string) => LanguageDescriptor | undefined;
  private readonly now: () => Date;

  constructor(options: LeetCodeSubmissionProviderOptions = {}) {
    this.client =
      options.client ??
      new LeetCodeSubmissionClient({
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
      });
    this.statusClient =
      options.statusClient ??
      new LeetCodeSubmissionStatusClient({
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
      });
    this.credentials = options.credentials;
    this.resolveLanguage = options.resolveLanguage ?? resolveLanguageDescriptor;
    this.now = options.now ?? (() => new Date());
  }

  async submitSolution(request: SubmissionRequest): Promise<SubmissionReceipt> {
    if (!isPlainRecord(request) || !isPlainRecord(request.problem)) {
      throw new LeetxError(
        'INVALID_SUBMISSION_REQUEST',
        'Submission request must include a valid problem reference.',
      );
    }

    const questionId = validateLeetCodeQuestionId(request.problem.externalId);

    const rawSlug = request.problem.slug;
    if (typeof rawSlug !== 'string') {
      throw new InvalidIdentifierError(
        'problem slug',
        String(rawSlug ?? ''),
        'Canonical LeetCode problem slug is required for submission.',
      );
    }
    const canonicalSlug = validateLeetCodeSlugInput(rawSlug);

    if (typeof request.languageId !== 'string' || request.languageId.trim().length === 0) {
      throw new UnsupportedLanguageError(
        typeof request.languageId === 'string' ? request.languageId : String(request.languageId),
      );
    }
    const descriptor = this.resolveLanguage(request.languageId);
    const leetcodeLangSlug = descriptor?.leetcodeSlug?.trim() ?? '';
    if (!descriptor || leetcodeLangSlug.length === 0) {
      throw new UnsupportedLanguageError(request.languageId);
    }

    if (typeof request.code !== 'string' || request.code.trim().length === 0) {
      throw new LeetxError(
        'INVALID_SUBMISSION_REQUEST',
        'Submission source code must be a non-empty string.',
      );
    }

    const storedCredentials = await this.requireValidCredentials();

    const result = await this.client.submit({
      slug: canonicalSlug,
      questionId,
      lang: leetcodeLangSlug,
      typedCode: request.code,
      credentials: storedCredentials,
    });

    return {
      submissionId: result.submissionId,
      status: 'pending',
      submittedAt: this.now().toISOString(),
    };
  }

  async getSubmissionStatus(query: SubmissionStatusQuery): Promise<SubmissionOutcome> {
    if (!isPlainRecord(query)) {
      throw new LeetxError(
        'INVALID_SUBMISSION_STATUS_QUERY',
        'Submission status query must be an object containing a valid submissionId.',
      );
    }

    const submissionId = validateLeetCodeSubmissionId(query.submissionId);
    const storedCredentials = await this.requireValidCredentials();

    const checked = await this.statusClient.check({
      submissionId,
      credentials: storedCredentials,
    });

    return normalizeLeetCodeSubmissionStatus({
      submissionId: checked.submissionId,
      payload: checked.payload,
      checkedAt: this.now().toISOString(),
    });
  }

  private async requireValidCredentials(): Promise<LeetCodeSessionCredentials> {
    if (this.credentials === undefined) {
      throw new AuthenticationRequiredError();
    }

    const storedCredentials: LeetCodeSessionCredentials =
      await this.credentials.getSessionCredentials();

    if (
      !isPlainRecord(storedCredentials) ||
      typeof storedCredentials.leetcodeSession !== 'string' ||
      typeof storedCredentials.csrfToken !== 'string' ||
      !isValidHeaderToken(storedCredentials.leetcodeSession) ||
      !isValidHeaderToken(storedCredentials.csrfToken)
    ) {
      throw new InvalidCredentialsError();
    }

    return storedCredentials;
  }
}
