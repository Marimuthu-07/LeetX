import {
  isValidHeaderToken,
  type LeetCodeSessionCredentials,
} from '../../auth/auth-status.js';
import {
  InvalidCredentialsError,
  InvalidIdentifierError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  SessionExpiredError,
} from '../../core/errors.js';
import {
  DEFAULT_GRAPHQL_TIMEOUT_MS,
  DEFAULT_LEETCODE_MAX_RESPONSE_BYTES,
  isPlainRecord,
  LeetCodeGraphQLClient,
  matchesSessionRejectionPattern,
  type FetchLike,
} from './leetcode-graphql-client.js';
import { LEETCODE_SUBMISSION_DETAILS_QUERY } from './leetcode-graphql-queries.js';
import {
  parseLeetCodeSubmissionStatusResponse,
  type LeetCodeSubmissionStatusPayload,
} from './leetcode-submission-status-schemas.js';

export const DEFAULT_SUBMISSION_STATUS_TIMEOUT_MS = DEFAULT_GRAPHQL_TIMEOUT_MS;

/**
 * Maximum allowed response body size (1 MiB) for LeetCode submission status responses.
 */
export const MAX_SUBMISSION_STATUS_RESPONSE_BYTES = DEFAULT_LEETCODE_MAX_RESPONSE_BYTES;

const POSITIVE_DECIMAL_ID_REGEX = /^[1-9]\d*$/;

export interface LeetCodeSubmissionStatusClientOptions {
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
}

export interface LeetCodeSubmissionStatusRequest {
  readonly submissionId: string;
  readonly credentials: LeetCodeSessionCredentials;
}

export type LeetCodeSubmissionStatusRawResult =
  | {
      readonly kind: 'ok';
      readonly status: number;
      readonly submissionId: string;
      readonly payload: LeetCodeSubmissionStatusPayload;
    }
  | { readonly kind: 'invalid_credentials_format'; readonly reason: string }
  | {
      readonly kind: 'network_error';
      readonly timedOut: boolean;
      readonly reason: string;
      readonly status?: undefined;
    }
  | { readonly kind: 'rate_limited'; readonly status: 429; readonly reason: string }
  | { readonly kind: 'cloudflare_challenge'; readonly status: number; readonly reason: string }
  | {
      readonly kind: 'redirect';
      readonly status?: number | undefined;
      readonly reason: string;
    }
  | { readonly kind: 'session_expired'; readonly status: number; readonly reason: string }
  | { readonly kind: 'server_error'; readonly status: number; readonly reason: string }
  | { readonly kind: 'http_error'; readonly status: number; readonly reason: string }
  | { readonly kind: 'non_json_content_type'; readonly status: number; readonly reason: string }
  | { readonly kind: 'malformed_json'; readonly status: number; readonly reason: string }
  | { readonly kind: 'graphql_errors'; readonly status: number; readonly reason: string }
  | { readonly kind: 'invalid_payload'; readonly status: number; readonly reason: string }
  | { readonly kind: 'response_too_large'; readonly status: number; readonly reason: string };

/**
 * Validates that a submission ID is a positive decimal safe integer string.
 */
