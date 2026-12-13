import { type AuthState, type LeetCodeSessionCredentials } from '../../auth/auth-status.js';
import { AuthValidationError, ProviderConfigurationError } from '../../core/errors.js';
import {
  DEFAULT_GRAPHQL_TIMEOUT_MS,
  DEFAULT_LEETCODE_USER_AGENT,
  isPlainRecord,
  LEETCODE_GRAPHQL_ENDPOINT,
  LEETCODE_REFERER,
  LeetCodeGraphQLClient,
  type FetchLike,
} from './leetcode-graphql-client.js';

export {
  DEFAULT_LEETCODE_USER_AGENT,
  LEETCODE_GRAPHQL_ENDPOINT,
  LEETCODE_REFERER,
  type FetchLike,
};

export const LEETCODE_USER_STATUS_QUERY = 'query { userStatus { isSignedIn username } }';
export const DEFAULT_VALIDATION_TIMEOUT_MS = DEFAULT_GRAPHQL_TIMEOUT_MS;

export interface SessionValidationResult {
  readonly state: AuthState;
  readonly authenticated: boolean;
  readonly username?: string | undefined;
  readonly checkedAt: string;
  readonly reason?: string | undefined;
}

export interface LeetCodeSessionValidatorLike {
  validate(credentials: LeetCodeSessionCredentials): Promise<SessionValidationResult>;
}

export interface LeetCodeSessionValidatorOptions {
  readonly endpoint?: string | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly userAgent?: string | undefined;
  readonly client?: LeetCodeGraphQLClient | undefined;
}

function hasConclusiveSignedOutObject(parsed: Record<string, unknown>): boolean {
  const errors = parsed['errors'];
  if (Array.isArray(errors) && errors.length > 0) {
    return false;
  }
  const data = parsed['data'];
  if (!isPlainRecord(data)) {
    return false;
  }
  const userStatus = data['userStatus'];
  if (!isPlainRecord(userStatus)) {
    return false;
  }
  return userStatus['isSignedIn'] === false;
}

/**
 * Validates LeetCode session cookies against `https://leetcode.com/graphql/` using
 * the `userStatus` query, isolating response parsing and conservative error classification.
 */
export class LeetCodeSessionValidator implements LeetCodeSessionValidatorLike {
  readonly endpoint: string;
  private readonly client: LeetCodeGraphQLClient;
  private readonly now: () => Date;

  constructor(options: LeetCodeSessionValidatorOptions = {}) {
    if (options.client) {
      this.client = options.client;
    } else {
      try {
        this.client = new LeetCodeGraphQLClient({
          endpoint: options.endpoint,
          fetch: options.fetch,
          timeoutMs: options.timeoutMs,
          userAgent: options.userAgent,
        });
      } catch (error) {
        if (error instanceof ProviderConfigurationError) {
          throw new AuthValidationError(error.message);
        }
        throw error;
      }
    }

    this.endpoint = this.client.endpoint;
    this.now = options.now ?? (() => new Date());
  }

  async validate(credentials: LeetCodeSessionCredentials): Promise<SessionValidationResult> {
    const checkedAt = this.now().toISOString();
    const rawResult = await this.client.executeRaw({
      query: LEETCODE_USER_STATUS_QUERY,
      credentials,
    });

    switch (rawResult.kind) {
      case 'invalid_credentials_format':
        return {
          state: 'unverified',
          authenticated: false,
          checkedAt,
          reason: 'Stored LeetCode credentials failed format validation.',
        };
      case 'network_error':
        return {
          state: 'unavailable',
          authenticated: false,
          checkedAt,
          reason: rawResult.timedOut
            ? 'LeetCode session validation timed out.'
            : 'Unable to reach LeetCode for session validation.',
        };
      case 'rate_limited':
        return {
          state: 'unavailable',
          authenticated: false,
          checkedAt,
          reason: 'LeetCode rate-limited the session validation request (HTTP 429).',
        };
      case 'server_error':
      case 'html_challenge':
      case 'redirect':
        return {
          state: 'unavailable',
          authenticated: false,
          checkedAt,
          reason: rawResult.reason,
        };
      case 'http_error':
        if (
          (rawResult.status === 401 || rawResult.status === 403) &&
          rawResult.json !== undefined &&
          hasConclusiveSignedOutObject(rawResult.json)
        ) {
          return {
            state: 'unauthenticated',
            authenticated: false,
            checkedAt,
            reason: 'LeetCode reports the session is signed out.',
          };
        }
        return {
          state: 'unavailable',
          authenticated: false,
          checkedAt,
          reason:
            rawResult.status === 403
              ? 'LeetCode rejected the validation request with HTTP 403.'
              : rawResult.status === 401
                ? 'LeetCode returned HTTP 401 without a conclusive userStatus payload.'
                : rawResult.reason,
        };
      case 'graphql_errors':
        if (rawResult.hasSessionRejectionEvidence === true) {
          return {
            state: 'unauthenticated',
            authenticated: false,
            checkedAt,
            reason: 'LeetCode reports the session is signed out.',
          };
        }
        return {
          state: 'unverified',
          authenticated: false,
          checkedAt,
          reason: rawResult.reason,
        };
      case 'non_json_content_type':
      case 'malformed_json':
      case 'invalid_payload':
      case 'response_too_large':
        return {
          state: 'unverified',
          authenticated: false,
          checkedAt,
          reason: rawResult.reason,
        };
      case 'ok': {
        const userStatus = rawResult.data['userStatus'];
        if (!isPlainRecord(userStatus) || typeof userStatus['isSignedIn'] !== 'boolean') {
          return {
            state: 'unverified',
            authenticated: false,
            checkedAt,
            reason: 'LeetCode response is missing a valid userStatus object.',
          };
        }

        if (userStatus['isSignedIn'] === false) {
          return {
            state: 'unauthenticated',
            authenticated: false,
            checkedAt,
            reason: 'LeetCode reports the session is signed out.',
          };
        }

        const rawUsername = userStatus['username'];
        if (typeof rawUsername !== 'string' || rawUsername.trim().length === 0) {
          return {
            state: 'unverified',
            authenticated: false,
            checkedAt,
            reason: 'LeetCode reported signed-in status without a valid username.',
          };
        }

        return {
          state: 'authenticated',
          authenticated: true,
          username: rawUsername.trim(),
          checkedAt,
        };
      }
    }
  }
}
