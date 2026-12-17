import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialStore } from '../../src/auth/credential-store.interface.js';
import { LeetCodeAuthService } from '../../src/auth/leetcode-auth-service.js';
import { DEFAULT_LEETCODE_ACCOUNT } from '../../src/auth/os-credential-store.js';
import { createProgram, runCli, type CliDependencies } from '../../src/cli/index.js';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  InvalidIdentifierError,
  KeychainUnavailableError,
  ProviderCapabilityError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSchemaError,
  SessionExpiredError,
} from '../../src/core/errors.js';
import type { FetchLike } from '../../src/providers/leetcode/leetcode-graphql-client.js';
import { ProviderRegistry } from '../../src/providers/provider-registry.js';
import type {
  ProblemDetail,
  ProblemProvider,
  RemoteSubmissionStatus,
  SubmissionOutcome,
  SubmissionProvider,
} from '../../src/providers/provider.interface.js';

const SECRET_SESSION = 'SUBMISSION_STATUS_SESSION_SECRET_999';
const SECRET_CSRF = 'SUBMISSION_STATUS_CSRF_SECRET_111';

class FakeCredentialStore implements CredentialStore {
  readonly entries = new Map<string, string>();
  available = true;

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async get(account: string): Promise<string | null> {
    return this.entries.get(account) ?? null;
  }

  async set(account: string, secret: string): Promise<void> {
    this.entries.set(account, secret);
  }

  async delete(account: string): Promise<boolean> {
    return this.entries.delete(account);
  }
}

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'leetx-submission-cli-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createProblemStub(
  id: string,
  options: {
    readonly submission?: boolean;
    readonly submissionStatus?: boolean;
  } = {},
): ProblemProvider {
  return {
    id,
    displayName: id,
    capabilities: {
      remoteSearch: false,
      dailyChallenge: false,
      authentication: false,
      submission: options.submission ?? false,
      submissionStatus: options.submissionStatus ?? false,
    },
    async searchProblems() {
      return [];
    },
    async getProblem(): Promise<ProblemDetail> {
      throw new Error('Not used in submission status tests');
    },
  };
}

function registerSubmissionBundle(
  registry: ProviderRegistry,
  id: string,
  options: {
    readonly submission?: boolean;
    readonly submissionStatus?: boolean;
    readonly getSubmissionStatus?: SubmissionProvider['getSubmissionStatus'];
    readonly omitStatusMethod?: boolean;
  } = {},
): void {
  const hasSubmission = options.submission ?? true;
  const problem = createProblemStub(id, {
    submission: hasSubmission,
    submissionStatus: options.submissionStatus ?? hasSubmission,
  });

  if (!hasSubmission) {
    registry.register({ problem });
    return;
  }

  const submission: SubmissionProvider = {
    async submitSolution() {
      return {
        providerId: id,
        submissionId: '1',
        status: 'pending',
      };
    },
    ...(options.omitStatusMethod
      ? {}
      : {
          getSubmissionStatus:
            options.getSubmissionStatus ??
            (async ({ submissionId }) => ({
              submissionId,
              status: 'accepted',
            })),
        }),
  };

  registry.register({ problem, submission });
}

