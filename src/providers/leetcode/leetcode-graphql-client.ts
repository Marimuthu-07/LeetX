import {
  isValidHeaderToken,
  type LeetCodeSessionCredentials,
} from '../../auth/auth-status.js';
import {
  InvalidCredentialsError,
  ProviderConfigurationError,
  RemoteProviderUnavailableError,
  RemoteSchemaError,
} from '../../core/errors.js';
import { isCloudflareChallengeResponse } from './leetcode-cloudflare.js';

export const LEETCODE_GRAPHQL_ENDPOINT = 'https://leetcode.com/graphql/';
export const LEETCODE_REFERER = 'https://leetcode.com/';
export const DEFAULT_GRAPHQL_TIMEOUT_MS = 10_000;
export const DEFAULT_LEETCODE_MAX_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_LEETCODE_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const SESSION_REJECTION_PATTERNS: readonly RegExp[] = [
  /authentication credentials were not provided/i,
  /\bnot authenticated\b/i,
  /\bunauthenticated\b/i,
  /session\s+(?:has\s+)?expired/i,
  /\blogin required\b/i,
  /\bplease\s+(?:sign|log)\s+in\b/i,
  /\bsigned out\b/i,
];

export function matchesSessionRejectionPattern(value: string): boolean {
  const normalized = value.trim();
  return SESSION_REJECTION_PATTERNS.some((pattern) => pattern.test(normalized));
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LeetCodeGraphQLClientOptions {
  readonly endpoint?: string | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
  readonly maxResponseBytes?: number | undefined;
}

export type BoundedResponseTextResult =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too_large' };

function validateMaxResponseBytes(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ProviderConfigurationError(
      `${label} must be a positive safe integer.`,
      'leetcode',
    );
  }
  return value;
}

function safeCancelUnreadResponseBody(response: Response): void {
  const body = response.body;
  if (!body || body.locked) {
    return;
  }
  try {
    void Promise.resolve(body.cancel()).catch(() => {});
  } catch {
    // Ignore synchronous cancellation failures.
  }
}

export interface LeetCodeGraphQLRequest {
  readonly query: string;
  readonly variables?: Readonly<Record<string, unknown>> | undefined;
  readonly credentials?: LeetCodeSessionCredentials | undefined;
}

export type LeetCodeGraphQLRawResult =
  | { readonly kind: 'ok'; readonly status: number; readonly data: Record<string, unknown> }
  | { readonly kind: 'invalid_credentials_format'; readonly reason: string }
  | {
      readonly kind: 'network_error';
      readonly timedOut: boolean;
      readonly reason: string;
      readonly status?: undefined;
    }
  | { readonly kind: 'rate_limited'; readonly status: 429; readonly reason: string }
  | { readonly kind: 'server_error'; readonly status: number; readonly reason: string }
  | { readonly kind: 'html_challenge'; readonly status: number; readonly reason: string }
  | { readonly kind: 'redirect'; readonly status?: number | undefined; readonly reason: string }
  | {
      readonly kind: 'http_error';
      readonly status: number;
      readonly reason: string;
      readonly json?: Record<string, unknown> | undefined;
    }
  | { readonly kind: 'non_json_content_type'; readonly status: number; readonly reason: string }
  | { readonly kind: 'malformed_json'; readonly status: number; readonly reason: string }
  | {
      readonly kind: 'graphql_errors';
      readonly status: number;
      readonly reason: string;
      readonly hasSessionRejectionEvidence?: boolean | undefined;
    }
  | { readonly kind: 'invalid_payload'; readonly status: number; readonly reason: string }
  | { readonly kind: 'response_too_large'; readonly status: number; readonly reason: string };

