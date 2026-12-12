import util from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { CredentialStore } from '../../src/auth/credential-store.interface.js';
import { LeetCodeAuthService } from '../../src/auth/leetcode-auth-service.js';
import { DEFAULT_LEETCODE_ACCOUNT } from '../../src/auth/os-credential-store.js';
import {
  AuthenticationRequiredError,
  AuthValidationError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  LeetxError,
} from '../../src/core/errors.js';
import {
  LeetCodeAuthService as ExportedLeetCodeAuthService,
  LeetCodeSessionValidator as ExportedSessionValidator,
  ProviderRegistry,
} from '../../src/index.js';
import {
  LeetCodeSessionValidator,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-session-validator.js';
import type { AuthProvider, ProblemProvider } from '../../src/providers/provider.interface.js';

const SENTINEL_SESSION = 'LEETCODE_SESSION_AUTH_SVC_SECRET_999';
const SENTINEL_CSRF = 'CSRF_AUTH_SVC_SECRET_888';

class FakeCredentialStore implements CredentialStore {
  readonly entries = new Map<string, string>();
  available = true;
  readError: Error | null = null;
  deleteCalls = 0;
  setCalls = 0;

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async get(account: string): Promise<string | null> {
    if (this.readError) {
      throw this.readError;
    }
    return this.entries.get(account) ?? null;
  }

  async set(account: string, secret: string): Promise<void> {
    this.setCalls += 1;
    this.entries.set(account, secret);
  }

  async delete(account: string): Promise<boolean> {
    this.deleteCalls += 1;
    return this.entries.delete(account);
  }
}

function serializedCreds(overrides?: {
  readonly leetcodeSession?: string;
  readonly csrfToken?: string;
  readonly username?: string;
  readonly validatedAt?: string;
}): string {
  return JSON.stringify({
    leetcodeSession: overrides?.leetcodeSession ?? SENTINEL_SESSION,
    csrfToken: overrides?.csrfToken ?? SENTINEL_CSRF,
    ...(overrides?.username !== undefined ? { username: overrides.username } : {}),
    ...(overrides?.validatedAt !== undefined ? { validatedAt: overrides.validatedAt } : {}),
  });
}

describe('LeetCodeAuthService', () => {
  it('exports LeetCodeAuthService and LeetCodeSessionValidator from package entry point', () => {
    expect(ExportedLeetCodeAuthService).toBe(LeetCodeAuthService);
    expect(ExportedSessionValidator).toBe(LeetCodeSessionValidator);
  });

  it('rejects empty account identifier on construction', () => {
    expect(() => new LeetCodeAuthService({ account: '   ' })).toThrow(InvalidIdentifierError);
  });

  it('never makes network requests before validation is requested', async () => {
    const store = new FakeCredentialStore();
    store.entries.set(
      DEFAULT_LEETCODE_ACCOUNT,
      serializedCreds({ username: 'cached_user', validatedAt: '2026-12-10T00:00:00.000Z' }),
    );
    const fetchMock = vi.fn<FetchLike>();
    const validator = new LeetCodeSessionValidator({ fetch: fetchMock });

    const service = new LeetCodeAuthService({ credentialStore: store, validator });

    const offlineStatus = await service.getStatus();
    expect(offlineStatus).toEqual({
      providerId: 'leetcode',
      state: 'unverified',
      authenticated: false,
      username: 'cached_user',
      checkedAt: '2026-12-10T00:00:00.000Z',
      reason: 'Stored LeetCode credentials have not been validated online.',
    });
    expect(JSON.stringify(offlineStatus)).not.toContain(SENTINEL_SESSION);
    expect(JSON.stringify(offlineStatus)).not.toContain(SENTINEL_CSRF);

    const creds = await service.getSessionCredentials();
    expect(creds.leetcodeSession).toBe(SENTINEL_SESSION);
    expect(creds.csrfToken).toBe(SENTINEL_CSRF);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports unauthenticated without network calls when no credentials are stored', async () => {
    const store = new FakeCredentialStore();
    const fetchMock = vi.fn<FetchLike>();
    const validator = new LeetCodeSessionValidator({ fetch: fetchMock });
    const service = new LeetCodeAuthService({
      credentialStore: store,
      validator,
      now: () => new Date('2026-12-11T10:00:00.000Z'),
    });

    await expect(service.getStatus()).resolves.toEqual({
      providerId: 'leetcode',
      state: 'unauthenticated',
      authenticated: false,
      checkedAt: '2026-12-11T10:00:00.000Z',
    });
    await expect(service.validateSession()).resolves.toEqual({
      providerId: 'leetcode',
      state: 'unauthenticated',
      authenticated: false,
      checkedAt: '2026-12-11T10:00:00.000Z',
    });
    await expect(service.isAuthenticated()).resolves.toBe(false);
    await expect(service.getSessionCredentials()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects malformed stored credential records without making requests or deleting them', async () => {
    const store = new FakeCredentialStore();
    const fetchMock = vi.fn<FetchLike>();
    const validator = new LeetCodeSessionValidator({ fetch: fetchMock });
    const service = new LeetCodeAuthService({ credentialStore: store, validator });

    for (const badRaw of [
      '{corrupt json',
      JSON.stringify({ leetcodeSession: SENTINEL_SESSION }),
      JSON.stringify({ leetcodeSession: `bad;${SENTINEL_SESSION}`, csrfToken: SENTINEL_CSRF }),
    ]) {
      store.entries.set(DEFAULT_LEETCODE_ACCOUNT, badRaw);

      const status = await service.validateSession();
      expect(status.state).toBe('unverified');
      expect(status.authenticated).toBe(false);
      expect(status.credentialsMalformed).toBe(true);
      expect(status.reason).not.toContain(SENTINEL_SESSION);
      expect(status.reason).not.toContain(SENTINEL_CSRF);

      let caught: unknown;
      try {
        await service.getSessionCredentials();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(InvalidCredentialsError);
      const err = caught as InvalidCredentialsError;
      expect(err.code).toBe('AUTH_INVALID_CREDENTIALS');
      expect(err.message).not.toContain(SENTINEL_SESSION);
      expect(err.message).not.toContain(SENTINEL_CSRF);
      expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(badRaw);
      expect(store.deleteCalls).toBe(0);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates a signed-in session and preserves credentials on transient failures', async () => {
    const store = new FakeCredentialStore();
    const raw = serializedCreds({ username: 'stale_name' });
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, raw);

    let mode: 'ok' | '403' | '429' | '503' | 'graphql' | 'network' | 'signed_out' = 'ok';
    const validator = new LeetCodeSessionValidator({
      now: () => new Date('2026-12-11T12:30:00.000Z'),
      fetch: async () => {
        switch (mode) {
          case 'ok':
            return new Response(
              JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'real_user' } } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          case '403':
            return new Response('<html>Cloudflare</html>', {
              status: 403,
              headers: { 'content-type': 'text/html' },
            });
          case '429':
            return new Response('Rate limited', { status: 429 });
          case '503':
            return new Response('Service Unavailable', { status: 503 });
          case 'graphql':
            return new Response(JSON.stringify({ errors: [{ message: 'resolver error' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          case 'network':
            throw new Error(`network failure ${SENTINEL_SESSION}`);
          case 'signed_out':
            return new Response(
              JSON.stringify({ data: { userStatus: { isSignedIn: false, username: '' } } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
        }
      },
    });

    const service = new LeetCodeAuthService({ credentialStore: store, validator });

    const okStatus = await service.getStatus({ validate: true });
    expect(okStatus).toEqual({
      providerId: 'leetcode',
      state: 'authenticated',
      authenticated: true,
      username: 'real_user',
      checkedAt: '2026-12-11T12:30:00.000Z',
    });
    await expect(service.isAuthenticated()).resolves.toBe(true);

    for (const transientMode of ['403', '429', '503', 'network'] as const) {
      mode = transientMode;
      const status = await service.validateSession();
      expect(status.state).toBe('unavailable');
      expect(status.authenticated).toBe(false);
      expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(raw);
      expect(store.deleteCalls).toBe(0);
      expect(store.setCalls).toBe(0);
    }

    mode = 'graphql';
    const gqlStatus = await service.validateSession();
    expect(gqlStatus.state).toBe('unverified');
    expect(gqlStatus.authenticated).toBe(false);
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(raw);
    expect(store.deleteCalls).toBe(0);

    mode = 'signed_out';
    const signedOutStatus = await service.validateSession();
    expect(signedOutStatus.state).toBe('unauthenticated');
    expect(signedOutStatus.authenticated).toBe(false);
    await expect(service.isAuthenticated()).resolves.toBe(false);
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(raw);
    expect(store.deleteCalls).toBe(0);
  });

  it('handles unavailable keyrings cleanly across status and credential accessors', async () => {
    const store = new FakeCredentialStore();
    store.readError = new KeychainUnavailableError('read');
    const fetchMock = vi.fn<FetchLike>();
    const validator = new LeetCodeSessionValidator({ fetch: fetchMock });
    const service = new LeetCodeAuthService({ credentialStore: store, validator });

    const status = await service.validateSession();
    expect(status.state).toBe('unavailable');
    expect(status.authenticated).toBe(false);
    await expect(service.isAuthenticated()).resolves.toBe(false);
    await expect(service.getSessionCredentials()).rejects.toBeInstanceOf(KeychainUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('implements AuthProvider compatibility, explicit login boundary, and logout cleanup', async () => {
    const store = new FakeCredentialStore();
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, serializedCreds());

    const validator = new LeetCodeSessionValidator({
      fetch: async () =>
        new Response(
          JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'alice' } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });

    const service: AuthProvider & LeetCodeAuthService = new LeetCodeAuthService({
      credentialStore: store,
      validator,
    });

    const registry = new ProviderRegistry();
    const dummyLeetCodeProblem: ProblemProvider = {
      id: 'leetcode',
      displayName: 'LeetCode',
      capabilities: {
        remoteSearch: false,
        dailyChallenge: false,
        authentication: true,
        submission: false,
      },
      async searchProblems() {
        return [];
      },
      async getProblem() {
        throw new Error('not used');
      },
    };
    registry.register({ problem: dummyLeetCodeProblem, auth: service });
    expect(registry.getAuthProvider('leetcode')).toBe(service);

    await expect(service.isAuthenticated()).resolves.toBe(true);

    let loginErr: unknown;
    try {
      await service.loginInteractive();
    } catch (error) {
      loginErr = error;
    }
    expect(loginErr).toBeInstanceOf(LeetxError);
    expect((loginErr as LeetxError).code).toBe('AUTH_LOGIN_NOT_IMPLEMENTED');

    await service.logout();
    expect(store.deleteCalls).toBe(1);
    expect(store.entries.has(DEFAULT_LEETCODE_ACCOUNT)).toBe(false);
    await expect(service.isAuthenticated()).resolves.toBe(false);
  });

  it('never leaks secrets in logs, JSON.stringify, util.inspect, errors, or status objects', async () => {
    const store = new FakeCredentialStore();
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, serializedCreds({ username: 'alice' }));

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const validator = new LeetCodeSessionValidator({
        fetch: async () => {
          throw new Error(`fetch exploded with ${SENTINEL_SESSION} and ${SENTINEL_CSRF}`);
        },
      });
      const service = new LeetCodeAuthService({ credentialStore: store, validator });

      const status = await service.validateSession();
      expect(JSON.stringify(status)).not.toContain(SENTINEL_SESSION);
      expect(JSON.stringify(status)).not.toContain(SENTINEL_CSRF);
      expect(util.inspect(status)).not.toContain(SENTINEL_SESSION);
      expect(util.inspect(status)).not.toContain(SENTINEL_CSRF);

      const creds = await service.getSessionCredentials();
      expect(JSON.stringify(creds)).not.toContain(SENTINEL_SESSION);
      expect(JSON.stringify(creds)).not.toContain(SENTINEL_CSRF);
      expect(util.inspect(creds)).not.toContain(SENTINEL_SESSION);
      expect(util.inspect(creds)).not.toContain(SENTINEL_CSRF);

      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('validates candidate credentials before persisting and preserves existing credentials on failure', async () => {
    const store = new FakeCredentialStore();
    const initialRaw = serializedCreds({ username: 'existing_user' });
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, initialRaw);

    let mode: 'valid' | 'signed_out' | 'cloudflare' | 'network' = 'signed_out';
    const validator = new LeetCodeSessionValidator({
      now: () => new Date('2026-12-12T06:00:00.000Z'),
      fetch: async () => {
        if (mode === 'valid') {
          return new Response(
            JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'new_user' } } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (mode === 'signed_out') {
          return new Response(
            JSON.stringify({ data: { userStatus: { isSignedIn: false, username: '' } } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (mode === 'cloudflare') {
          return new Response('<html>Just a moment...</html>', {
            status: 403,
            headers: { 'content-type': 'text/html' },
          });
        }
        throw new Error('network down');
      },
    });

    const service = new LeetCodeAuthService({ credentialStore: store, validator });

    await expect(service.isStoreAvailable()).resolves.toBe(true);
    store.available = false;
    await expect(service.isStoreAvailable()).resolves.toBe(false);
    store.available = true;

    // Invalid token format rejected before fetch or storage write
    await expect(
      service.loginWithCredentials({ leetcodeSession: 'bad token', csrfToken: 'csrf' }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);

    // Signed-out rejection preserves existing entry
    mode = 'signed_out';
    await expect(
      service.loginWithCredentials({ leetcodeSession: 'cand_sess', csrfToken: 'cand_csrf' }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);

    // Cloudflare / network failure throws AuthValidationError and preserves existing entry
    mode = 'cloudflare';
    await expect(
      service.loginWithCredentials({ leetcodeSession: 'cand_sess', csrfToken: 'cand_csrf' }),
    ).rejects.toBeInstanceOf(AuthValidationError);
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);

    mode = 'network';
    await expect(
      service.loginWithCredentials({ leetcodeSession: 'cand_sess', csrfToken: 'cand_csrf' }),
    ).rejects.toBeInstanceOf(AuthValidationError);
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);

    // Valid candidate persists and returns AuthStatus without tokens
    mode = 'valid';
    const loginStatus = await service.loginWithCredentials({
      leetcodeSession: 'new_sess_secret',
      csrfToken: 'new_csrf_secret',
    });
    expect(loginStatus).toEqual({
      providerId: 'leetcode',
      state: 'authenticated',
      authenticated: true,
      username: 'new_user',
      checkedAt: '2026-12-12T06:00:00.000Z',
    });
    expect(JSON.stringify(loginStatus)).not.toContain('new_sess_secret');
    expect(JSON.stringify(loginStatus)).not.toContain('new_csrf_secret');
    expect(JSON.parse(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)!)).toMatchObject({
      leetcodeSession: 'new_sess_secret',
      csrfToken: 'new_csrf_secret',
      username: 'new_user',
      validatedAt: '2026-12-12T06:00:00.000Z',
    });

    await expect(service.clearCredentials()).resolves.toBe(true);
    await expect(service.clearCredentials()).resolves.toBe(false);
  });

  it('rejects authenticated validation results missing a username without storing credentials', async () => {
    const store = new FakeCredentialStore();
    const initialRaw = serializedCreds({ username: 'existing_user' });
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, initialRaw);

    const service = new LeetCodeAuthService({
      credentialStore: store,
      validator: {
        async validate() {
          return {
            state: 'authenticated',
            authenticated: true,
            username: undefined,
            checkedAt: '2026-12-12T06:30:00.000Z',
          };
        },
      },
    });

    await expect(
      service.loginWithCredentials({ leetcodeSession: 'sess_ok', csrfToken: 'csrf_ok' }),
    ).rejects.toBeInstanceOf(AuthValidationError);

    expect(store.setCalls).toBe(0);
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);
  });
});