export function validateLeetCodeSubmissionId(rawSubmissionId: string): string {
  if (typeof rawSubmissionId !== 'string') {
    throw new InvalidIdentifierError(
      'submissionId',
      String(rawSubmissionId),
      'Expected a positive decimal LeetCode submission ID.',
    );
  }
  const trimmed = rawSubmissionId.trim();
  if (!POSITIVE_DECIMAL_ID_REGEX.test(trimmed)) {
    throw new InvalidIdentifierError(
      'submissionId',
      rawSubmissionId,
      'Expected a positive decimal LeetCode submission ID.',
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new InvalidIdentifierError(
      'submissionId',
      rawSubmissionId,
      'LeetCode submission ID exceeds safe positive integer bounds.',
    );
  }
  return trimmed;
}

function hasConclusiveSignedOutObject(parsed: Record<string, unknown>): boolean {
  const errors = parsed['errors'];
  if (Array.isArray(errors) && errors.length > 0) {
    return false;
  }
  const data = parsed['data'];
  if (isPlainRecord(data) && isPlainRecord(data['userStatus'])) {
    return data['userStatus']['isSignedIn'] === false;
  }
  const userStatus = parsed['userStatus'];
  if (isPlainRecord(userStatus)) {
    return userStatus['isSignedIn'] === false;
  }
  return false;
}

function hasReliableSessionRejectionEvidence(parsed: Record<string, unknown> | undefined): boolean {
  if (!parsed) {
    return false;
  }
  if (hasConclusiveSignedOutObject(parsed)) {
    return true;
  }
  const candidateFields = [parsed['detail'], parsed['error']];
  for (const field of candidateFields) {
    if (typeof field === 'string' && matchesSessionRejectionPattern(field)) {
      return true;
    }
  }
  return false;
}

/**
 * Single-shot LeetCode submission status client built on the shared `LeetCodeGraphQLClient`
 * transport (`submissionDetails` query). Preserves fixed-origin HTTPS enforcement, manual
 * redirect rejection, AbortController timeouts, bounded response reading, Cloudflare detection,
 * and sanitized error reporting without introducing a second transport or polling/retries.
 */
export class LeetCodeSubmissionStatusClient {
  private readonly client: LeetCodeGraphQLClient;

  constructor(options: LeetCodeSubmissionStatusClientOptions = {}) {
    this.client = new LeetCodeGraphQLClient({
      fetch: options.fetch,
      timeoutMs: options.timeoutMs ?? DEFAULT_SUBMISSION_STATUS_TIMEOUT_MS,
      userAgent: options.userAgent,
      maxResponseBytes: MAX_SUBMISSION_STATUS_RESPONSE_BYTES,
    });
  }

  async checkRaw(
    request: LeetCodeSubmissionStatusRequest,
  ): Promise<LeetCodeSubmissionStatusRawResult> {
    const submissionId = validateLeetCodeSubmissionId(request.submissionId);

    if (
      !isValidHeaderToken(request.credentials.leetcodeSession) ||
      !isValidHeaderToken(request.credentials.csrfToken)
    ) {
      return {
        kind: 'invalid_credentials_format',
        reason: 'LeetCode credentials failed header format validation.',
      };
    }

    const rawResult = await this.client.executeRaw({
      query: LEETCODE_SUBMISSION_DETAILS_QUERY,
      variables: { submissionId },
      credentials: request.credentials,
    });

    switch (rawResult.kind) {
      case 'invalid_credentials_format':
        return rawResult;
      case 'network_error':
        return rawResult;
      case 'rate_limited':
        return {
          kind: 'rate_limited',
          status: 429,
          reason: 'LeetCode rate-limited the submission status request (HTTP 429).',
        };
      case 'html_challenge':
        return {
          kind: 'cloudflare_challenge',
          status: rawResult.status,
          reason:
            'LeetCode blocked the submission status request with an anti-bot or Cloudflare challenge.',
        };
      case 'redirect':
        return {
          kind: 'redirect',
          ...(rawResult.status !== undefined ? { status: rawResult.status } : {}),
          reason:
            rawResult.status !== undefined
              ? `LeetCode redirected the submission status request (HTTP ${rawResult.status}).`
              : 'LeetCode redirected the submission status request.',
        };
      case 'server_error':
        return {
          kind: 'server_error',
          status: rawResult.status,
          reason: `LeetCode returned a server error (HTTP ${rawResult.status}) for the submission status request.`,
        };
      case 'http_error':
        if (
          (rawResult.status === 401 || rawResult.status === 403) &&
          hasReliableSessionRejectionEvidence(rawResult.json)
        ) {
          return {
            kind: 'session_expired',
            status: rawResult.status,
            reason:
              'LeetCode session has expired or signed out. Run "leetx auth login" to re-authenticate.',
          };
        }
        return {
          kind: 'http_error',
          status: rawResult.status,
          reason:
            rawResult.status === 403
              ? 'LeetCode rejected the submission status request with HTTP 403.'
              : rawResult.status === 401
                ? 'LeetCode returned HTTP 401 without conclusive session rejection details.'
                : `LeetCode returned an unexpected HTTP status (${rawResult.status}) for the submission status request.`,
        };
      case 'non_json_content_type':
        return {
          kind: 'non_json_content_type',
          status: rawResult.status,
          reason: 'LeetCode returned a non-JSON content type for the submission status response.',
        };
      case 'malformed_json':
        return {
          kind: 'malformed_json',
          status: rawResult.status,
          reason: 'LeetCode returned malformed JSON for the submission status response.',
        };
      case 'graphql_errors':
        if (rawResult.hasSessionRejectionEvidence === true) {
          return {
            kind: 'session_expired',
            status: rawResult.status,
            reason:
              'LeetCode session has expired or signed out. Run "leetx auth login" to re-authenticate.',
          };
        }
        return {
          kind: 'graphql_errors',
          status: rawResult.status,
          reason: 'LeetCode GraphQL returned errors for the submission status request.',
        };
      case 'invalid_payload':
        return {
          kind: 'invalid_payload',
          status: rawResult.status,
          reason: rawResult.reason,
        };
      case 'response_too_large':
        return {
          kind: 'response_too_large',
          status: rawResult.status,
          reason: rawResult.reason,
        };
      case 'ok':
        try {
          const payload = parseLeetCodeSubmissionStatusResponse(rawResult.data);
          return {
            kind: 'ok',
            status: rawResult.status,
            submissionId,
            payload,
          };
        } catch (error) {
          return {
            kind: 'invalid_payload',
            status: rawResult.status,
            reason:
              error instanceof RemoteSchemaError
                ? error.message
                : 'LeetCode returned an unexpected submission status response payload.',
          };
        }
    }
  }

  async check(request: LeetCodeSubmissionStatusRequest): Promise<{
    readonly submissionId: string;
    readonly payload: LeetCodeSubmissionStatusPayload;
  }> {
    const result = await this.checkRaw(request);

    switch (result.kind) {
      case 'ok':
        return {
          submissionId: result.submissionId,
          payload: result.payload,
        };
      case 'invalid_credentials_format':
        throw new InvalidCredentialsError(result.reason);
      case 'session_expired':
        throw new SessionExpiredError(result.reason);
      case 'cloudflare_challenge':
        throw new RemoteChallengeError('leetcode', result.reason, result.status);
      case 'rate_limited':
        throw new RemoteRateLimitError('leetcode', result.reason, result.status);
      case 'network_error':
      case 'redirect':
      case 'server_error':
      case 'http_error':
        throw new RemoteProviderUnavailableError('leetcode', result.reason, result.status);
      case 'non_json_content_type':
      case 'malformed_json':
      case 'graphql_errors':
      case 'invalid_payload':
      case 'response_too_large':
        throw new RemoteSchemaError('leetcode', result.reason);
    }
  }
}
