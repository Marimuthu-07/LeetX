import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CredentialStore } from '../../src/auth/credential-store.interface.js';
import { LeetCodeAuthService } from '../../src/auth/leetcode-auth-service.js';
import { DEFAULT_LEETCODE_ACCOUNT } from '../../src/auth/os-credential-store.js';
import { LEETCODE_LOGIN_URL } from '../../src/cli/commands/auth.js';
import { createProgram, runCli, type CliDependencies } from '../../src/cli/index.js';
import { KeychainUnavailableError } from '../../src/core/errors.js';
import {
  LeetCodeSessionValidator,
  type FetchLike,
} from '../../src/providers/leetcode/leetcode-session-validator.js';

const PREV_SESSION = 'PREVIOUS_SESSION_SECRET_111';
const PREV_CSRF = 'PREVIOUS_CSRF_SECRET_222';
const NEW_SESSION = 'CANDIDATE_SESSION_SECRET_333';
const NEW_CSRF = 'CANDIDATE_CSRF_SECRET_444';

class FakeCredentialStore implements CredentialStore {
  readonly entries = new Map<string, string>();
  available = true;
  readError: Error | null = null;
  writeError: Error | null = null;
  deleteError: Error | null = null;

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
    if (this.writeError) {
      throw this.writeError;
    }
    this.entries.set(account, secret);
  }

  async delete(account: string): Promise<boolean> {
    if (this.deleteError) {
      throw this.deleteError;
    }
    return this.entries.delete(account);
  }
}

interface CapturedOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

async function invokeCli(
  args: readonly string[],
  deps: CliDependencies,
): Promise<CapturedOutput> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;

  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    stdoutLines.push(parts.map(String).join(' '));
  });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderrLines.push(parts.map(String).join(' '));
  });

  try {
    await runCli(['node', 'leetx', ...args], deps);
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0;
    return {
      stdout: stdoutLines.join('\n'),
      stderr: stderrLines.join('\n'),
      exitCode: code,
    };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prevExitCode;
  }
}

function assertNoSecrets(output: CapturedOutput): void {
  for (const secret of [PREV_SESSION, PREV_CSRF, NEW_SESSION, NEW_CSRF]) {
    expect(output.stdout).not.toContain(secret);
    expect(output.stderr).not.toContain(secret);
  }
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-auth-cli-unit-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  process.env['NO_COLOR'] = '1';
});

