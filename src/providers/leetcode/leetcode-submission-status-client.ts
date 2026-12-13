import {
  isValidHeaderToken,
  type LeetCodeSessionCredentials,
} from '../../auth/auth-status.js';
import {
  InvalidCredentialsError,
  InvalidIdentifierError,
  ProviderConfigurationError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  SessionExpiredError,
} from '../../core/errors.js';
import {
  DEFAULT_GRAPHQL_TIMEOUT_MS,
  DEFAULT_LEETCODE_USER_AGENT,
  isPlainRecord,
  type FetchLike,
} from './leetcode-graphql-client.js';
import { LEETCODE_ORIGIN } from './leetcode-submission-client.js';
import {
  parseLeetCodeSubmissionStatusResponse,
  type LeetCodeSubmissionStatusPayload,
} from './leetcode-submission-status-schemas.js';

export const DEFAULT_SUBMISSION_STATUS_TIMEOUT_MS = DEFAULT_GRAPHQL_TIMEOUT_MS;

/**
 * Maximum allowed response body size (1 MiB) for LeetCode submission status responses.
 */
export const MAX_SUBMISSION_STATUS_RESPONSE_BYTES = 1024 * 1024;

class ResponseSizeLimitError extends Error {
  constructor() {
    super('LeetCode submission status response exceeded the maximum allowed size.');
    this.name = 'ResponseSizeLimitError';
  }
}

const POSITIVE_DECIMAL_ID_REGEX = /^[1-9]\d*$/;
const SESSION_REJECTION_PATTERNS: readonly RegExp[] = [
  /authentication credentials were not provided/i,
  /\bnot authenticated\b/i,
  /\bunauthenticated\b/i,
  /session\s+(?:has\s+)?expired/i,
  /\blogin required\b/i,
  /\bplease\s+(?:sign|log)\s+in\b/i,
  /\bsigned out\b/i,
];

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
  | {
      readonly kind: 'body_read_error';
      readonly status: number;
      readonly timedOut: boolean;
      readonly reason: string;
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

/**
 * Validates and constructs the fixed HTTPS submission status endpoint:
 * `https://leetcode.com/submissions/detail/{submission_id}/check/`.
 * Never permits caller-supplied origins, hosts, paths, ports, or query parameters.
 */
export function buildLeetCodeSubmissionStatusUrl(rawSubmissionId: string): {
  readonly submissionId: string;
  readonly url: string;
  readonly referer: string;
} {
  const submissionId = validateLeetCodeSubmissionId(rawSubmissionId);
  const expectedPath = `/submissions/detail/${submissionId}/check/`;
  const url = `${LEETCODE_ORIGIN}${expectedPath}`;
  const parsed = new URL(url);

  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'leetcode.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== expectedPath ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.toString() !== url
  ) {
    throw new InvalidIdentifierError(
      'submissionId',
      rawSubmissionId,
      'Constructed submission status endpoint failed fixed origin validation.',
    );
  }

  return {
    submissionId,
    url,
    referer: `${LEETCODE_ORIGIN}/submissions/detail/${submissionId}/`,
  };
}

async function readStreamTextBounded(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const chunks: string[] = [];
  let totalBytes = 0;

  let rejectOnAbort: ((error: Error) => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject;
  });
  abortPromise.catch(() => {});

  const onAbort = () => {
    void reader.cancel().catch(() => {});
    rejectOnAbort?.(new DOMException('The operation was aborted.', 'AbortError'));
  };

  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        void reader.cancel().catch(() => {});
        throw new DOMException('The operation was aborted.', 'AbortError');
      }

      const readPromise = reader.read();
      readPromise.catch(() => {});

      const { done, value } = await Promise.race([readPromise, abortPromise]);
      if (signal.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      if (done) {
        break;
      }
      if (value !== undefined) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          void reader.cancel().catch(() => {});
          throw new ResponseSizeLimitError();
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
    }

    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if lock was already released.
    }
  }
}

