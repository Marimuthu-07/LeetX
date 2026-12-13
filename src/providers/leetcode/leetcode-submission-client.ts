import {
  isValidHeaderToken,
  type LeetCodeSessionCredentials,
} from '../../auth/auth-status.js';
import {
  InvalidCredentialsError,
  InvalidIdentifierError,
  LeetxError,
  ProviderConfigurationError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  RemoteSubmissionError,
  RemoteSubmissionOutcomeUnknownError,
  SessionExpiredError,
  UnsupportedLanguageError,
} from '../../core/errors.js';
import {
  DEFAULT_GRAPHQL_TIMEOUT_MS,
  DEFAULT_LEETCODE_USER_AGENT,
  isPlainRecord,
  type FetchLike,
} from './leetcode-graphql-client.js';
import { validateLeetCodeSlugInput } from './leetcode-graphql-queries.js';
import {
  parseLeetCodeSubmissionRejection,
  parseLeetCodeSubmissionResponse,
} from './leetcode-submission-schemas.js';

export const LEETCODE_ORIGIN = 'https://leetcode.com';
export const DEFAULT_SUBMISSION_TIMEOUT_MS = DEFAULT_GRAPHQL_TIMEOUT_MS;

const POSITIVE_DECIMAL_ID_REGEX = /^[1-9]\d*$/;
const VALID_LEETCODE_LANG_SLUG_REGEX = /^[a-z0-9_+-]+$/i;
const SESSION_REJECTION_PATTERNS: readonly RegExp[] = [
  /authentication credentials were not provided/i,
  /\bnot authenticated\b/i,
  /\bunauthenticated\b/i,
  /session\s+(?:has\s+)?expired/i,
  /\blogin required\b/i,
  /\bplease\s+(?:sign|log)\s+in\b/i,
  /\bsigned out\b/i,
];

export interface LeetCodeSubmissionClientOptions {
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
}

export interface LeetCodeSubmissionRequest {
  readonly slug: string;
  readonly questionId: string;
  readonly lang: string;
  readonly typedCode: string;
  readonly credentials: LeetCodeSessionCredentials;
}

export interface LeetCodeSubmitClientResult {
  readonly submissionId: string;
}

export type LeetCodeSubmissionRawResult =
  | { readonly kind: 'ok'; readonly status: number; readonly submissionId: string }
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
  | { readonly kind: 'submission_rejected'; readonly status: number; readonly reason: string }
  | { readonly kind: 'server_error'; readonly status: number; readonly reason: string }
  | { readonly kind: 'http_error'; readonly status: number; readonly reason: string }
  | { readonly kind: 'non_json_content_type'; readonly status: number; readonly reason: string }
  | { readonly kind: 'malformed_json'; readonly status: number; readonly reason: string }
  | { readonly kind: 'invalid_payload'; readonly status: number; readonly reason: string };

/**
 * Validates and constructs the fixed HTTPS submission endpoint for a canonical LeetCode slug.
 * Never permits caller-supplied origins, ports, credentials, query strings, or paths.
 */
export function buildLeetCodeSubmissionUrl(rawSlug: string): {
  readonly slug: string;
  readonly url: string;
  readonly referer: string;
} {
  const slug = validateLeetCodeSlugInput(rawSlug);
  const expectedPath = `/problems/${slug}/submit/`;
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
      'problem slug',
      rawSlug,
      'Constructed submission endpoint failed fixed origin validation.',
    );
  }

  return {
    slug,
    url,
    referer: `${LEETCODE_ORIGIN}/problems/${slug}/`,
  };
}

