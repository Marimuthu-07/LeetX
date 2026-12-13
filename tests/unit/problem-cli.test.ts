import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialStore } from '../../src/auth/credential-store.interface.js';
import { LeetCodeAuthService } from '../../src/auth/leetcode-auth-service.js';
import { DEFAULT_LEETCODE_ACCOUNT } from '../../src/auth/os-credential-store.js';
import {
  NOTES_FILE_NAME,
  PROBLEM_FILE_NAME,
  README_FILE_NAME,
  REMOTE_DESCRIPTION_FILE_NAME,
} from '../../src/config/defaults.js';
import { runCli, type CliDependencies } from '../../src/cli/index.js';
import { KeychainUnavailableError } from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { createDefaultProviderRegistry } from '../../src/providers/default-registry.js';
import type { FetchLike } from '../../src/providers/leetcode/leetcode-graphql-client.js';
import { ProviderRegistry } from '../../src/providers/provider-registry.js';
import type { ProblemProvider } from '../../src/providers/provider.interface.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const SECRET_SESSION = 'CLI_SECRET_SESSION_COOKIE_XYZ';
const SECRET_CSRF = 'CLI_SECRET_CSRF_TOKEN_ABC';

const TWO_SUM_HTML = `
<p>Given an array of integers <code>nums</code> and an integer <code>target</code>, return indices of the two numbers such that they add up to <code>target</code>.</p>
<p><strong class="example">Example 1:</strong></p>
<pre>
<strong>Input:</strong> nums = [2,7,11,15], target = 9
<strong>Output:</strong> [0,1]
<strong>Explanation:</strong> Because nums[0] + nums[1] == 9, we return [0, 1].
</pre>
<p><strong class="example">Example 2:</strong></p>
<pre>
<strong>Input:</strong> nums = [3,2,4], target = 6
<strong>Output:</strong> [1,2]
</pre>
<p><strong>Constraints:</strong></p>
<ul>
  <li><code>2 &lt;= nums.length &lt;= 10^4</code></li>
</ul>
`.trim();

const TWO_SUM_METADATA = JSON.stringify({
  name: 'twoSum',
  params: [
    { name: 'nums', type: 'integer[]' },
    { name: 'target', type: 'integer' },
  ],
  return: { type: 'integer[]' },
});

const TWO_SUM_SNIPPETS = [
  { lang: 'Java', langSlug: 'java', code: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {}\n}' },
  { lang: 'Python3', langSlug: 'python3', code: 'class Solution:\n    def twoSum(self, nums: List[int], target: int) -> List[int]:' },
];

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

async function makeTempDir(prefix = 'leetx-prob-cli-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempWorkspace(defaultProvider: 'local' | 'leetcode' = 'local'): Promise<string> {
  const root = await makeTempDir();
  const storage = new JsonStorageBackend(root);
  const ws = new WorkspaceManager(root, storage);
  await ws.initWorkspace({ workspaceName: 'TestWS', defaultLanguage: 'python3' });
  if (defaultProvider !== 'local') {
    await ws.setConfigValue('defaultProvider', defaultProvider);
  }
  return root;
}