afterEach(async () => {
  process.exitCode = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('leetx auth CLI commands', () => {
  it('constructs LeetCodeAuthService lazily only when an auth command executes', async () => {
    const createAuthService = vi.fn(() => new LeetCodeAuthService({ credentialStore: new FakeCredentialStore() }));
    const program = createProgram({ auth: { createAuthService } });
    expect(program.name()).toBe('leetx');
    expect(createAuthService).not.toHaveBeenCalled();

    const ws = await makeTempDir();
    const res = await invokeCli(['-w', ws, 'init', '--yes', '--lang', 'python3'], {
      auth: { createAuthService },
    });
    expect(res.exitCode).toBe(0);
    expect(createAuthService).not.toHaveBeenCalled();
  });

  it('reports offline auth status without making any network requests', async () => {
    const store = new FakeCredentialStore();
    const fetchMock = vi.fn<FetchLike>();
    const createAuthService = () =>
      new LeetCodeAuthService({
        credentialStore: store,
        validator: new LeetCodeSessionValidator({ fetch: fetchMock }),
        now: () => new Date('2026-12-12T06:00:00.000Z'),
      });

    // 1. Unauthenticated
    const unauthOut = await invokeCli(['auth', 'status', '--json'], {
      auth: { createAuthService },
    });
    expect(unauthOut.exitCode).toBe(0);
    expect(JSON.parse(unauthOut.stdout)).toMatchObject({
      providerId: 'leetcode',
      state: 'unauthenticated',
      authenticated: false,
    });

    // 2. Stored credentials present (unverified offline)
    store.entries.set(
      DEFAULT_LEETCODE_ACCOUNT,
      JSON.stringify({
        leetcodeSession: PREV_SESSION,
        csrfToken: PREV_CSRF,
        username: 'cached_user',
        validatedAt: '2026-12-11T00:00:00.000Z',
      }),
    );
    const cachedOut = await invokeCli(['auth', 'status'], { auth: { createAuthService } });
    expect(cachedOut.exitCode).toBe(0);
    expect(cachedOut.stdout).toContain('unverified');
    expect(cachedOut.stdout).toContain('cached_user');
    assertNoSecrets(cachedOut);

    // 3. Malformed stored credentials exit non-zero cleanly
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, '{bad-json');
    const malformedOut = await invokeCli(['auth', 'status', '--json'], {
      auth: { createAuthService },
    });
    expect(malformedOut.exitCode).toBe(1);
    expect(JSON.parse(malformedOut.stdout)).toMatchObject({
      state: 'unverified',
      credentialsMalformed: true,
    });

    // 4. Keyring unavailable exits non-zero
    store.readError = new KeychainUnavailableError('read');
    const unavailableOut = await invokeCli(['auth', 'status'], {
      auth: { createAuthService },
    });
    expect(unavailableOut.exitCode).toBe(1);
    expect(unavailableOut.stdout).toContain('unavailable');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates online across all auth states with --validate', async () => {
    const store = new FakeCredentialStore();
    let mode: 'authenticated' | 'unauthenticated' | 'expired' | 'cloudflare' | 'graphql' =
      'authenticated';

    const customValidator = {
      async validate() {
        const checkedAt = '2026-12-12T06:00:00.000Z';
        switch (mode) {
          case 'authenticated':
            return { state: 'authenticated' as const, authenticated: true, username: 'alice', checkedAt };
          case 'unauthenticated':
            return {
              state: 'unauthenticated' as const,
              authenticated: false,
              checkedAt,
              reason: 'LeetCode reports the session is signed out.',
            };
          case 'expired':
            return { state: 'expired' as const, authenticated: false, checkedAt, reason: 'Expired' };
          case 'cloudflare':
            return {
              state: 'unavailable' as const,
              authenticated: false,
              checkedAt,
              reason: 'LeetCode returned an HTML or anti-bot challenge response.',
            };
          case 'graphql':
            return {
              state: 'unverified' as const,
              authenticated: false,
              checkedAt,
              reason: 'LeetCode GraphQL returned errors during session validation.',
            };
        }
      },
    };

    const createAuthService = () =>
      new LeetCodeAuthService({ credentialStore: store, validator: customValidator });

    // Missing creds -> unauthenticated + exitCode 1 under --validate
    const missing = await invokeCli(['auth', 'status', '--validate', '--json'], {
      auth: { createAuthService },
    });
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.stdout).state).toBe('unauthenticated');

    store.entries.set(
      DEFAULT_LEETCODE_ACCOUNT,
      JSON.stringify({ leetcodeSession: PREV_SESSION, csrfToken: PREV_CSRF }),
    );

    const ok = await invokeCli(['auth', 'status', '--validate', '--json'], {
      auth: { createAuthService },
    });
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({
      state: 'authenticated',
      authenticated: true,
      username: 'alice',
    });
    assertNoSecrets(ok);

    for (const failMode of ['unauthenticated', 'expired', 'cloudflare', 'graphql'] as const) {
      mode = failMode;
      const res = await invokeCli(['auth', 'status', '--validate', '--json'], {
        auth: { createAuthService },
      });
      expect(res.exitCode).toBe(1);
      assertNoSecrets(res);
    }
  });

  it('logs in interactively with masked prompts, opens browser, validates before storing, and prints no secrets', async () => {
    const store = new FakeCredentialStore();
    const openedUrls: string[] = [];
    const promptMessages: string[] = [];
    const answers = [`  ${NEW_SESSION}  `, `  ${NEW_CSRF}  `];

    const createAuthService = () =>
      new LeetCodeAuthService({
        credentialStore: store,
        validator: new LeetCodeSessionValidator({
          now: () => new Date('2026-12-12T06:15:00.000Z'),
          fetch: async () =>
            new Response(
              JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'bob_coder' } } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        }),
      });

    const out = await invokeCli(['auth', 'login'], {
      auth: {
        createAuthService,
        openBrowser: async (url) => {
          openedUrls.push(url);
          return true;
        },
        prompt: {
          isInteractive: () => true,
          promptSecret: async (msg) => {
            promptMessages.push(msg);
            return answers.shift() ?? '';
          },
        },
      },
    });

    expect(out.exitCode).toBe(0);
    expect(openedUrls).toEqual([LEETCODE_LOGIN_URL]);
    expect(promptMessages).toEqual([
      'LEETCODE_SESSION cookie value:',
      'csrftoken cookie value:',
    ]);
    expect(out.stdout).toContain('Authenticated as bob_coder');
    assertNoSecrets(out);

    const saved = JSON.parse(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)!);
    expect(saved).toMatchObject({
      leetcodeSession: NEW_SESSION,
      csrfToken: NEW_CSRF,
      username: 'bob_coder',
      validatedAt: '2026-12-12T06:15:00.000Z',
    });
  });

  it('supports --no-browser and continues cleanly when browser launch fails', async () => {
    const store = new FakeCredentialStore();
    const openBrowser = vi.fn(async () => false);
    const createAuthService = () =>
      new LeetCodeAuthService({
        credentialStore: store,
        validator: new LeetCodeSessionValidator({
          fetch: async () =>
            new Response(
              JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'cli_user' } } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        }),
      });

    const noBrowserOut = await invokeCli(['auth', 'login', '--no-browser', '--json'], {
      auth: {
        createAuthService,
        openBrowser,
        prompt: {
          isInteractive: () => true,
          promptSecret: async (msg) => (msg.includes('LEETCODE_SESSION') ? NEW_SESSION : NEW_CSRF),
        },
      },
    });
    expect(noBrowserOut.exitCode).toBe(0);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(JSON.parse(noBrowserOut.stdout)).toMatchObject({
      state: 'authenticated',
      username: 'cli_user',
    });
    assertNoSecrets(noBrowserOut);

    // Browser failure falls back to printing URL and prompting
    const browserFailOut = await invokeCli(['auth', 'login'], {
      auth: {
        createAuthService,
        openBrowser,
        prompt: {
          isInteractive: () => true,
          promptSecret: async (msg) => (msg.includes('LEETCODE_SESSION') ? NEW_SESSION : NEW_CSRF),
        },
      },
    });
    expect(browserFailOut.exitCode).toBe(0);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(browserFailOut.stderr).toContain(LEETCODE_LOGIN_URL);
    assertNoSecrets(browserFailOut);
  });

  it('preserves existing credentials when candidate is invalid or network/Cloudflare fails', async () => {
    const store = new FakeCredentialStore();
    const initialRaw = JSON.stringify({
      leetcodeSession: PREV_SESSION,
      csrfToken: PREV_CSRF,
      username: 'previous_user',
    });
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, initialRaw);

    let scenario: 'signed_out' | 'cloudflare' | 'network' = 'signed_out';
    const createAuthService = () =>
      new LeetCodeAuthService({
        credentialStore: store,
        validator: new LeetCodeSessionValidator({
          fetch: async () => {
            if (scenario === 'signed_out') {
              return new Response(
                JSON.stringify({ data: { userStatus: { isSignedIn: false, username: '' } } }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            if (scenario === 'cloudflare') {
              return new Response('<!DOCTYPE html><html>Just a moment...</html>', {
                status: 403,
                headers: { 'content-type': 'text/html' },
              });
            }
            throw new Error(`network failure ${NEW_SESSION}`);
          },
        }),
      });

    const prompt = {
      isInteractive: () => true,
      promptSecret: async (msg: string) => (msg.includes('LEETCODE_SESSION') ? NEW_SESSION : NEW_CSRF),
    };

    const invalidRes = await invokeCli(['auth', 'login', '--no-browser'], {
      auth: { createAuthService, prompt },
    });
    expect(invalidRes.exitCode).toBe(1);
    expect(invalidRes.stderr).toContain('AUTH_INVALID_CREDENTIALS');
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);
    assertNoSecrets(invalidRes);

    scenario = 'cloudflare';
    const cfRes = await invokeCli(['auth', 'login', '--no-browser'], {
      auth: { createAuthService, prompt },
    });
    expect(cfRes.exitCode).toBe(1);
    expect(cfRes.stderr).toContain('AUTH_VALIDATION_FAILED');
    expect(cfRes.stderr).not.toContain('AUTH_INVALID_CREDENTIALS');
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);
    assertNoSecrets(cfRes);

    scenario = 'network';
    const netRes = await invokeCli(['auth', 'login', '--no-browser'], {
      auth: { createAuthService, prompt },
    });
    expect(netRes.exitCode).toBe(1);
    expect(netRes.stderr).toContain('AUTH_VALIDATION_FAILED');
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);
    assertNoSecrets(netRes);
  });

  it('rejects non-interactive login before opening browser or prompting', async () => {
    const createAuthService = vi.fn();
    const openBrowser = vi.fn();
    const promptSecret = vi.fn();

    const out = await invokeCli(['auth', 'login'], {
      auth: {
        createAuthService,
        openBrowser,
        prompt: { isInteractive: () => false, promptSecret },
      },
    });

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('NON_INTERACTIVE_TERMINAL');
    expect(createAuthService).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
    expect(promptSecret).not.toHaveBeenCalled();
  });

  it('rejects login when keyring is unavailable or storage write fails without plaintext fallback', async () => {
    const dir = await makeTempDir();
    const originalCwd = process.cwd();
    process.chdir(dir);

    try {
      const store = new FakeCredentialStore();
      store.available = false;
      const openBrowser = vi.fn();
      const promptSecret = vi.fn(async (msg: string) =>
        msg.includes('LEETCODE_SESSION') ? NEW_SESSION : NEW_CSRF,
      );

      const createAuthService = () =>
        new LeetCodeAuthService({
          credentialStore: store,
          validator: new LeetCodeSessionValidator({
            fetch: async () =>
              new Response(
                JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'alice' } } }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
          }),
        });

      const unavailableOut = await invokeCli(['auth', 'login'], {
        auth: {
          createAuthService,
          openBrowser,
          prompt: { isInteractive: () => true, promptSecret },
        },
      });
      expect(unavailableOut.exitCode).toBe(1);
      expect(unavailableOut.stderr).toContain('KEYCHAIN_UNAVAILABLE');
      expect(openBrowser).not.toHaveBeenCalled();
      expect(promptSecret).not.toHaveBeenCalled();
      await expect(readdir(dir)).resolves.toEqual([]);

      store.available = true;
      store.writeError = new KeychainUnavailableError('write');
      const writeFailOut = await invokeCli(['auth', 'login', '--no-browser'], {
        auth: {
          createAuthService,
          openBrowser,
          prompt: { isInteractive: () => true, promptSecret },
        },
      });
      expect(writeFailOut.exitCode).toBe(1);
      expect(writeFailOut.stderr).toContain('KEYCHAIN_UNAVAILABLE');
      assertNoSecrets(writeFailOut);
      await expect(readdir(dir)).resolves.toEqual([]);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('logs out idempotently, explains browser session is unchanged, and handles keyring errors', async () => {
    const store = new FakeCredentialStore();
    store.entries.set(
      DEFAULT_LEETCODE_ACCOUNT,
      JSON.stringify({ leetcodeSession: PREV_SESSION, csrfToken: PREV_CSRF }),
    );
    const createAuthService = () => new LeetCodeAuthService({ credentialStore: store });

    const firstOut = await invokeCli(['auth', 'logout'], { auth: { createAuthService } });
    expect(firstOut.exitCode).toBe(0);
    expect(firstOut.stdout).toContain('Removed locally stored LeetCode credentials');
    expect(firstOut.stdout).toContain('browser session remains unchanged');
    expect(store.entries.has(DEFAULT_LEETCODE_ACCOUNT)).toBe(false);
    assertNoSecrets(firstOut);

    const secondOut = await invokeCli(['auth', 'logout', '--json'], {
      auth: { createAuthService },
    });
    expect(secondOut.exitCode).toBe(0);
    expect(JSON.parse(secondOut.stdout)).toEqual({
      providerId: 'leetcode',
      cleared: false,
      localOnly: true,
      message:
        'No locally stored LeetCode credentials were found. Your LeetCode browser session remains unchanged.',
    });

    store.deleteError = new KeychainUnavailableError('delete');
    const errOut = await invokeCli(['auth', 'logout'], { auth: { createAuthService } });
    expect(errOut.exitCode).toBe(1);
    expect(errOut.stderr).toContain('KEYCHAIN_UNAVAILABLE');
  });

  it('stops before prompting for csrftoken when LEETCODE_SESSION is empty or invalid', async () => {
    const store = new FakeCredentialStore();
    const fetchMock = vi.fn<FetchLike>();
    const createAuthService = () =>
      new LeetCodeAuthService({
        credentialStore: store,
        validator: new LeetCodeSessionValidator({ fetch: fetchMock }),
      });

    for (const badSession of ['', '   ', `bad;${NEW_SESSION}`]) {
      const promptSecret = vi.fn(async () => badSession);
      const out = await invokeCli(['auth', 'login', '--no-browser'], {
        auth: {
          createAuthService,
          prompt: { isInteractive: () => true, promptSecret },
        },
      });

      expect(out.exitCode).toBe(1);
      expect(out.stderr).toContain('AUTH_INVALID_CREDENTIALS');
      expect(promptSecret).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.entries.size).toBe(0);
      assertNoSecrets(out);
    }
  });

  it('rejects invalid csrftoken without calling loginWithCredentials and without leaking either token', async () => {
    const store = new FakeCredentialStore();
    const fetchMock = vi.fn<FetchLike>();
    const badCsrf = `bad;${NEW_CSRF}`;
    const service = new LeetCodeAuthService({
      credentialStore: store,
      validator: new LeetCodeSessionValidator({ fetch: fetchMock }),
    });
    const loginSpy = vi.spyOn(service, 'loginWithCredentials');

    const promptSecret = vi.fn(async (msg: string) =>
      msg.includes('LEETCODE_SESSION') ? NEW_SESSION : badCsrf,
    );

    const out = await invokeCli(['auth', 'login', '--no-browser'], {
      auth: {
        createAuthService: () => service,
        prompt: { isInteractive: () => true, promptSecret },
      },
    });

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('AUTH_INVALID_CREDENTIALS');
    expect(promptSecret).toHaveBeenCalledTimes(2);
    expect(loginSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.entries.size).toBe(0);
    assertNoSecrets(out);
    expect(out.stderr).not.toContain(badCsrf);
  });

  it('preserves existing credentials and exits cleanly when prompt is aborted with Ctrl+C', async () => {
    const store = new FakeCredentialStore();
    const initialRaw = JSON.stringify({
      leetcodeSession: PREV_SESSION,
      csrfToken: PREV_CSRF,
      username: 'existing_user',
    });
    store.entries.set(DEFAULT_LEETCODE_ACCOUNT, initialRaw);

    const exitPromptErr = new Error('User force closed the prompt with SIGINT');
    exitPromptErr.name = 'ExitPromptError';

    const out = await invokeCli(['auth', 'login', '--no-browser'], {
      auth: {
        createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
        prompt: {
          isInteractive: () => true,
          promptSecret: async () => {
            throw exitPromptErr;
          },
        },
      },
    });

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('User force closed the prompt');
    expect(store.entries.get(DEFAULT_LEETCODE_ACCOUNT)).toBe(initialRaw);
    assertNoSecrets(out);
  });

  it('keeps stdout strictly JSON on successful and failed auth login --json paths', async () => {
    const store = new FakeCredentialStore();
    let mode: 'ok' | 'signed_out' | 'network' = 'ok';
    const createAuthService = () =>
      new LeetCodeAuthService({
        credentialStore: store,
        validator: new LeetCodeSessionValidator({
          now: () => new Date('2026-12-12T07:00:00.000Z'),
          fetch: async () => {
            if (mode === 'ok') {
              return new Response(
                JSON.stringify({ data: { userStatus: { isSignedIn: true, username: 'json_user' } } }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            if (mode === 'signed_out') {
              return new Response(
                JSON.stringify({ data: { userStatus: { isSignedIn: false, username: '' } } }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            throw new Error(`network down ${NEW_SESSION}`);
          },
        }),
      });

    const prompt = {
      isInteractive: () => true,
      promptSecret: async (msg: string) => (msg.includes('LEETCODE_SESSION') ? NEW_SESSION : NEW_CSRF),
    };

    // Success with browser fallback warning routed to stderr, stdout remains valid JSON only
    const okOut = await invokeCli(['auth', 'login', '--json'], {
      auth: {
        createAuthService,
        openBrowser: async () => false,
        prompt,
      },
    });
    expect(okOut.exitCode).toBe(0);
    expect(JSON.parse(okOut.stdout)).toEqual({
      providerId: 'leetcode',
      state: 'authenticated',
      authenticated: true,
      username: 'json_user',
      checkedAt: '2026-12-12T07:00:00.000Z',
    });
    expect(okOut.stderr).toContain(LEETCODE_LOGIN_URL);
    assertNoSecrets(okOut);

    // Failed JSON login paths emit nothing to stdout and write sanitized error to stderr
    for (const failMode of ['signed_out', 'network'] as const) {
      mode = failMode;
      const failOut = await invokeCli(['auth', 'login', '--no-browser', '--json'], {
        auth: { createAuthService, prompt },
      });
      expect(failOut.exitCode).toBe(1);
      expect(failOut.stdout).toBe('');
      expect(failOut.stderr).toContain(
        failMode === 'signed_out' ? 'AUTH_INVALID_CREDENTIALS' : 'AUTH_VALIDATION_FAILED',
      );
      assertNoSecrets(failOut);
    }

    store.available = false;
    const keyringOut = await invokeCli(['auth', 'login', '--no-browser', '--json'], {
      auth: { createAuthService, prompt },
    });
    expect(keyringOut.exitCode).toBe(1);
    expect(keyringOut.stdout).toBe('');
    expect(keyringOut.stderr).toContain('KEYCHAIN_UNAVAILABLE');
  });

  it('exercises default Inquirer password prompt wiring configured to write UI to stderr', async () => {
    vi.resetModules();
    const passwordCalls: Array<{ readonly config: unknown; readonly context: unknown }> = [];
    const passwordMock = vi.fn(async (config: unknown, context: unknown) => {
      passwordCalls.push({ config, context });
      const msg = (config as { message: string }).message;
      return msg.includes('LEETCODE_SESSION') ? NEW_SESSION : NEW_CSRF;
    });

    vi.doMock('@inquirer/prompts', () => ({
      password: passwordMock,
      confirm: vi.fn(),
      input: vi.fn(),
      select: vi.fn(),
    }));
    vi.doMock('../../src/cli/prompts/confirm.js', () => ({
      isInteractiveTerminal: () => true,
      confirmExplicitly: vi.fn(),
    }));

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      stdoutLines.push(parts.map(String).join(' '));
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      stderrLines.push(parts.map(String).join(' '));
    });

    try {
      const [{ runCli: isolatedRunCli }, { LeetCodeAuthService: IsolatedAuthService }, { LeetCodeSessionValidator: IsolatedValidator }] =
        await Promise.all([
          import('../../src/cli/index.js'),
          import('../../src/auth/leetcode-auth-service.js'),
          import('../../src/providers/leetcode/leetcode-session-validator.js'),
        ]);

      const store = new FakeCredentialStore();
      await isolatedRunCli(['node', 'leetx', 'auth', 'login', '--no-browser', '--json'], {
        auth: {
          createAuthService: () =>
            new IsolatedAuthService({
              credentialStore: store,
              validator: new IsolatedValidator({
                now: () => new Date('2026-12-12T07:10:00.000Z'),
                fetch: async () =>
                  new Response(
                    JSON.stringify({
                      data: { userStatus: { isSignedIn: true, username: 'default_prompt_user' } },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                  ),
              }),
            }),
        },
      });

      expect(passwordCalls).toEqual([
        {
          config: { message: 'LEETCODE_SESSION cookie value:', mask: '*' },
          context: { output: process.stderr },
        },
        {
          config: { message: 'csrftoken cookie value:', mask: '*' },
          context: { output: process.stderr },
        },
      ]);
      expect(stderrLines).toEqual([]);
      expect(JSON.parse(stdoutLines.join('\n'))).toEqual({
        providerId: 'leetcode',
        state: 'authenticated',
        authenticated: true,
        username: 'default_prompt_user',
        checkedAt: '2026-12-12T07:10:00.000Z',
      });
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      vi.doUnmock('@inquirer/prompts');
      vi.doUnmock('../../src/cli/prompts/confirm.js');
      vi.resetModules();
    }
  });
});