async function readResponseText(
  response: Response,
  signal: AbortSignal,
  maxBytes = MAX_SUBMISSION_STATUS_RESPONSE_BYTES,
): Promise<string> {
  if (signal.aborted) {
    if (response.body && !response.body.locked) {
      void response.body.cancel().catch(() => {});
    }
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  if (response.body === null || response.body === undefined) {
    return '';
  }

  return readStreamTextBounded(response.body, signal, maxBytes);
}

function isCloudflareChallenge(response: Response, bodyText: string): boolean {
  const cfMitigated = response.headers.get('cf-mitigated')?.toLowerCase() ?? '';
  if (cfMitigated.includes('challenge')) {
    return true;
  }

  const sample = bodyText.trimStart().slice(0, 8192).toLowerCase();

  return (
    sample.includes('just a moment') ||
    sample.includes('cf-browser-verification') ||
    sample.includes('attention required! | cloudflare') ||
    sample.includes('challenge-platform') ||
    sample.includes('enable javascript and cookies to continue') ||
    sample.includes('checking your browser before accessing') ||
    sample.includes('_cf_chl_opt')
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
    if (typeof field === 'string') {
      const normalized = field.trim();
      if (SESSION_REJECTION_PATTERNS.some((pattern) => pattern.test(normalized))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Dedicated HTTPS-only transport for single-shot LeetCode submission status lookups
 * (`GET https://leetcode.com/submissions/detail/{submission_id}/check/`).
 * Never follows redirects, never retries, never sends POST, and never exposes secrets.
 */
export class LeetCodeSubmissionStatusClient {
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly userAgent: string;

  constructor(options: LeetCodeSubmissionStatusClientOptions = {}) {
    this.fetchFn = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_SUBMISSION_STATUS_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new ProviderConfigurationError(
        'LeetCode submission status timeout must be a positive number.',
        'leetcode',
      );
    }
    this.timeoutMs = timeoutMs;
    this.userAgent = options.userAgent ?? DEFAULT_LEETCODE_USER_AGENT;
  }

  async checkRaw(
    request: LeetCodeSubmissionStatusRequest,
  ): Promise<LeetCodeSubmissionStatusRawResult> {
    const endpoint = buildLeetCodeSubmissionStatusUrl(request.submissionId);

    if (
      !isValidHeaderToken(request.credentials.leetcodeSession) ||
      !isValidHeaderToken(request.credentials.csrfToken)
    ) {
      return {
        kind: 'invalid_credentials_format',
        reason: 'LeetCode credentials failed header format validation.',
      };
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      Origin: LEETCODE_ORIGIN,
      Referer: endpoint.referer,
      'User-Agent': this.userAgent,
      Cookie: `LEETCODE_SESSION=${request.credentials.leetcodeSession}; csrftoken=${request.credentials.csrfToken}`,
      'x-csrftoken': request.credentials.csrfToken,
    };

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
        response = await this.fetchFn(endpoint.url, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers,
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
            ? 'LeetCode submission status check timed out.'
            : 'Unable to reach LeetCode submission status endpoint.',
        };
      }

      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        if (response.body && !response.body.locked) {
          void response.body.cancel().catch(() => {});
        }
        const status = response.status > 0 ? response.status : undefined;
        return {
          kind: 'redirect',
          ...(status !== undefined ? { status } : {}),
          reason:
            status !== undefined
              ? `LeetCode redirected the submission status request (HTTP ${status}).`
              : 'LeetCode redirected the submission status request.',
        };
      }

      try {
        bodyText = await readResponseText(response, controller.signal);
      } catch (error) {
        if (error instanceof ResponseSizeLimitError) {
          return {
            kind: 'response_too_large',
            status: response.status,
            reason: `LeetCode submission status response exceeded the ${MAX_SUBMISSION_STATUS_RESPONSE_BYTES}-byte size limit.`,
          };
        }
        const isTimeout = timedOut || controller.signal.aborted;
        if (response.status === 429) {
          return {
            kind: 'rate_limited',
            status: 429,
            reason: 'LeetCode rate-limited the submission status request (HTTP 429).',
          };
        }
        return {
          kind: 'body_read_error',
          status: response.status,
          timedOut: isTimeout,
          reason: isTimeout
            ? 'Timed out while reading LeetCode submission status response.'
            : 'Failed to read LeetCode submission status response.',
        };
      }
    } finally {
      clearTimeout(timer);
    }

    const contentType = response.headers.get('content-type') ?? '';

    if (isCloudflareChallenge(response, bodyText)) {
      return {
        kind: 'cloudflare_challenge',
        status: response.status,
        reason:
          'LeetCode blocked the submission status request with an anti-bot or Cloudflare challenge.',
      };
    }

    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        status: 429,
        reason: 'LeetCode rate-limited the submission status request (HTTP 429).',
      };
    }

    if (response.status >= 500) {
      return {
        kind: 'server_error',
        status: response.status,
        reason: `LeetCode returned a server error (HTTP ${response.status}) for the submission status request.`,
      };
    }

    if (response.status === 401 || response.status === 403) {
      const parsedJson = tryParsePlainJson(bodyText);
      if (hasReliableSessionRejectionEvidence(parsedJson)) {
        return {
          kind: 'session_expired',
          status: response.status,
          reason:
            'LeetCode session has expired or signed out. Run "leetx auth login" to re-authenticate.',
        };
      }

      return {
        kind: 'http_error',
        status: response.status,
        reason:
          response.status === 403
            ? 'LeetCode rejected the submission status request with HTTP 403.'
            : 'LeetCode returned HTTP 401 without conclusive session rejection details.',
      };
    }

    if (response.status < 200 || response.status >= 300) {
      return {
        kind: 'http_error',
        status: response.status,
        reason: `LeetCode returned an unexpected HTTP status (${response.status}) for the submission status request.`,
      };
    }

    if (hasUnexpectedNonJsonContentType(contentType)) {
      return {
        kind: 'non_json_content_type',
        status: response.status,
        reason: 'LeetCode returned a non-JSON content type for the submission status response.',
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return {
        kind: 'malformed_json',
        status: response.status,
        reason: 'LeetCode returned malformed JSON for the submission status response.',
      };
    }

    try {
      const payload = parseLeetCodeSubmissionStatusResponse(parsed);
      return {
        kind: 'ok',
        status: response.status,
        submissionId: endpoint.submissionId,
        payload,
      };
    } catch (error) {
      return {
        kind: 'invalid_payload',
        status: response.status,
        reason:
          error instanceof RemoteSchemaError
            ? error.message
            : 'LeetCode returned an unexpected submission status response payload.',
      };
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
      case 'body_read_error':
      case 'redirect':
      case 'server_error':
      case 'http_error':
        throw new RemoteProviderUnavailableError('leetcode', result.reason, result.status);
      case 'non_json_content_type':
      case 'malformed_json':
      case 'invalid_payload':
      case 'response_too_large':
        throw new RemoteSchemaError('leetcode', result.reason);
    }
  }
}