async function invokeCli(
  args: readonly string[],
  deps: CliDependencies = {},
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;

  const logSpy = vi
    .spyOn(console, 'log')
    .mockImplementation((...parts: unknown[]) => {
      stdoutLines.push(parts.map(String).join(' '));
    });
  const errSpy = vi
    .spyOn(console, 'error')
    .mockImplementation((...parts: unknown[]) => {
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

describe('leetx submission status CLI (unit)', () => {
  it('registers the submission status command and options in help output', () => {
    const program = createProgram();
    const submissionCmd = program.commands.find(
      (cmd) => cmd.name() === 'submission',
    );
    expect(submissionCmd).toBeDefined();

    const statusCmd = submissionCmd?.commands.find(
      (cmd) => cmd.name() === 'status',
    );
    expect(statusCmd).toBeDefined();

    const helpText = statusCmd?.helpInformation() ?? '';
    expect(helpText).toContain('status [options] <submission-id>');
    expect(helpText).toContain('-p, --provider <provider>');
    expect(helpText).toContain('--json');
  });

  it('displays accepted status and complete metrics in human-readable output', async () => {
    const getSubmissionStatus = vi.fn<
      NonNullable<SubmissionProvider['getSubmissionStatus']>
    >(async () => ({
      submissionId: '2107390108',
      status: 'accepted',
      runtimeMs: 45,
      memoryKb: 47032,
      passedTestcases: 65,
      totalTestcases: 65,
      checkedAt: '2026-12-17T10:00:00.000Z',
    }));

    const registry = new ProviderRegistry();
    registerSubmissionBundle(registry, 'leetcode', { getSubmissionStatus });

    const res = await invokeCli(['submission', 'status', '2107390108'], {
      submission: {
        createProviderRegistry: () => registry,
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe('');
    expect(getSubmissionStatus).toHaveBeenCalledTimes(1);
    expect(getSubmissionStatus).toHaveBeenCalledWith({
      submissionId: '2107390108',
    });
    expect(res.stdout).toContain('LeetX Submission Status');
    expect(res.stdout).toContain('Provider:       leetcode');
    expect(res.stdout).toContain('Submission ID:  2107390108');
    expect(res.stdout).toContain('Verdict:        Accepted');
    expect(res.stdout).toContain('Runtime:        45 ms');
    expect(res.stdout).toContain('Memory:         47032 KB');
    expect(res.stdout).toContain('Testcases:      65 / 65');
  });

  it.each<{ status: RemoteSubmissionStatus; label: string }>([
    { status: 'pending', label: 'Pending' },
    { status: 'processing', label: 'Processing' },
    { status: 'accepted', label: 'Accepted' },
    { status: 'wrong_answer', label: 'Wrong Answer' },
    { status: 'time_limit_exceeded', label: 'Time Limit Exceeded' },
    { status: 'memory_limit_exceeded', label: 'Memory Limit Exceeded' },
    { status: 'runtime_error', label: 'Runtime Error' },
    { status: 'compile_error', label: 'Compile Error' },
    { status: 'internal_error', label: 'Internal Error' },
    { status: 'unknown', label: 'Unknown' },
  ])(
    'maps normalized status "$status" to "$label" without inferring Accepted from metrics',
    async ({ status, label }) => {
      const registry = new ProviderRegistry();
      registerSubmissionBundle(registry, 'leetcode', {
        getSubmissionStatus: async ({ submissionId }) => ({
          submissionId,
          status,
          runtimeMs: 12,
          memoryKb: 1024,
          passedTestcases: 10,
          totalTestcases: 10,
        }),
      });

      const res = await invokeCli(['submission', 'status', '9001'], {
        submission: {
          createProviderRegistry: () => registry,
        },
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain(`Verdict:        ${label}`);
      if (status !== 'accepted') {
        expect(res.stdout).not.toContain('Accepted');
      }
    },
  );

  it('omits unavailable optional fields in human-readable and JSON output', async () => {
    const registry = new ProviderRegistry();
    registerSubmissionBundle(registry, 'leetcode', {
      getSubmissionStatus: async ({ submissionId }) => ({
        submissionId,
        status: 'pending',
      }),
    });

    const humanRes = await invokeCli(['submission', 'status', '777'], {
      submission: { createProviderRegistry: () => registry },
    });

    expect(humanRes.exitCode).toBe(0);
    expect(humanRes.stdout).toContain('Verdict:        Pending');
    expect(humanRes.stdout).not.toContain('Runtime:');
    expect(humanRes.stdout).not.toContain('Memory:');
    expect(humanRes.stdout).not.toContain('Testcases:');

    const jsonRes = await invokeCli(['submission', 'status', '777', '--json'], {
      submission: { createProviderRegistry: () => registry },
    });

    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stderr).toBe('');
    const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
    expect(parsed).toEqual({
      providerId: 'leetcode',
      submissionId: '777',
      status: 'pending',
    });
    expect('runtimeMs' in parsed).toBe(false);
    expect('memoryKb' in parsed).toBe(false);
    expect('passedTestcases' in parsed).toBe(false);
    expect('totalTestcases' in parsed).toBe(false);
    expect('checkedAt' in parsed).toBe(false);
  });

  it('outputs normalized JSON including available optional fields and omitting detail/rawStatus', async () => {
    const registry = new ProviderRegistry();
    registerSubmissionBundle(registry, 'leetcode', {
      getSubmissionStatus: async () => ({
        submissionId: '2107390108',
        status: 'wrong_answer',
        runtimeMs: 18,
        memoryKb: 42100,
        passedTestcases: 40,
        totalTestcases: 65,
        checkedAt: '2026-12-17T11:30:00.000Z',
        detail: `RAW_PROVIDER_DETAIL ${SECRET_SESSION}`,
        rawStatus: 'Wrong Answer RAW',
      }),
    });

    const res = await invokeCli(
      ['submission', 'status', '2107390108', '--json'],
      {
        submission: { createProviderRegistry: () => registry },
      },
    );

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(parsed).toEqual({
      providerId: 'leetcode',
      submissionId: '2107390108',
      status: 'wrong_answer',
      runtimeMs: 18,
      memoryKb: 42100,
      passedTestcases: 40,
      totalTestcases: 65,
      checkedAt: '2026-12-17T11:30:00.000Z',
    });
    expect(res.stdout).not.toContain(SECRET_SESSION);
    expect(res.stdout).not.toContain('RAW_PROVIDER_DETAIL');
    expect(res.stdout).not.toContain('rawStatus');
  });

  it('defaults to leetcode and supports explicit normalized --provider override', async () => {
    const leetcodeLookup = vi.fn<
      NonNullable<SubmissionProvider['getSubmissionStatus']>
    >(async ({ submissionId }) => ({
      submissionId,
      status: 'processing',
    }));
    const customLookup = vi.fn<
      NonNullable<SubmissionProvider['getSubmissionStatus']>
    >(async ({ submissionId }) => ({
      submissionId,
      status: 'accepted',
    }));

    const registry = new ProviderRegistry();
    registerSubmissionBundle(registry, 'local', { submission: false });
    registerSubmissionBundle(registry, 'leetcode', {
      getSubmissionStatus: leetcodeLookup,
    });
    registerSubmissionBundle(registry, 'codeforces', {
      getSubmissionStatus: customLookup,
    });

    const defaultRes = await invokeCli(['submission', 'status', '101'], {
      submission: { createProviderRegistry: () => registry },
    });
    expect(defaultRes.exitCode).toBe(0);
    expect(defaultRes.stdout).toContain('Provider:       leetcode');
    expect(leetcodeLookup).toHaveBeenCalledTimes(1);
    expect(customLookup).not.toHaveBeenCalled();

    const explicitRes = await invokeCli(
      ['submission', 'status', 'sub-cf-42', '--provider', '  CodeForces  '],
      {
        submission: { createProviderRegistry: () => registry },
      },
    );
    expect(explicitRes.exitCode).toBe(0);
    expect(explicitRes.stdout).toContain('Provider:       codeforces');
    expect(explicitRes.stdout).toContain('Submission ID:  sub-cf-42');
    expect(customLookup).toHaveBeenCalledTimes(1);
    expect(customLookup).toHaveBeenCalledWith({ submissionId: 'sub-cf-42' });
  });

  it('rejects unknown provider, local provider, and missing status capability/method', async () => {
    const brokenSubmissionProvider: SubmissionProvider = {
      async submitSolution() {
        return {
          providerId: 'broken-method',
          submissionId: '1',
          status: 'pending',
        };
      },
    };
    const mockedCapabilitiesRegistry = {
      getCapabilities: vi.fn(() => ({
        remoteSearch: false,
        dailyChallenge: false,
        authentication: false,
        submission: true,
        submissionStatus: true,
      })),
      getSubmissionProvider: vi.fn(() => brokenSubmissionProvider),
    } as unknown as ProviderRegistry;

    const registry = new ProviderRegistry();
    registerSubmissionBundle(registry, 'local', { submission: false });
    registerSubmissionBundle(registry, 'no-status-cap', {
      submission: true,
      submissionStatus: false,
      omitStatusMethod: true,
    });

    // Unknown provider
    const unknownRes = await invokeCli(
      ['submission', 'status', '123', '--provider', 'unknown-judge'],
      { submission: { createProviderRegistry: () => registry } },
    );
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain('PROVIDER_NOT_FOUND');

    // Local provider (unsupported submission capability)
    const localRes = await invokeCli(
      ['submission', 'status', '123', '--provider', 'local'],
      { submission: { createProviderRegistry: () => registry } },
    );
    expect(localRes.exitCode).toBe(1);
    expect(localRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');

    // Missing submissionStatus capability
    const noCapRes = await invokeCli(
      ['submission', 'status', '123', '--provider', 'no-status-cap'],
      { submission: { createProviderRegistry: () => registry } },
    );
    expect(noCapRes.exitCode).toBe(1);
    expect(noCapRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');

    // Capabilities claims true but getSubmissionStatus method missing
    const noMethodRes = await invokeCli(
      ['submission', 'status', '123', '--provider', 'broken-method'],
      { submission: { createProviderRegistry: () => mockedCapabilitiesRegistry } },
    );
    expect(noMethodRes.exitCode).toBe(1);
    expect(noMethodRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
  });

  it.each([
    { label: 'empty string', rawId: '' },
    { label: 'whitespace-only', rawId: '   \t ' },
    { label: 'leading space', rawId: ' 12345' },
    { label: 'trailing space', rawId: '12345 ' },
    { label: 'newline control char', rawId: '123\n456' },
    { label: 'carriage return control char', rawId: '123\r456' },
    { label: 'tab control char', rawId: '123\t456' },
    { label: 'ANSI escape sequence', rawId: '\x1b[31m12345' },
    { label: 'null byte', rawId: '123\x00456' },
    { label: 'overlong (129 chars)', rawId: 'x'.repeat(129) },
  ])(
    'rejects invalid submission ID ($label) without invoking provider or leaking input',
    async ({ rawId }) => {
      const getSubmissionStatus = vi.fn();
      const registry = new ProviderRegistry();
      registerSubmissionBundle(registry, 'leetcode', { getSubmissionStatus });

      const res = await invokeCli(['submission', 'status', rawId], {
        submission: { createProviderRegistry: () => registry },
      });

      expect(res.exitCode).toBe(1);
      expect(getSubmissionStatus).not.toHaveBeenCalled();
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('INVALID_IDENTIFIER');
      if (rawId.length > 0 && rawId.trim().length > 0) {
        expect(res.stderr).not.toContain(rawId);
      }
      expect(res.stderr).not.toContain('\x1b');
      expect(res.stderr).not.toContain('\x00');
    },
  );

  it.each([
    {
      name: 'SessionExpiredError',
      error: new SessionExpiredError(`spoofed-provider secret=${SECRET_SESSION}`),
      expectedCode: 'AUTH_SESSION_EXPIRED',
    },
    {
      name: 'AuthenticationRequiredError',
      error: new AuthenticationRequiredError(`spoofed-provider secret=${SECRET_SESSION}`),
      expectedCode: 'AUTH_REQUIRED',
    },
    {
      name: 'InvalidCredentialsError',
      error: new InvalidCredentialsError(`spoofed-provider secret=${SECRET_CSRF}`),
      expectedCode: 'AUTH_INVALID_CREDENTIALS',
    },
    {
      name: 'KeychainUnavailableError',
      error: new KeychainUnavailableError('read', `secret=${SECRET_SESSION}`),
      expectedCode: 'KEYCHAIN_UNAVAILABLE',
    },
    {
      name: 'RemoteChallengeError',
      error: new RemoteChallengeError('spoofed-provider', `secret=${SECRET_CSRF}`, 403),
      expectedCode: 'REMOTE_CHALLENGE',
    },
    {
      name: 'RemoteRateLimitError',
      error: new RemoteRateLimitError('spoofed-provider', `secret=${SECRET_SESSION}`, 429),
      expectedCode: 'REMOTE_RATE_LIMITED',
    },
    {
      name: 'RemoteProviderUnavailableError',
      error: new RemoteProviderUnavailableError('spoofed-provider', `secret=${SECRET_CSRF}`, 503),
      expectedCode: 'REMOTE_PROVIDER_UNAVAILABLE',
    },
    {
      name: 'RemoteSchemaError',
      error: new RemoteSchemaError('spoofed-provider', `raw=${SECRET_CSRF}`),
      expectedCode: 'REMOTE_SCHEMA_ERROR',
    },
    {
      name: 'InvalidIdentifierError',
      error: new InvalidIdentifierError('submission', 'bad', `secret=${SECRET_SESSION}`),
      expectedCode: 'INVALID_IDENTIFIER',
    },
    {
      name: 'ProviderCapabilityError',
      error: new ProviderCapabilityError('spoofed-provider', 'submissionStatus', `leak=${SECRET_CSRF}`),
      expectedCode: 'PROVIDER_CAPABILITY_UNSUPPORTED',
    },
    {
      name: 'Unexpected raw Error with secrets',
      error: new Error(
        `LEETCODE_SESSION=${SECRET_SESSION}; csrftoken=${SECRET_CSRF}; Cookie: a=b`,
      ),
      expectedCode: 'SUBMISSION_STATUS_FAILED',
    },
  ])(
    'sanitizes $name, uses authoritative provider, exits nonzero, and never prints unknown verdict or secrets',
    async ({ error, expectedCode }) => {
      const getSubmissionStatus = vi.fn(async () => {
        throw error;
      });
      const registry = new ProviderRegistry();
      registerSubmissionBundle(registry, 'leetcode', { getSubmissionStatus });

      const res = await invokeCli(['submission', 'status', '2107390108'], {
        submission: { createProviderRegistry: () => registry },
      });

      expect(res.exitCode).toBe(1);
      expect(getSubmissionStatus).toHaveBeenCalledTimes(1);
      expect(res.stdout).toBe('');
      expect(res.stdout).not.toContain('LeetX Submission Status');
      expect(res.stdout).not.toContain('Unknown');
      expect(res.stderr).toContain(expectedCode);
      expect(res.stderr).not.toContain('spoofed-provider');
      expect(res.stderr).not.toContain(SECRET_SESSION);
      expect(res.stderr).not.toContain(SECRET_CSRF);
    },
  );

  it('rejects malformed or unsafe provider outcome fields without falling back to unknown verdict', async () => {
    const cases: SubmissionOutcome[] = [
      {
        submissionId: '\x1b[31mbad-id',
        status: 'accepted',
      },
      {
        submissionId: ' 2107390108',
        status: 'accepted',
      },
      {
        submissionId: '2107390108',
        status: 'not_a_real_status' as RemoteSubmissionStatus,
      },
    ];

    for (const badOutcome of cases) {
      const registry = new ProviderRegistry();
      registerSubmissionBundle(registry, 'leetcode', {
        getSubmissionStatus: async () => badOutcome,
      });

      const res = await invokeCli(['submission', 'status', '2107390108'], {
        submission: { createProviderRegistry: () => registry },
      });

      expect(res.exitCode).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('REMOTE_SCHEMA_ERROR');
      expect(res.stderr).not.toContain('\x1b');
    }
  });

  it('works outside an initialized workspace and does not read or mutate workspace files', async () => {
    const emptyDir = await makeTempDir('leetx-empty-');
    const prevCwd = process.cwd();

    const store = new FakeCredentialStore();
    store.entries.set(
      DEFAULT_LEETCODE_ACCOUNT,
      JSON.stringify({
        version: 1,
        leetcodeSession: SECRET_SESSION,
        csrfToken: SECRET_CSRF,
        username: 'tester',
        validatedAt: '2026-12-12T00:00:00.000Z',
      }),
    );

    const fetchMock = vi.fn<FetchLike>(async () => {
      return new Response(
        JSON.stringify({
          data: {
            submissionDetails: {
              statusCode: 10,
              runtime: 33,
              memory: 45120000,
              totalCorrect: 50,
              totalTestcases: 50,
              lang: { name: 'java' },
              question: { questionId: '1', titleSlug: 'two-sum' },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const authService = new LeetCodeAuthService({ credentialStore: store });
    const isAuthSpy = vi.spyOn(authService, 'isAuthenticated');

    try {
      process.chdir(emptyDir);
      const res = await invokeCli(['submission', 'status', '2107390108'], {
        submission: {
          createAuthService: () => authService,
          fetch: fetchMock,
        },
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('Verdict:        Accepted');
      expect(res.stdout).toContain('Runtime:        33 ms');
      expect(res.stdout).toContain('Memory:');
      expect(res.stdout).toContain('Testcases:      50 / 50');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(isAuthSpy).not.toHaveBeenCalled();
      expect(res.stdout).not.toContain(SECRET_SESSION);
      expect(res.stdout).not.toContain(SECRET_CSRF);
      expect(await readdir(emptyDir)).toEqual([]);
    } finally {
      process.chdir(prevCwd);
    }

    // Even inside a workspace configured with defaultProvider: "local" (and unrelated local state),
    // `submission status` still defaults to leetcode and leaves workspace files untouched.
    const wsDir = await makeTempDir('leetx-ws-local-');
    const leetxDir = path.join(wsDir, '.leetx');
    await mkdir(leetxDir, { recursive: true });
    const configPath = path.join(leetxDir, 'config.json');
    const statePath = path.join(leetxDir, 'state.json');
    const originalConfig = '{"defaultProvider":"local","broken_note":"untouched"';
    const originalState = '{"activeProblemId":1,"activeApproach":"optimal"}';
    await writeFile(configPath, originalConfig, 'utf8');
    await writeFile(statePath, originalState, 'utf8');

    const registry = new ProviderRegistry();
    registerSubmissionBundle(registry, 'local', { submission: false });
    registerSubmissionBundle(registry, 'leetcode', {
      getSubmissionStatus: async ({ submissionId }) => ({
        submissionId,
        status: 'accepted',
        detail: `IGNORE_DETAIL_${SECRET_SESSION}`,
      }),
    });

    try {
      process.chdir(wsDir);
      const res = await invokeCli(['submission', 'status', 'sub_opaque-99'], {
        submission: {
          createProviderRegistry: () => registry,
        },
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('Provider:       leetcode');
      expect(res.stdout).toContain('Submission ID:  sub_opaque-99');
      expect(res.stdout).not.toContain(SECRET_SESSION);
      expect(res.stdout).not.toContain('IGNORE_DETAIL_');
      expect(await readFile(configPath, 'utf8')).toBe(originalConfig);
      expect(await readFile(statePath, 'utf8')).toBe(originalState);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('requires exact match between requested and returned submission ID without leaking mismatched ID or printing status', async () => {
    const matchingRegistry = new ProviderRegistry();
    registerSubmissionBundle(matchingRegistry, 'leetcode', {
      getSubmissionStatus: async () => ({
        submissionId: '2107390108',
        status: 'accepted',
        runtimeMs: 42,
      }),
    });

    const matchHuman = await invokeCli(['submission', 'status', '2107390108'], {
      submission: { createProviderRegistry: () => matchingRegistry },
    });
    expect(matchHuman.exitCode).toBe(0);
    expect(matchHuman.stdout).toContain('Submission ID:  2107390108');

    const matchJson = await invokeCli(
      ['submission', 'status', '2107390108', '--json'],
      {
        submission: { createProviderRegistry: () => matchingRegistry },
      },
    );
    expect(matchJson.exitCode).toBe(0);
    expect(JSON.parse(matchJson.stdout)).toMatchObject({
      providerId: 'leetcode',
      submissionId: '2107390108',
      status: 'accepted',
    });

    const mismatchedRegistry = new ProviderRegistry();
    registerSubmissionBundle(mismatchedRegistry, 'leetcode', {
      getSubmissionStatus: async () => ({
        submissionId: '9999999999',
        status: 'accepted',
        detail: `MISMATCH_DETAIL_${SECRET_SESSION}`,
      }),
    });

    for (const args of [
      ['submission', 'status', '2107390108'],
      ['submission', 'status', '2107390108', '--json'],
    ] as const) {
      const mismatchRes = await invokeCli(args, {
        submission: { createProviderRegistry: () => mismatchedRegistry },
      });

      expect(mismatchRes.exitCode).toBe(1);
      expect(mismatchRes.stdout).toBe('');
      expect(mismatchRes.stderr).toContain('REMOTE_SCHEMA_ERROR');
      expect(mismatchRes.stderr).not.toContain('9999999999');
      expect(mismatchRes.stderr).not.toContain('MISMATCH_DETAIL_');
      expect(mismatchRes.stderr).not.toContain(SECRET_SESSION);
    }
  });

  it.each([
    { label: 'ANSI escape sequence', providerId: '\x1b[31mevil-judge' },
    { label: 'C1 control character', providerId: '\x9bevil-judge' },
    { label: 'newline control char', providerId: 'evil\njudge' },
    { label: 'tab control char', providerId: 'evil\tjudge' },
    { label: 'overlong (65 chars)', providerId: 'p'.repeat(65) },
    { label: 'empty string', providerId: '' },
    { label: 'whitespace-only', providerId: '   ' },
  ])(
    'rejects unsafe provider ID ($label) from custom registry with sanitized error before output',
    async ({ providerId }) => {
      const getSubmissionStatus = vi.fn(async () => ({
        submissionId: '2107390108',
        status: 'accepted' as const,
      }));
      const registry = new ProviderRegistry();
      if (providerId.trim().length > 0) {
        registerSubmissionBundle(registry, providerId, {
          getSubmissionStatus,
        });
      }

      for (const args of [
        ['submission', 'status', '2107390108', '--provider', providerId],
        ['submission', 'status', '2107390108', '--provider', providerId, '--json'],
      ] as const) {
        const res = await invokeCli(args, {
          submission: { createProviderRegistry: () => registry },
        });

        expect(res.exitCode).toBe(1);
        expect(getSubmissionStatus).not.toHaveBeenCalled();
        expect(res.stdout).toBe('');
        expect(res.stderr).toContain('INVALID_IDENTIFIER');
        if (providerId.trim().length > 0) {
          expect(res.stderr).not.toContain(providerId);
        }
        expect(res.stderr).not.toContain('\x1b');
        expect(res.stderr).not.toContain('\x9b');
      }
    },
  );

  it('accepts a valid 64-character provider ID in a custom registry', async () => {
    const provider64 = 'a'.repeat(64);
    const registry = new ProviderRegistry();
    registerSubmissionBundle(registry, provider64, {
      getSubmissionStatus: async ({ submissionId }) => ({
        submissionId,
        status: 'accepted',
      }),
    });

    const res = await invokeCli(
      ['submission', 'status', '2107390108', '--provider', provider64],
      {
        submission: { createProviderRegistry: () => registry },
      },
    );

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain(`Provider:       ${provider64}`);
  });
});
