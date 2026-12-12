import { z } from 'zod';

export type AuthState =
  | 'authenticated'
  | 'unauthenticated'
  | 'expired'
  | 'unverified'
  | 'unavailable';

export interface AuthStatus {
  readonly providerId: 'leetcode';
  readonly state: AuthState;
  readonly authenticated: boolean;
  readonly username?: string | undefined;
  readonly checkedAt?: string | undefined;
  readonly reason?: string | undefined;
  readonly credentialsMalformed?: boolean | undefined;
}

export interface LeetCodeSessionCredentials {
  readonly leetcodeSession: string;
  readonly csrfToken: string;
  readonly username?: string | undefined;
  readonly validatedAt?: string | undefined;
}

const COOKIE_VALUE_UNSAFE_REGEX = /[\s;\r\n\x00-\x1f\x7f]/;

export const SafeHeaderTokenSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !COOKIE_VALUE_UNSAFE_REGEX.test(value),
    'Token must not contain whitespace, semicolons, or control characters.',
  );

export const LeetCodeSessionCredentialsSchema = z.object({
  leetcodeSession: SafeHeaderTokenSchema,
  csrfToken: SafeHeaderTokenSchema,
  username: z.string().trim().min(1).optional(),
  validatedAt: z.string().trim().min(1).optional(),
});

const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

export function isValidHeaderToken(value: string): boolean {
  return value.length > 0 && !COOKIE_VALUE_UNSAFE_REGEX.test(value);
}

/**
 * Wraps validated credentials so accidental `JSON.stringify()` or `util.inspect()` /
 * `console.log()` calls never expose session or CSRF values.
 */
export function createRedactedCredentials(
  credentials: LeetCodeSessionCredentials,
): LeetCodeSessionCredentials {
  const result: LeetCodeSessionCredentials = {
    leetcodeSession: credentials.leetcodeSession,
    csrfToken: credentials.csrfToken,
    ...(credentials.username !== undefined ? { username: credentials.username } : {}),
    ...(credentials.validatedAt !== undefined ? { validatedAt: credentials.validatedAt } : {}),
  };

  Object.defineProperty(result, 'toJSON', {
    value: () => ({
      redacted: true,
      ...(credentials.username !== undefined ? { username: credentials.username } : {}),
      ...(credentials.validatedAt !== undefined ? { validatedAt: credentials.validatedAt } : {}),
    }),
    enumerable: false,
    configurable: false,
  });

  Object.defineProperty(result, INSPECT_CUSTOM, {
    value: () => '[LeetCodeSessionCredentials: REDACTED]',
    enumerable: false,
    configurable: false,
  });

  return Object.freeze(result);
}

/**
 * Parses and validates a serialized credential record retrieved from `CredentialStore`.
 * Returns `null` if the record is malformed JSON or fails schema/token-safety validation.
 */
export function parseStoredLeetCodeCredentials(raw: string): LeetCodeSessionCredentials | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const checked = LeetCodeSessionCredentialsSchema.safeParse(parsed);
  if (!checked.success) {
    return null;
  }

  return createRedactedCredentials({
    leetcodeSession: checked.data.leetcodeSession,
    csrfToken: checked.data.csrfToken,
    ...(checked.data.username !== undefined ? { username: checked.data.username } : {}),
    ...(checked.data.validatedAt !== undefined ? { validatedAt: checked.data.validatedAt } : {}),
  });
}
