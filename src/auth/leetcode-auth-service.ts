import {
  AuthenticationRequiredError,
  AuthValidationError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  LeetxError,
} from '../core/errors.js';
import type { AuthProvider } from '../providers/provider.interface.js';
import {
  LeetCodeSessionValidator,
  type LeetCodeSessionValidatorLike,
} from '../providers/leetcode/leetcode-session-validator.js';
import {
  isValidHeaderToken,
  LeetCodeSessionCredentialsSchema,
  parseStoredLeetCodeCredentials,
  type AuthStatus,
  type LeetCodeSessionCredentials,
} from './auth-status.js';
import type { CredentialStore } from './credential-store.interface.js';
import { DEFAULT_LEETCODE_ACCOUNT, OsCredentialStore } from './os-credential-store.js';

export interface LeetCodeAuthServiceOptions {
  readonly credentialStore?: CredentialStore | undefined;
  readonly validator?: LeetCodeSessionValidatorLike | undefined;
  readonly account?: string | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface GetAuthStatusOptions {
  readonly validate?: boolean | undefined;
}

export interface CandidateLeetCodeCredentials {
  readonly leetcodeSession: string;
  readonly csrfToken: string;
}

/**
 * Coordinates LeetCode session retrieval and online validation on top of
 * `CredentialStore` without persisting credentials into workspace storage.
 */
export class LeetCodeAuthService implements AuthProvider {
  readonly account: string;
  private readonly credentialStore: CredentialStore;
  private readonly validator: LeetCodeSessionValidatorLike;
  private readonly now: () => Date;

  constructor(options: LeetCodeAuthServiceOptions = {}) {
    const account = (options.account ?? DEFAULT_LEETCODE_ACCOUNT).trim();
    if (account.length === 0) {
      throw new InvalidIdentifierError(
        'account',
        options.account ?? '',
        'Credential account identifier cannot be empty.',
      );
    }

    this.account = account;
    this.credentialStore = options.credentialStore ?? new OsCredentialStore();
    this.validator = options.validator ?? new LeetCodeSessionValidator();
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Inspects local keyring authentication status without making network requests unless
   * `options.validate` is explicitly `true`.
   */
  async getStatus(options: GetAuthStatusOptions = {}): Promise<AuthStatus> {
    if (options.validate) {
      return this.validateSession();
    }

    const checkedAt = this.now().toISOString();
    const loaded = await this.readStoredRecord(checkedAt);
    if ('status' in loaded) {
      return loaded.status;
    }

    const { credentials } = loaded;
    return {
      providerId: 'leetcode',
      state: 'unverified',
      authenticated: false,
      ...(credentials.username !== undefined ? { username: credentials.username } : {}),
      checkedAt: credentials.validatedAt ?? checkedAt,
      reason: 'Stored LeetCode credentials have not been validated online.',
    };
  }

  /**
   * Reads stored credentials from the keyring and validates them against LeetCode.
   * Never deletes or replaces stored credentials on validation or transient failures.
   */
  async validateSession(): Promise<AuthStatus> {
    const checkedAt = this.now().toISOString();
    const loaded = await this.readStoredRecord(checkedAt);
    if ('status' in loaded) {
      return loaded.status;
    }

    const result = await this.validator.validate(loaded.credentials);
    return {
      providerId: 'leetcode',
      state: result.state,
      authenticated: result.authenticated,
      ...(result.username !== undefined ? { username: result.username } : {}),
      checkedAt: result.checkedAt,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    };
  }

  /**
   * Returns stored session credentials from the OS keyring without logging or
   * modifying stored state. Callers must validate the session before performing
   * authenticated remote operations.
   */
  async getSessionCredentials(): Promise<LeetCodeSessionCredentials> {
    const raw = await this.credentialStore.get(this.account);
    if (raw === null) {
      throw new AuthenticationRequiredError();
    }

    const credentials = parseStoredLeetCodeCredentials(raw);
    if (credentials === null) {
      throw new InvalidCredentialsError();
    }

    return credentials;
  }

  /**
   * Returns whether the underlying OS credential store is currently accessible.
   */
  async isStoreAvailable(): Promise<boolean> {
    return this.credentialStore.isAvailable();
  }

  /**
   * Validates candidate session credentials against LeetCode before persisting them
   * to the OS keyring. Preserves any existing stored credentials on rejection or
   * transient validation failures.
   */
  async loginWithCredentials(candidate: CandidateLeetCodeCredentials): Promise<AuthStatus> {
    if (!isValidHeaderToken(candidate.leetcodeSession) || !isValidHeaderToken(candidate.csrfToken)) {
      throw new InvalidCredentialsError(
        'LeetCode session or CSRF token is empty or contains invalid characters.',
      );
    }

    const result = await this.validator.validate({
      leetcodeSession: candidate.leetcodeSession,
      csrfToken: candidate.csrfToken,
    });

    if (result.state === 'authenticated' && result.username !== undefined) {
      const payload = LeetCodeSessionCredentialsSchema.parse({
        leetcodeSession: candidate.leetcodeSession,
        csrfToken: candidate.csrfToken,
        username: result.username,
        validatedAt: result.checkedAt,
      });

      await this.credentialStore.set(this.account, JSON.stringify(payload));

      return {
        providerId: 'leetcode',
        state: 'authenticated',
        authenticated: true,
        username: payload.username,
        checkedAt: result.checkedAt,
      };
    }

    if (result.state === 'unauthenticated' || result.state === 'expired') {
      throw new InvalidCredentialsError(
        'Provided LeetCode credentials were rejected as signed out. Existing stored credentials were not modified.',
      );
    }

    throw new AuthValidationError(
      result.reason ??
        'Unable to verify LeetCode credentials. Existing stored credentials were not modified.',
    );
  }

  /**
   * Deletes locally stored credentials from the OS keyring and returns whether an
   * entry was removed. Does not modify any remote LeetCode browser session.
   */
  async clearCredentials(): Promise<boolean> {
    return this.credentialStore.delete(this.account);
  }

  async isAuthenticated(): Promise<boolean> {
    const status = await this.validateSession();
    return status.state === 'authenticated';
  }

  async loginInteractive(): Promise<void> {
    throw new LeetxError(
      'AUTH_LOGIN_NOT_IMPLEMENTED',
      'Interactive browser login belongs to Phase 4.2.4 CLI authentication and is not implemented in LeetCodeAuthService.',
    );
  }

  async logout(): Promise<void> {
    await this.clearCredentials();
  }

  private async readStoredRecord(
    checkedAt: string,
  ): Promise<
    | { readonly credentials: LeetCodeSessionCredentials }
    | { readonly status: AuthStatus }
  > {
    let raw: string | null;
    try {
      raw = await this.credentialStore.get(this.account);
    } catch (error) {
      if (error instanceof KeychainUnavailableError) {
        return {
          status: {
            providerId: 'leetcode',
            state: 'unavailable',
            authenticated: false,
            checkedAt,
            reason: error.message,
          },
        };
      }
      throw error;
    }

    if (raw === null) {
      return {
        status: {
          providerId: 'leetcode',
          state: 'unauthenticated',
          authenticated: false,
          checkedAt,
        },
      };
    }

    const credentials = parseStoredLeetCodeCredentials(raw);
    if (credentials === null) {
      return {
        status: {
          providerId: 'leetcode',
          state: 'unverified',
          authenticated: false,
          checkedAt,
          reason: 'Stored LeetCode credentials are malformed or invalid.',
          credentialsMalformed: true,
        },
      };
    }

    return { credentials };
  }
}