export function validateLeetCodeQuestionId(rawQuestionId: string): string {
  if (typeof rawQuestionId !== 'string') {
    throw new InvalidIdentifierError(
      'problem externalId',
      String(rawQuestionId),
      'Expected a positive decimal LeetCode question ID.',
    );
  }
  const trimmed = rawQuestionId.trim();
  if (!POSITIVE_DECIMAL_ID_REGEX.test(trimmed)) {
    throw new InvalidIdentifierError(
      'problem externalId',
      rawQuestionId,
      'Expected a positive decimal LeetCode question ID.',
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new InvalidIdentifierError(
      'problem externalId',
      rawQuestionId,
      'LeetCode question ID exceeds safe positive integer bounds.',
    );
  }
  return trimmed;
}

function validateSubmissionLang(rawLang: string): string {
  if (typeof rawLang !== 'string') {
    throw new UnsupportedLanguageError(String(rawLang));
  }
  const trimmed = rawLang.trim();
  if (trimmed.length === 0 || !VALID_LEETCODE_LANG_SLUG_REGEX.test(trimmed)) {
    throw new UnsupportedLanguageError(rawLang);
  }
  return trimmed;
}

function validateTypedCode(rawCode: string): string {
  if (typeof rawCode !== 'string' || rawCode.trim().length === 0) {
    throw new LeetxError(
      'INVALID_SUBMISSION_REQUEST',
      'Submission source code must be a non-empty string.',
    );
  }
  return rawCode;
}

async function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    if (response.body && !response.body.locked) {
      void response.body.cancel().catch(() => {});
    }
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  if (response.body === null || response.body === undefined) {
    return await new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        cleanup();
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      };

      signal.addEventListener('abort', onAbort, { once: true });

      try {
        response.text().then(
          (text) => {
            cleanup();
            resolve(text);
          },
          (error: unknown) => {
            cleanup();
            reject(error);
          },
        );
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const chunks: string[] = [];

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

function sanitizeDiagnosticMessage(
  rawMessage: string,
  credentials: LeetCodeSessionCredentials,
  typedCode: string,
): string {
  let sanitized = rawMessage;

  const secrets = [
    credentials.leetcodeSession,
    credentials.csrfToken,
    typedCode,
    typedCode.trim(),
    typedCode.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim(),
  ];
  for (const secret of secrets) {
    if (secret.length >= 3) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }

  sanitized = sanitized.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (sanitized.length === 0 || sanitized === '[REDACTED]') {
    return 'LeetCode rejected the submission.';
  }
  if (sanitized.length > 240) {
    return `${sanitized.slice(0, 237)}...`;
  }
  return sanitized;
}

/**
 * Dedicated HTTPS-only transport for single-shot LeetCode solution submission requests
 * (`POST https://leetcode.com/problems/{slug}/submit/`).
 * Never follows redirects, never retries, and never exposes credentials or code in errors.
 */
export class LeetCodeSubmissionClient {
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly userAgent: string;

  constructor(options: LeetCodeSubmissionClientOptions = {}) {
    this.fetchFn = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_SUBMISSION_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new ProviderConfigurationError(
        'LeetCode submission timeout must be a positive number.',
        'leetcode',
      );
    }
    this.timeoutMs = timeoutMs;
    this.userAgent = options.userAgent ?? DEFAULT_LEETCODE_USER_AGENT;
  }

  async submitRaw(request: LeetCodeSubmissionRequest): Promise<LeetCodeSubmissionRawResult> {
    const endpoint = buildLeetCodeSubmissionUrl(request.slug);
    const questionId = validateLeetCodeQuestionId(request.questionId);
    const lang = validateSubmissionLang(request.lang);
    const typedCode = validateTypedCode(request.typedCode);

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
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: LEETCODE_ORIGIN,
      Referer: endpoint.referer,
      'User-Agent': this.userAgent,
      Cookie: `LEETCODE_SESSION=${request.credentials.leetcodeSession}; csrftoken=${request.credentials.csrfToken}`,
      'x-csrftoken': request.credentials.csrfToken,
    };

    const payload = JSON.stringify({
      question_id: questionId,
      lang,
      typed_code: typedCode,
    });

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
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers,
          body: payload,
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
            ? 'LeetCode submission request timed out after dispatch; the submission may have been received and processed remotely. Check your remote submissions before attempting to resubmit.'
            : 'Network failure occurred after dispatching the LeetCode submission request; the submission may have been received and processed remotely. Check your remote submissions before attempting to resubmit.',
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
              ? `LeetCode redirected the submission request (HTTP ${status}) after dispatch; the submission may have been received and processed remotely. Check your remote submissions before attempting to resubmit.`
              : 'LeetCode redirected the submission request after dispatch; the submission may have been received and processed remotely. Check your remote submissions before attempting to resubmit.',
        };
      }

      try {
        bodyText = await readResponseText(response, controller.signal);
      } catch {
        const isTimeout = timedOut || controller.signal.aborted;
        if (response.status === 429) {
          return {
            kind: 'rate_limited',
            status: 429,
            reason: 'LeetCode rate-limited the submission request (HTTP 429).',
          };
        }
        if (response.status === 400 || response.status === 422) {
          return {
            kind: 'submission_rejected',
            status: response.status,
            reason: `LeetCode rejected the submission (HTTP ${response.status}).`,
          };
        }
        if (response.status === 401 || response.status === 403) {
          return {
            kind: 'http_error',
            status: response.status,
            reason:
              response.status === 403
                ? 'LeetCode rejected the submission request with HTTP 403.'
                : 'LeetCode returned HTTP 401 without conclusive session rejection details.',
          };
        }
        return {
          kind: 'body_read_error',
          status: response.status,
          timedOut: isTimeout,
          reason: isTimeout
            ? 'Timed out while reading LeetCode submission response after dispatch; the submission may have been received and processed remotely. Check your remote submissions before attempting to resubmit.'
            : 'Failed to read LeetCode submission response after dispatch; the submission may have been received and processed remotely. Check your remote submissions before attempting to resubmit.',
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
        reason: 'LeetCode blocked the submission request with an anti-bot or Cloudflare challenge.',
      };
    }

    if (response.status === 429) {
      return {
        kind: 'rate_limited',
        status: 429,
        reason: 'LeetCode rate-limited the submission request (HTTP 429).',
      };
    }

    if (response.status >= 500) {
      return {
        kind: 'server_error',
        status: response.status,
        reason: `LeetCode returned HTTP ${response.status} while handling the submission; the submission may have been received and processed remotely. Check your remote submissions before attempting to resubmit.`,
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

      const rejection = parseLeetCodeSubmissionRejection(parsedJson);
      if (rejection !== null && rejection.field === 'error') {
        return {
          kind: 'submission_rejected',
          status: response.status,
          reason: sanitizeDiagnosticMessage(rejection.message, request.credentials, typedCode),
        };
      }

      return {
        kind: 'http_error',
        status: response.status,
        reason:
          response.status === 403
            ? 'LeetCode rejected the submission request with HTTP 403.'
            : 'LeetCode returned HTTP 401 without conclusive session rejection details.',
      };
    }

    if (response.status < 200 || response.status >= 300) {
      const parsedJson = tryParsePlainJson(bodyText);
      const rejection = parseLeetCodeSubmissionRejection(parsedJson);
      if (rejection !== null) {
        return {
          kind: 'submission_rejected',
          status: response.status,
          reason: sanitizeDiagnosticMessage(rejection.message, request.credentials, typedCode),
        };
      }
      if (response.status === 400 || response.status === 422) {
        return {
          kind: 'submission_rejected',
          status: response.status,
          reason: `LeetCode rejected the submission (HTTP ${response.status}).`,
        };
      }
      return {
        kind: 'http_error',
        status: response.status,
        reason: `LeetCode returned an unexpected HTTP status (${response.status}) for the submission request.`,
      };
    }

    if (hasUnexpectedNonJsonContentType(contentType)) {
      return {
        kind: 'non_json_content_type',
        status: response.status,
        reason: 'LeetCode returned a non-JSON content type for the submission response.',
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return {
        kind: 'malformed_json',
        status: response.status,
        reason: 'LeetCode returned malformed JSON for the submission response.',
      };
    }

    const rejection = parseLeetCodeSubmissionRejection(parsed);
    if (rejection !== null) {
      return {
        kind: 'submission_rejected',
        status: response.status,
        reason: sanitizeDiagnosticMessage(rejection.message, request.credentials, typedCode),
      };
    }

    try {
      const validated = parseLeetCodeSubmissionResponse(parsed);
      return {
        kind: 'ok',
        status: response.status,
        submissionId: String(validated.submission_id),
      };
    } catch (error) {
      return {
        kind: 'invalid_payload',
        status: response.status,
        reason:
          error instanceof RemoteSchemaError
            ? error.message
            : 'LeetCode returned an unexpected submission response payload.',
      };
    }
  }

  async submit(request: LeetCodeSubmissionRequest): Promise<LeetCodeSubmitClientResult> {
    const result = await this.submitRaw(request);

    switch (result.kind) {
      case 'ok':
        return { submissionId: result.submissionId };
      case 'invalid_credentials_format':
        throw new InvalidCredentialsError(result.reason);
      case 'session_expired':
        throw new SessionExpiredError(result.reason);
      case 'cloudflare_challenge':
        throw new RemoteChallengeError('leetcode', result.reason, result.status);
      case 'rate_limited':
        throw new RemoteRateLimitError('leetcode', result.reason, result.status);
      case 'http_error':
        throw new RemoteProviderUnavailableError('leetcode', result.reason, result.status);
      case 'submission_rejected':
        throw new RemoteSubmissionError('leetcode', result.reason);
      case 'non_json_content_type':
      case 'malformed_json':
      case 'invalid_payload':
        throw new RemoteSchemaError('leetcode', result.reason);
      case 'redirect':
      case 'network_error':
      case 'body_read_error':
      case 'server_error':
        throw new RemoteSubmissionOutcomeUnknownError('leetcode', result.reason, result.status);
    }
  }
}