function validateHttpsEndpoint(rawEndpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new ProviderConfigurationError('Configured LeetCode endpoint URL is invalid.', 'leetcode');
  }
  if (parsed.protocol !== 'https:') {
    throw new ProviderConfigurationError(
      'LeetCode GraphQL endpoint must use HTTPS.',
      'leetcode',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ProviderConfigurationError(
      'LeetCode GraphQL endpoint must not include credentials.',
      'leetcode',
    );
  }
  if (parsed.hostname !== 'leetcode.com') {
    throw new ProviderConfigurationError(
      'LeetCode GraphQL endpoint must use hostname leetcode.com.',
      'leetcode',
    );
  }
  if (parsed.port !== '') {
    throw new ProviderConfigurationError(
      'LeetCode GraphQL endpoint must not specify a port.',
      'leetcode',
    );
  }
  if (parsed.pathname !== '/graphql/') {
    throw new ProviderConfigurationError(
      'LeetCode GraphQL endpoint must use path /graphql/.',
      'leetcode',
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ProviderConfigurationError(
      'LeetCode GraphQL endpoint must not include query parameters or fragments.',
      'leetcode',
    );
  }
  if (rawEndpoint !== LEETCODE_GRAPHQL_ENDPOINT || parsed.toString() !== LEETCODE_GRAPHQL_ENDPOINT) {
    throw new ProviderConfigurationError(
      'LeetCode GraphQL endpoint must match https://leetcode.com/graphql/.',
      'leetcode',
    );
  }
  return LEETCODE_GRAPHQL_ENDPOINT;
}

/**
 * Reads a Fetch response body as UTF-8 text while enforcing a strict byte limit,
 * handling aborts, cancelling oversized/aborted streams safely, and always releasing reader locks.
 * Never falls back to unbounded `response.text()`.
 */
export async function readBoundedResponseText(
  response: Response,
  signal: AbortSignal,
  maxBytes: number = DEFAULT_LEETCODE_MAX_RESPONSE_BYTES,
): Promise<BoundedResponseTextResult> {
  const limit = validateMaxResponseBytes(maxBytes, 'LeetCode response maxResponseBytes');

  if (signal.aborted) {
    safeCancelUnreadResponseBody(response);
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  if (response.body === null || response.body === undefined) {
    return { kind: 'ok', text: '' };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const chunks: string[] = [];
  let totalBytes = 0;
  let cancelAttempted = false;

  const cancelReaderOnce = () => {
    if (cancelAttempted) {
      return;
    }
    cancelAttempted = true;
    try {
      void Promise.resolve(reader.cancel()).catch(() => {});
    } catch {
      // Ignore synchronous cancellation failures.
    }
  };

  let rejectOnAbort: ((error: Error) => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject;
  });
  abortPromise.catch(() => {});

  const onAbort = () => {
    cancelReaderOnce();
    rejectOnAbort?.(new DOMException('The operation was aborted.', 'AbortError'));
  };

  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        cancelReaderOnce();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }

      const readPromise = reader.read();
      readPromise.catch(() => {});

      const { done, value } = await Promise.race([readPromise, abortPromise]);
      if (signal.aborted) {
        cancelReaderOnce();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      if (done) {
        break;
      }
      if (value !== undefined) {
        totalBytes += value.byteLength;
        if (totalBytes > limit) {
          cancelReaderOnce();
          return { kind: 'too_large' };
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
    }

    chunks.push(decoder.decode());
    return { kind: 'ok', text: chunks.join('') };
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if lock was already released.
    }
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasConclusiveGraphQLSessionRejection(
  parsed: Record<string, unknown>,
  errors: readonly unknown[],
): boolean {
  const data = parsed['data'];
  if (isPlainRecord(data)) {
    if (isPlainRecord(data['submissionDetails'])) {
      return false;
    }
    const userStatus = data['userStatus'];
    if (isPlainRecord(userStatus) && userStatus['isSignedIn'] === true) {
      return false;
    }
  }

  return errors.some(
    (entry) =>
      isPlainRecord(entry) &&
      typeof entry['message'] === 'string' &&
      matchesSessionRejectionPattern(entry['message']),
  );
}

function hasUnexpectedNonJsonContentType(contentType: string): boolean {
  const normalized = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (normalized === '' || normalized === 'text/plain') {
    return false;
  }
  return normalized !== 'application/json' && !normalized.endsWith('+json');
}

function tryParsePlainJson(bodyText: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  return isPlainRecord(parsed) ? parsed : undefined;
}

/**
 * Shared HTTPS-only transport for LeetCode GraphQL queries with manual redirect handling,
 * AbortController timeouts, HTML/Cloudflare detection, and sanitized error reporting.
 * Authentication is optional per request; this client never touches CredentialStore or
 * LeetCodeAuthService.
 */
export class LeetCodeGraphQLClient {
  readonly endpoint: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly maxResponseBytes: number;

  constructor(options: LeetCodeGraphQLClientOptions = {}) {
    this.endpoint = validateHttpsEndpoint(options.endpoint ?? LEETCODE_GRAPHQL_ENDPOINT);
    this.fetchFn = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_GRAPHQL_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new ProviderConfigurationError(
        'LeetCode GraphQL timeout must be a positive number.',
        'leetcode',
      );
    }
    const maxResponseBytes =
      options.maxResponseBytes === undefined
        ? DEFAULT_LEETCODE_MAX_RESPONSE_BYTES
        : options.maxResponseBytes;
    this.maxResponseBytes = validateMaxResponseBytes(
      maxResponseBytes,
      'LeetCode GraphQL maxResponseBytes',
    );
    this.timeoutMs = timeoutMs;
    this.userAgent = options.userAgent ?? DEFAULT_LEETCODE_USER_AGENT;
  }

  async executeRaw(request: LeetCodeGraphQLRequest): Promise<LeetCodeGraphQLRawResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Referer: LEETCODE_REFERER,
      'User-Agent': this.userAgent,
    };

    if (request.credentials !== undefined) {
      if (
        !isValidHeaderToken(request.credentials.leetcodeSession) ||
        !isValidHeaderToken(request.credentials.csrfToken)
      ) {
        return {
          kind: 'invalid_credentials_format',
          reason: 'LeetCode credentials failed header format validation.',
        };
      }
      headers['Cookie'] =
        `LEETCODE_SESSION=${request.credentials.leetcodeSession}; csrftoken=${request.credentials.csrfToken}`;
      headers['x-csrftoken'] = request.credentials.csrfToken;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    let bodyText = '';
    try {
      try {
        const payload =
          request.variables !== undefined
            ? { query: request.query, variables: request.variables }
            : { query: request.query };

        response = await this.fetchFn(this.endpoint, {
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers,
          body: JSON.stringify(payload),
        });
      } catch (error) {
        const isAbort =
          timedOut ||
          controller.signal.aborted ||
          (error instanceof Error && error.name === 'AbortError');
        return {
          kind: 'network_error',
          timedOut: isAbort,
          reason: isAbort
            ? 'LeetCode GraphQL request timed out.'
            : 'Unable to reach LeetCode GraphQL endpoint.',
        };
      }

      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        safeCancelUnreadResponseBody(response);
        const status = response.status > 0 ? response.status : undefined;
        return {
          kind: 'redirect',
          ...(status !== undefined ? { status } : {}),
          reason:
            status !== undefined
              ? `LeetCode redirected the GraphQL request (HTTP ${status}).`
              : 'LeetCode redirected the GraphQL request.',
        };
      }

      const cfMitigated = response.headers.get('cf-mitigated')?.toLowerCase() ?? '';
      if (cfMitigated.includes('challenge')) {
        safeCancelUnreadResponseBody(response);
        return {
          kind: 'html_challenge',
          status: response.status,
          reason: 'LeetCode returned an HTML or anti-bot challenge response.',
        };
      }

      try {
        const readResult = await readBoundedResponseText(
          response,
          controller.signal,
          this.maxResponseBytes,
        );
        if (readResult.kind === 'too_large') {
          if (response.status === 429) {
            return {
              kind: 'rate_limited',
              status: 429,
              reason: 'LeetCode rate-limited the request (HTTP 429).',
            };
          }
          return {
            kind: 'response_too_large',
            status: response.status,
            reason: `LeetCode GraphQL response exceeded the ${this.maxResponseBytes}-byte size limit.`,
          };
        }
        bodyText = readResult.text;
      } catch {
        const isTimeout = timedOut || controller.signal.aborted;
        if (response.status === 429) {
          return {
            kind: 'rate_limited',
            status: 429,
            reason: 'LeetCode rate-limited the request (HTTP 429).',
          };
        }
        return {
          kind: 'network_error',
          timedOut: isTimeout,
          reason: isTimeout
            ? 'LeetCode GraphQL request timed out.'
            : 'Failed to read response from LeetCode.',
        };
      }
    } finally {
      clearTimeout(timer);
    }

    const contentType = response.headers.get('content-type') ?? '';

    if (isCloudflareChallengeResponse(response, bodyText)) {
      return {
        kind: 'html_challenge',
        status: response.status,
        reason: 'LeetCode returned an HTML or anti-bot challenge response.',
      };
    }

    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        status: 429,
        reason: 'LeetCode rate-limited the request (HTTP 429).',
      };
    }

    if (response.status >= 500) {
      return {
        kind: 'server_error',
        status: response.status,
        reason: `LeetCode returned a server error (HTTP ${response.status}).`,
      };
    }

    if (response.status === 403) {
      return {
        kind: 'http_error',
        status: 403,
        json: tryParsePlainJson(bodyText),
        reason: 'LeetCode rejected the request with HTTP 403.',
      };
    }

    if (response.status === 401) {
      return {
        kind: 'http_error',
        status: 401,
        json: tryParsePlainJson(bodyText),
        reason: 'LeetCode returned HTTP 401.',
      };
    }

    if (response.status < 200 || response.status >= 300) {
      return {
        kind: 'http_error',
        status: response.status,
        reason: `LeetCode returned an unexpected HTTP status (${response.status}).`,
      };
    }

    if (hasUnexpectedNonJsonContentType(contentType)) {
      return {
        kind: 'non_json_content_type',
        status: response.status,
        reason: 'LeetCode returned a non-JSON content type.',
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return {
        kind: 'malformed_json',
        status: response.status,
        reason: 'LeetCode returned malformed JSON.',
      };
    }

    if (!isPlainRecord(parsed)) {
      return {
        kind: 'invalid_payload',
        status: response.status,
        reason: 'LeetCode returned an unexpected JSON payload.',
      };
    }

    const errors = parsed['errors'];
    if (Array.isArray(errors) && errors.length > 0) {
      return {
        kind: 'graphql_errors',
        status: response.status,
        reason: 'LeetCode GraphQL returned errors.',
        ...(hasConclusiveGraphQLSessionRejection(parsed, errors)
          ? { hasSessionRejectionEvidence: true }
          : {}),
      };
    }

    const data = parsed['data'];
    if (!isPlainRecord(data)) {
      return {
        kind: 'invalid_payload',
        status: response.status,
        reason: 'LeetCode response is missing a GraphQL data object.',
      };
    }

    return {
      kind: 'ok',
      status: response.status,
      data,
    };
  }

  async execute<T = Record<string, unknown>>(
    request: LeetCodeGraphQLRequest,
    parseData?: (data: Record<string, unknown>) => T | null,
  ): Promise<T> {
    const result = await this.executeRaw(request);

    switch (result.kind) {
      case 'ok': {
        if (!parseData) {
          return result.data as T;
        }
        let parsed: T | null;
        try {
          parsed = parseData(result.data);
        } catch {
          throw new RemoteSchemaError(
            'leetcode',
            'LeetCode returned an unexpected GraphQL data structure.',
          );
        }
        if (parsed === null) {
          throw new RemoteSchemaError(
            'leetcode',
            'LeetCode returned an unexpected GraphQL data structure.',
          );
        }
        return parsed;
      }
      case 'invalid_credentials_format':
        throw new InvalidCredentialsError(result.reason);
      case 'network_error':
      case 'rate_limited':
      case 'server_error':
      case 'html_challenge':
      case 'redirect':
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