async function invokeProblemCli(
  args: readonly string[],
  deps: CliDependencies,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function seedCredentials(store: FakeCredentialStore): void {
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
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('leetx problem CLI integration (unit DI)', () => {
  it('verifies createDefaultProviderRegistry registers local (offline) and leetcode without eagerly touching keyring', () => {
    const createAuthSpy = vi.fn();
    const fetchSpy = vi.fn<FetchLike>();
    const registry = createDefaultProviderRegistry({
      fetch: fetchSpy,
      createAuthService: createAuthSpy,
    });

    expect(registry.has('local')).toBe(true);
    expect(registry.has('leetcode')).toBe(true);
    expect(registry.getProblemProvider('local').capabilities).toEqual({
      remoteSearch: false,
      dailyChallenge: false,
      authentication: false,
      submission: false,
    });
    expect(registry.getProblemProvider('leetcode').capabilities).toEqual({
      remoteSearch: true,
      dailyChallenge: true,
      authentication: true,
      submission: true,
      submissionStatus: false,
    });
    expect(createAuthSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('defaults to local provider, stays offline, and picks local problems in non-TTY mode', async () => {
    const ws = await initTempWorkspace('local');
    const fetchSpy = vi.fn<FetchLike>();
    const authFactorySpy = vi.fn();

    // Default local search fails cleanly offline without touching network or keyring
    const searchRes = await invokeProblemCli(['-w', ws, 'problem', 'search', 'two sum'], {
      problem: {
        fetch: fetchSpy,
        createAuthService: authFactorySpy,
        isInteractive: () => false,
      },
    });
    expect(searchRes.exitCode).toBe(1);
    expect(searchRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(authFactorySpy).not.toHaveBeenCalled();

    // Default local daily fails cleanly offline
    const dailyRes = await invokeProblemCli(['-w', ws, 'problem', 'daily'], {
      problem: {
        fetch: fetchSpy,
        createAuthService: authFactorySpy,
        isInteractive: () => false,
      },
    });
    expect(dailyRes.exitCode).toBe(1);
    expect(dailyRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Default local problem pick in non-TTY creates local problem #1 cleanly without prompts or network
    const pickRes = await invokeProblemCli(['-w', ws, 'problem', 'pick', '1', '--json'], {
      problem: {
        fetch: fetchSpy,
        createAuthService: authFactorySpy,
        isInteractive: () => false,
      },
    });
    expect(pickRes.exitCode).toBe(0);
    const parsed = JSON.parse(pickRes.stdout) as {
      provider: string;
      created: boolean;
      workspaceId: number;
      problem: { id: number; title: string; source: { provider: string } };
    };
    expect(parsed.provider).toBe('local');
    expect(parsed.created).toBe(true);
    expect(parsed.workspaceId).toBe(1);
    expect(parsed.problem.title).toBe('Problem 1');
    expect(parsed.problem.source.provider).toBe('local');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(authFactorySpy).not.toHaveBeenCalled();
  });

  it('respects provider precedence: explicit --provider > defaultProvider > local', async () => {
    const wsWithLeetCodeDefault = await initTempWorkspace('leetcode');
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      if (body.query.includes('problemsetQuestionList')) {
        return jsonResponse({
          data: {
            problemsetQuestionList: {
              total: 1,
              questions: [
                {
                  questionId: '1',
                  questionFrontendId: '1',
                  title: 'Two Sum',
                  titleSlug: 'two-sum',
                  difficulty: 'Easy',
                  isPaidOnly: false,
                  topicTags: [{ name: 'Array', slug: 'array' }],
                },
              ],
            },
          },
        });
      }
      throw new Error('Unexpected fetch');
    });

    // 1. Workspace defaultProvider=leetcode activates remote search without --provider
    const fromConfig = await invokeProblemCli(
      ['-w', wsWithLeetCodeDefault, 'problem', 'search', 'two sum', '--json'],
      { problem: { fetch: fetchMock, isInteractive: () => false } },
    );
    expect(fromConfig.exitCode).toBe(0);
    expect((JSON.parse(fromConfig.stdout) as { provider: string }).provider).toBe('leetcode');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Explicit --provider local overrides workspace defaultProvider=leetcode and remains offline
    fetchMock.mockClear();
    const overrideLocalSearch = await invokeProblemCli(
      ['-w', wsWithLeetCodeDefault, 'problem', 'search', 'two sum', '--provider', 'local'],
      { problem: { fetch: fetchMock, isInteractive: () => false } },
    );
    expect(overrideLocalSearch.exitCode).toBe(1);
    expect(overrideLocalSearch.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(fetchMock).not.toHaveBeenCalled();

    const overrideLocalPick = await invokeProblemCli(
      ['-w', wsWithLeetCodeDefault, 'problem', 'pick', '5', '--provider', 'local', '--json'],
      { problem: { fetch: fetchMock, isInteractive: () => false } },
    );
    expect(overrideLocalPick.exitCode).toBe(0);
    expect((JSON.parse(overrideLocalPick.stdout) as { provider: string }).provider).toBe('local');
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. No fallback from leetcode to local when picking a numeric ID under defaultProvider=leetcode
    const noFallbackRes = await invokeProblemCli(
      ['-w', wsWithLeetCodeDefault, 'problem', 'pick', '5'],
      { problem: { fetch: fetchMock, isInteractive: () => false } },
    );
    expect(noFallbackRes.exitCode).toBe(1);
    expect(noFallbackRes.stderr).toContain('INVALID_IDENTIFIER');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('searches LeetCode without creating workspace files, displays formatted output/empty state, and surfaces transport errors', async () => {
    const emptyNonWorkspace = await makeTempDir('leetx-no-ws-');
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        variables?: {
          limit?: number;
          filters?: { searchKeywords?: string; difficulty?: string; tags?: string[] };
        };
      };
      if (body.variables?.filters?.searchKeywords === 'empty') {
        return jsonResponse({ data: { problemsetQuestionList: { total: 0, questions: [] } } });
      }
      if (body.variables?.filters?.searchKeywords === 'ratelimit') {
        return new Response('Too Many Requests', { status: 429 });
      }
      if (body.variables?.filters?.searchKeywords === 'badschema') {
        return jsonResponse({ data: { wrongKey: true } });
      }
      expect(body.variables?.filters?.difficulty).toBe('EASY');
      expect(body.variables?.filters?.tags).toEqual(['array', 'hash-table']);
      expect(body.variables?.limit).toBe(5);
      return jsonResponse({
        data: {
          problemsetQuestionList: {
            total: 2,
            questions: [
              {
                questionId: '1',
                questionFrontendId: '1',
                title: 'Two Sum',
                titleSlug: 'two-sum',
                difficulty: 'Easy',
                isPaidOnly: false,
                topicTags: [{ name: 'Array', slug: 'array' }],
              },
              {
                questionId: '170',
                questionFrontendId: '170',
                title: 'Two Sum III - Data structure design',
                titleSlug: 'two-sum-iii-data-structure-design',
                difficulty: 'Easy',
                isPaidOnly: true,
                topicTags: [],
              },
            ],
          },
        },
      });
    });

    // Search succeeds in non-workspace dir and leaves dir completely empty
    const humanRes = await invokeProblemCli(
      [
        '-w',
        emptyNonWorkspace,
        'problem',
        'search',
        'two',
        '--provider',
        'leetcode',
        '--difficulty',
        'easy',
        '--tag',
        'array,hash-table',
        '--limit',
        '5',
      ],
      { problem: { fetch: fetchMock } },
    );
    expect(humanRes.exitCode).toBe(0);
    expect(humanRes.stdout).toContain('Two Sum');
    expect(humanRes.stdout).toContain('two-sum');
    expect(humanRes.stdout).toContain('free');
    expect(humanRes.stdout).toContain('paid');
    expect(await readdir(emptyNonWorkspace)).toEqual([]);

    // Empty search results handled cleanly
    const emptyRes = await invokeProblemCli(
      ['-w', emptyNonWorkspace, 'problem', 'search', 'empty', '--provider', 'leetcode'],
      { problem: { fetch: fetchMock } },
    );
    expect(emptyRes.exitCode).toBe(0);
    expect(emptyRes.stdout).toContain('No matching problems found');

    // Rate limited 429 & schema change errors surface cleanly
    const rateLimitRes = await invokeProblemCli(
      ['-w', emptyNonWorkspace, 'problem', 'search', 'ratelimit', '--provider', 'leetcode'],
      { problem: { fetch: fetchMock } },
    );
    expect(rateLimitRes.exitCode).toBe(1);
    expect(rateLimitRes.stderr).toContain('REMOTE_PROVIDER_UNAVAILABLE');

    const schemaRes = await invokeProblemCli(
      ['-w', emptyNonWorkspace, 'problem', 'search', 'badschema', '--provider', 'leetcode'],
      { problem: { fetch: fetchMock } },
    );
    expect(schemaRes.exitCode).toBe(1);
    expect(schemaRes.stderr).toContain('REMOTE_SCHEMA_ERROR');

    // Network failure
    const netFailRes = await invokeProblemCli(
      ['-w', emptyNonWorkspace, 'problem', 'search', 'two', '--provider', 'leetcode'],
      {
        problem: {
          fetch: async () => {
            throw new Error('ECONNREFUSED');
          },
        },
      },
    );
    expect(netFailRes.exitCode).toBe(1);
    expect(netFailRes.stderr).toContain('REMOTE_PROVIDER_UNAVAILABLE');
  });

  it('imports, hydrates, and re-fetches remote problems while preserving user files and distinguishing created vs updated', async () => {
    const ws = await initTempWorkspace('local');
    let remoteVersion = 1;

    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { variables?: { titleSlug?: string } };
      expect(body.variables?.titleSlug).toBe('two-sum');
      return jsonResponse({
        data: {
          question: {
            questionId: '1',
            questionFrontendId: '1',
            title: remoteVersion === 1 ? 'Two Sum' : 'Two Sum Refreshed',
            titleSlug: 'two-sum',
            difficulty: 'Easy',
            isPaidOnly: false,
            content:
              remoteVersion === 1
                ? TWO_SUM_HTML
                : TWO_SUM_HTML.replace('indices of the two numbers', 'updated indices prose'),
            codeSnippets: TWO_SUM_SNIPPETS,
            exampleTestcases: '[2,7,11,15]\n9\n[3,2,4]\n6',
            hints: [],
            metaData: TWO_SUM_METADATA,
            topicTags: [{ name: 'Array', slug: 'array' }],
          },
        },
      });
    });

    // 1. First remote import (override workspace defaultProvider=local with --provider leetcode)
    const firstPick = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'two-sum', '--provider', 'leetcode', '--json'],
      { problem: { fetch: fetchMock, isInteractive: () => false } },
    );
    expect(firstPick.exitCode).toBe(0);
    const firstJson = JSON.parse(firstPick.stdout) as {
      provider: string;
      created: boolean;
      workspaceId: number;
      problemDir: string;
      problem: { title: string; signature?: { methodName: string } };
    };
    expect(firstJson.provider).toBe('leetcode');
    expect(firstJson.created).toBe(true);
    expect(firstJson.workspaceId).toBe(1);
    expect(firstJson.problem.signature?.methodName).toBe('twoSum');
    expect(await pathExists(path.join(firstJson.problemDir, PROBLEM_FILE_NAME))).toBe(true);
    expect(await pathExists(path.join(firstJson.problemDir, REMOTE_DESCRIPTION_FILE_NAME))).toBe(true);

    // User customizes notes.md and README.md
    const userNotes = '# Personal notes kept intact\n';
    const userReadme = '# Personal README kept intact\n';
    await writeFile(path.join(firstJson.problemDir, NOTES_FILE_NAME), userNotes, 'utf8');
    await writeFile(path.join(firstJson.problemDir, README_FILE_NAME), userReadme, 'utf8');

    // 2. Re-fetch same problem updates existing workspace problem cleanly without duplicating it
    remoteVersion = 2;
    const secondPick = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'leetcode:two-sum'],
      { problem: { fetch: fetchMock, isInteractive: () => false } },
    );
    expect(secondPick.exitCode).toBe(0);
    expect(secondPick.stdout).toContain('Updated existing problem #1');
    expect(secondPick.stdout).toContain('Two Sum Refreshed');
    expect(await readFile(path.join(firstJson.problemDir, NOTES_FILE_NAME), 'utf8')).toBe(userNotes);
    expect(await readFile(path.join(firstJson.problemDir, README_FILE_NAME), 'utf8')).toBe(
      userReadme,
    );
    expect(
      await readFile(path.join(firstJson.problemDir, REMOTE_DESCRIPTION_FILE_NAME), 'utf8'),
    ).toContain('updated indices prose');
  });

  it('handles paid-only problems for unauthenticated, authenticated-success, and premium-restricted sessions without leaking secrets', async () => {
    const ws = await initTempWorkspace('local');
    const store = new FakeCredentialStore();
    let premiumAccount = false;

    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const cookieHeader = headers['Cookie'] ?? headers['cookie'] ?? '';
      const hasCookie = cookieHeader.includes(SECRET_SESSION);

      if (hasCookie && premiumAccount) {
        return jsonResponse({
          data: {
            question: {
              questionId: '158',
              questionFrontendId: '158',
              title: 'Read N Characters Given read4 II',
              titleSlug: 'read-n-characters',
              difficulty: 'Hard',
              isPaidOnly: true,
              content: TWO_SUM_HTML,
              codeSnippets: TWO_SUM_SNIPPETS,
              exampleTestcases: '[2,7,11,15]\n9',
              hints: [],
              metaData: TWO_SUM_METADATA,
              topicTags: [],
            },
          },
        });
      }

      return jsonResponse({
        data: {
          question: {
            questionId: '158',
            questionFrontendId: '158',
            title: 'Read N Characters Given read4 II',
            titleSlug: 'read-n-characters',
            difficulty: 'Hard',
            isPaidOnly: true,
            content: null,
            codeSnippets: [],
            exampleTestcases: null,
            hints: [],
            metaData: null,
            topicTags: [],
          },
        },
      });
    });

    const createAuth = () => new LeetCodeAuthService({ credentialStore: store });

    // 1. Unauthenticated paid-only -> AUTH_REQUIRED
    const unauthRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'read-n-characters', '--provider', 'leetcode'],
      { problem: { fetch: fetchMock, createAuthService: createAuth } },
    );
    expect(unauthRes.exitCode).toBe(1);
    expect(unauthRes.stderr).toContain('AUTH_REQUIRED');
    expect(unauthRes.stderr).toContain('leetx auth login');
    expect(await readdir(path.join(ws, 'problems'))).toEqual([]);

    // 2. Stored unverified credentials with content:null after retry -> uncertainty-aware REMOTE_CONVERSION_ERROR (never claims lack of premium from offline getStatus)
    seedCredentials(store);
    const storedUnverifiedRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'read-n-characters', '--provider', 'leetcode'],
      { problem: { fetch: fetchMock, createAuthService: createAuth } },
    );
    expect(storedUnverifiedRes.exitCode).toBe(1);
    expect(storedUnverifiedRes.stderr).toContain('REMOTE_CONVERSION_ERROR');
    expect(storedUnverifiedRes.stderr).toContain('auth status --validate');
    expect(storedUnverifiedRes.stderr).not.toContain('inaccessible with the current');
    expect(storedUnverifiedRes.stderr).not.toContain(SECRET_SESSION);
    expect(storedUnverifiedRes.stderr).not.toContain(SECRET_CSRF);
    expect(store.entries.has(DEFAULT_LEETCODE_ACCOUNT)).toBe(true);

    // 2b. Keyring unavailable -> KEYCHAIN_UNAVAILABLE (not conflated with entitlement)
    store.available = false;
    const keychainDownStore: CredentialStore = {
      isAvailable: async () => false,
      get: async () => {
        throw new KeychainUnavailableError('read');
      },
      set: async () => {},
      delete: async () => false,
    };
    const keyringDownRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'read-n-characters', '--provider', 'leetcode'],
      {
        problem: {
          fetch: fetchMock,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: keychainDownStore }),
        },
      },
    );
    expect(keyringDownRes.exitCode).toBe(1);
    expect(keyringDownRes.stderr).toContain('KEYCHAIN_UNAVAILABLE');

    // 2c. Malformed stored credentials -> AUTH_INVALID_CREDENTIALS (not conflated with entitlement)
    const malformedStore = new FakeCredentialStore();
    malformedStore.entries.set(DEFAULT_LEETCODE_ACCOUNT, '{not valid json');
    const malformedRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'read-n-characters', '--provider', 'leetcode'],
      {
        problem: {
          fetch: fetchMock,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: malformedStore }),
        },
      },
    );
    expect(malformedRes.exitCode).toBe(1);
    expect(malformedRes.stderr).toContain('AUTH_INVALID_CREDENTIALS');

    // 2d. Expired session -> AUTH_SESSION_EXPIRED (not conflated with entitlement)
    const expiredAuth = {
      isAuthenticated: async () => false,
      loginInteractive: async () => {},
      logout: async () => {},
      getSessionCredentials: async () => ({
        leetcodeSession: SECRET_SESSION,
        csrfToken: SECRET_CSRF,
      }),
      getStatus: async () => ({
        providerId: 'leetcode' as const,
        state: 'expired' as const,
        authenticated: false,
        reason: 'Session expired.',
      }),
    };
    const expiredRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'read-n-characters', '--provider', 'leetcode'],
      { problem: { fetch: fetchMock, createAuthService: () => expiredAuth } },
    );
    expect(expiredRes.exitCode).toBe(1);
    expect(expiredRes.stderr).toContain('AUTH_SESSION_EXPIRED');

    // 2e. Verified authenticated state still does not claim certainty over entitlement
    const authedFreeAuth = {
      isAuthenticated: async () => true,
      loginInteractive: async () => {},
      logout: async () => {},
      getSessionCredentials: async () => ({
        leetcodeSession: SECRET_SESSION,
        csrfToken: SECRET_CSRF,
      }),
      getStatus: async () => ({
        providerId: 'leetcode' as const,
        state: 'authenticated' as const,
        authenticated: true,
        username: 'free-user',
      }),
    };
    const authedRestrictedRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'read-n-characters', '--provider', 'leetcode'],
      { problem: { fetch: fetchMock, createAuthService: () => authedFreeAuth } },
    );
    expect(authedRestrictedRes.exitCode).toBe(1);
    expect(authedRestrictedRes.stderr).toContain('REMOTE_CONVERSION_ERROR');
    expect(authedRestrictedRes.stderr).toContain('may be required');

    // 3. Authenticated premium session -> succeeds cleanly and redacts secrets from workspace & output
    premiumAccount = true;
    const premiumRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'read-n-characters', '--provider', 'leetcode', '--json'],
      { problem: { fetch: fetchMock, createAuthService: createAuth } },
    );
    expect(premiumRes.exitCode).toBe(0);
    expect(premiumRes.stdout).not.toContain(SECRET_SESSION);
    expect(premiumRes.stdout).not.toContain(SECRET_CSRF);
    const hydrated = JSON.parse(premiumRes.stdout) as { created: boolean; problemDir: string };
    expect(hydrated.created).toBe(true);
    const savedProblemJson = await readFile(path.join(hydrated.problemDir, PROBLEM_FILE_NAME), 'utf8');
    expect(savedProblemJson).not.toContain(SECRET_SESSION);
    expect(savedProblemJson).not.toContain(SECRET_CSRF);
  });

  it('displays daily challenge without workspace side effects and imports only when --import is supplied', async () => {
    const ws = await initTempWorkspace('local');
    const fetchMock = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      expect(body.query).toContain('activeDailyCodingChallengeQuestion');
      return jsonResponse({
        data: {
          activeDailyCodingChallengeQuestion: {
            date: '2026-12-12',
            link: '/problems/two-sum/',
            userStatus: null,
            question: {
              questionId: '1',
              questionFrontendId: '1',
              title: 'Two Sum',
              titleSlug: 'two-sum',
              difficulty: 'Easy',
              isPaidOnly: false,
              content: TWO_SUM_HTML,
              codeSnippets: TWO_SUM_SNIPPETS,
              exampleTestcases: '[2,7,11,15]\n9',
              hints: [],
              metaData: TWO_SUM_METADATA,
              topicTags: [{ name: 'Array', slug: 'array' }],
            },
          },
        },
      });
    });

    // Display only -> no workspace directory created in problems/
    const displayRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'daily', '--provider', 'leetcode', '--json'],
      { problem: { fetch: fetchMock } },
    );
    expect(displayRes.exitCode).toBe(0);
    const displayJson = JSON.parse(displayRes.stdout) as {
      provider: string;
      date: string;
      url: string;
      imported: boolean;
      problem: { frontendId: string; title: string; difficulty: string };
    };
    expect(displayJson.provider).toBe('leetcode');
    expect(displayJson.date).toBe('2026-12-12');
    expect(displayJson.url).toBe('https://leetcode.com/problems/two-sum/');
    expect(displayJson.imported).toBe(false);
    expect(displayJson.problem.frontendId).toBe('1');
    expect(displayJson.problem.title).toBe('Two Sum');
    expect(await readdir(path.join(ws, 'problems'))).toEqual([]);

    // Explicit --import -> hydrates problem into workspace
    const importRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'daily', '--provider', 'leetcode', '--import'],
      { problem: { fetch: fetchMock } },
    );
    expect(importRes.exitCode).toBe(0);
    expect(importRes.stdout).toContain('Imported daily challenge #1');
    expect(await readdir(path.join(ws, 'problems'))).toEqual(['0001-two-sum']);
  });

  it('reports provider not found, ambiguous unqualified workspace identifiers, and transaction rollback failures cleanly', async () => {
    const ws = await initTempWorkspace('local');

    // 1. Unknown provider -> PROVIDER_NOT_FOUND
    const unknownRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'search', 'two', '--provider', 'unknown-site'],
      {},
    );
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain('PROVIDER_NOT_FOUND');

    // 2. Ambiguous unqualified local vs leetcode slug -> AMBIGUOUS_PROBLEM
    const storage = new JsonStorageBackend(ws);
    const pm = new ProblemManager(ws, storage);
    await pm.pickProblem({ id: 1, title: 'Two Sum Local', slug: 'two-sum' });
    const leetcodeFetch: FetchLike = async () =>
      jsonResponse({
        data: {
          question: {
            questionId: '1',
            questionFrontendId: '1',
            title: 'Two Sum',
            titleSlug: 'two-sum',
            difficulty: 'Easy',
            isPaidOnly: false,
            content: TWO_SUM_HTML,
            codeSnippets: TWO_SUM_SNIPPETS,
            exampleTestcases: '[2,7,11,15]\n9',
            hints: [],
            metaData: TWO_SUM_METADATA,
            topicTags: [],
          },
        },
      });
    const remoteRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'two-sum', '--provider', 'leetcode', '--json'],
      { problem: { fetch: leetcodeFetch, isInteractive: () => false } },
    );
    expect(remoteRes.exitCode).toBe(0);
    expect((JSON.parse(remoteRes.stdout) as { workspaceId: number }).workspaceId).toBe(2);

    const ambiguousRes = await invokeProblemCli(['-w', ws, 'problem', 'pick', 'two-sum'], {
      problem: { isInteractive: () => false },
    });
    expect(ambiguousRes.exitCode).toBe(1);
    expect(ambiguousRes.stderr).toContain('AMBIGUOUS_PROBLEM');

    // Qualified provider resolves cleanly without error
    const disambiguatedRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'local:two-sum', '--json'],
      { problem: { isInteractive: () => false } },
    );
    expect(disambiguatedRes.exitCode).toBe(0);
    expect((JSON.parse(disambiguatedRes.stdout) as { workspaceId: number }).workspaceId).toBe(1);

    // 3. Injected ProviderRegistry with custom provider + rollback failure propagation
    const customProvider: ProblemProvider = {
      id: 'custom-remote',
      displayName: 'Custom Remote',
      capabilities: {
        remoteSearch: true,
        dailyChallenge: false,
        authentication: false,
        submission: false,
      },
      searchProblems: async () => [],
      getProblem: async () => ({
        id: 77,
        frontendId: '77',
        slug: 'rollback-test',
        title: 'Rollback Test',
        difficulty: 'easy',
        tags: [],
        isPaidOnly: false,
        descriptionMarkdown: 'Test markdown',
        constraints: ['1 <= n <= 10'],
        examples: [{ id: 'ex-1', args: [1], expected: 1, comparisonMode: 'exact' }],
        starterSnippets: {},
      }),
    };
    const customRegistry = new ProviderRegistry();
    customRegistry.register({ problem: customProvider });

    const rollbackRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'rollback-test', '--provider', 'custom-remote'],
      {
        problem: {
          createProviderRegistry: () => customRegistry,
          createProblemManager: (root) =>
            new ProblemManager(root ?? ws, storage, {
              renamePath: async () => {
                throw new Error('rename fail');
              },
              removeDir: async () => {
                throw new Error('cleanup fail');
              },
            }),
        },
      },
    );
    expect(rollbackRes.exitCode).toBe(1);
    expect(rollbackRes.stderr).toContain('TRANSACTION_ROLLBACK_FAILED');
  });

  it('enforces full provider precedence matrix, workspace/qualified lookups, prefix conflicts, and remoteSearch=false capability checks', async () => {
    const ws = await initTempWorkspace('leetcode');
    const storage = new JsonStorageBackend(ws);
    const pm = new ProblemManager(ws, storage);
    await pm.pickProblem({ id: 1, title: 'Local One', slug: 'local-one' });
    const fetchNeverCalled = vi.fn<FetchLike>();
    const authNeverCalled = vi.fn();

    // 1. workspace:<id> without --provider works offline even when defaultProvider=leetcode
    const wsLookup = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'workspace:1', '--json'],
      { problem: { fetch: fetchNeverCalled, createAuthService: authNeverCalled, isInteractive: () => false } },
    );
    expect(wsLookup.exitCode).toBe(0);
    expect((JSON.parse(wsLookup.stdout) as { provider: string; workspaceId: number }).provider).toBe('local');
    expect(fetchNeverCalled).not.toHaveBeenCalled();

    // 2. local:<slug> without --provider works offline even when defaultProvider=leetcode
    const localSlugLookup = await invokeProblemCli(
      ['-w', ws, 'problem', 'pick', 'local:local-one', '--json'],
      { problem: { fetch: fetchNeverCalled, createAuthService: authNeverCalled, isInteractive: () => false } },
    );
    expect(localSlugLookup.exitCode).toBe(0);
    expect((JSON.parse(localSlugLookup.stdout) as { workspaceId: number }).workspaceId).toBe(1);
    expect(fetchNeverCalled).not.toHaveBeenCalled();

    // 3. Conflicting qualified prefix and explicit --provider rejected cleanly without network
    for (const conflictArgs of [
      ['-w', ws, 'problem', 'pick', 'leetcode:two-sum', '--provider', 'local'],
      ['-w', ws, 'problem', 'pick', 'local:local-one', '--provider', 'leetcode'],
      ['-w', ws, 'problem', 'pick', 'workspace:1', '--provider', 'leetcode'],
    ]) {
      const res = await invokeProblemCli(conflictArgs, {
        problem: { fetch: fetchNeverCalled, createAuthService: authNeverCalled },
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('CONFLICT');
      expect(fetchNeverCalled).not.toHaveBeenCalled();
    }

    // 4. Custom provider with capabilities.remoteSearch=false is blocked before calling searchProblems()
    const searchSpy = vi.fn(async () => []);
    const customNoSearchRegistry = new ProviderRegistry();
    customNoSearchRegistry.register({
      problem: {
        id: 'no-search',
        displayName: 'No Search',
        capabilities: {
          remoteSearch: false,
          dailyChallenge: false,
          authentication: false,
          submission: false,
        },
        searchProblems: searchSpy,
        getProblem: async () => {
          throw new Error('unused');
        },
      },
    });
    const noSearchRes = await invokeProblemCli(
      ['-w', ws, 'problem', 'search', 'foo', '--provider', 'no-search'],
      { problem: { createProviderRegistry: () => customNoSearchRegistry } },
    );
    expect(noSearchRes.exitCode).toBe(1);
    expect(noSearchRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(searchSpy).not.toHaveBeenCalled();
  });
});
