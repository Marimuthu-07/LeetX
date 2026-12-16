import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialStore } from '../../src/auth/credential-store.interface.js';
import { LeetCodeAuthService } from '../../src/auth/leetcode-auth-service.js';
import { DEFAULT_LEETCODE_ACCOUNT } from '../../src/auth/os-credential-store.js';
import { createProgram, runCli, type CliDependencies } from '../../src/cli/index.js';
import {
  APPROACH_FILE_NAME,
  CONFIG_FILE_NAME,
  LANGUAGES_FILE_NAME,
  LEETX_DIR_NAME,
  PROBLEM_FILE_NAME,
  STATE_FILE_NAME,
  SUBMISSION_MANIFEST_FILE_NAME,
} from '../../src/config/defaults.js';
import type { ProblemMetadata } from '../../src/config/schema.js';
import { ApproachManager, type ResolvedSolutionFile } from '../../src/core/approach-manager.js';
import {
  AuthenticationRequiredError,
  KeychainUnavailableError,
  LeetxError,
  RemoteChallengeError,
  RemoteProviderUnavailableError,
  RemoteRateLimitError,
  RemoteSubmissionError,
  RemoteSubmissionOutcomeUnknownError,
  SessionExpiredError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { resolveLanguageDescriptor } from '../../src/languages/catalog.js';
import type { FetchLike } from '../../src/providers/leetcode/leetcode-graphql-client.js';
import { ProviderRegistry } from '../../src/providers/provider-registry.js';
import type {
  ProblemDetail,
  SubmissionProvider,
} from '../../src/providers/provider.interface.js';
import { pathExists, readRegularFileSafely } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const SECRET_SESSION = 'SUBMIT_CLI_SESSION_SECRET_777';
const SECRET_CSRF = 'SUBMIT_CLI_CSRF_SECRET_888';

class FakeCredentialStore implements CredentialStore {
  readonly entries = new Map<string, string>();
  available = true;
  readError: Error | null = null;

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
    this.entries.set(account, secret);
  }

  async delete(account: string): Promise<boolean> {
    return this.entries.delete(account);
  }
}

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'leetx-submit-cli-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initWorkspace(
  defaultProvider: 'local' | 'leetcode' = 'local',
  defaultLanguage = 'java',
): Promise<string> {
  const root = await makeTempDir();
  const storage = new JsonStorageBackend(root);
  const ws = new WorkspaceManager(root, storage);
  await ws.initWorkspace({ workspaceName: 'SubmitWS', defaultLanguage });
  if (defaultProvider !== 'local') {
    await ws.setConfigValue('defaultProvider', defaultProvider);
  }
  return root;
}

function makeRemoteDetail(overrides: Partial<ProblemDetail> = {}): ProblemDetail {
  return {
    id: 2900,
    frontendId: '170',
    slug: 'two-sum',
    title: 'Two Sum',
    difficulty: 'easy',
    tags: ['array'],
    isPaidOnly: false,
    descriptionMarkdown: 'Find two numbers.',
    constraints: ['2 <= nums.length <= 10^4'],
    examples: [{ id: 'ex-1', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' }],
    starterSnippets: {
      java: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n        return new int[]{};\n    }\n}\n',
      python3: 'class Solution:\n    def twoSum(self, nums, target):\n        return []\n',
    },
    url: 'https://leetcode.com/problems/two-sum/',
    ...overrides,
  };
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

async function snapshotWorkspaceTree(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(root, fullPath);
      if (entry.isDirectory()) {
        files.set(`${relPath}/`, '<DIR>');
        await walk(fullPath);
      } else {
        files.set(relPath, await readFile(fullPath, 'utf8'));
      }
    }
  }
  await walk(root);
  return files;
}

async function invokeSubmitCli(
  args: readonly string[],
  deps: CliDependencies = {},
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

async function setupHydratedWorkspace(options: {
  readonly defaultProvider?: 'local' | 'leetcode';
  readonly defaultLanguage?: string;
  readonly externalId?: string;
  readonly frontendId?: string;
  readonly slug?: string;
  readonly title?: string;
  readonly javaCode?: string;
  readonly pythonCode?: string;
} = {}): Promise<{
  readonly ws: string;
  readonly storage: JsonStorageBackend;
  readonly problemDir: string;
  readonly problemId: number;
  readonly optimalJavaPath: string;
  readonly bruteJavaPath: string;
  readonly optimalPyPath: string;
}> {
  const ws = await initWorkspace(
    options.defaultProvider ?? 'local',
    options.defaultLanguage ?? 'java',
  );
  const storage = new JsonStorageBackend(ws);
  const pm = new ProblemManager(ws, storage);
  const am = new ApproachManager(storage, pm);

  // Create a local problem #1 first so hydrated problem gets workspaceId = 2 (distinct from externalId and frontendId)
  await pm.pickProblem({ id: 1, title: 'Local Warmup', slug: 'local-warmup' });

  const hydrated = await pm.hydrateRemoteProblem({
    provider: 'leetcode',
    externalId: options.externalId ?? '2900',
    detail: makeRemoteDetail({
      id: Number(options.externalId ?? '2900'),
      frontendId: options.frontendId ?? '170',
      slug: options.slug ?? 'two-sum',
      title: options.title ?? 'Two Sum',
    }),
    activate: true,
  });

  const brute = await am.addApproach({
    problemIdentifier: hydrated.workspaceId,
    name: 'brute-force',
    language: 'java',
    activate: true,
  });
  const optimalPy = await am.addApproach({
    problemIdentifier: hydrated.workspaceId,
    name: 'optimal',
    language: 'python3',
    activate: false,
  });
  const optimalJava = await am.addApproach({
    problemIdentifier: hydrated.workspaceId,
    name: 'optimal',
    language: 'java',
    activate: true,
  });

  if (options.javaCode !== undefined) {
    await writeFile(optimalJava.solutionFilePath, options.javaCode, 'utf8');
  }
  if (options.pythonCode !== undefined) {
    await writeFile(optimalPy.solutionFilePath, options.pythonCode, 'utf8');
  }

  return {
    ws,
    storage,
    problemDir: hydrated.problemDir,
    problemId: hydrated.workspaceId,
    optimalJavaPath: optimalJava.solutionFilePath,
    bruteJavaPath: brute.solutionFilePath,
    optimalPyPath: optimalPy.solutionFilePath,
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('leetx submit CLI', () => {
  describe('command registration and arguments', () => {
    it('registers top-level submit command with optional problem-id and approach/lang/provider options', () => {
      const program = createProgram();
      const submitCmd = program.commands.find((cmd) => cmd.name() === 'submit');

      expect(submitCmd).toBeDefined();
      const helpText = submitCmd!.helpInformation();
      expect(helpText).toContain('submit [options] [problem-id]');
      expect(helpText).toContain('-a, --approach <name>');
      expect(helpText).toContain('-l, --lang <language>');
      expect(helpText).toContain('-p, --provider <provider>');
    });
  });

  describe('provider resolution', () => {
    it('follows precedence: explicit --provider > workspace defaultProvider > local, and rejects local or unsupported providers', async () => {
      const setupLocalDefault = await setupHydratedWorkspace({ defaultProvider: 'local' });
      const store = new FakeCredentialStore();
      seedCredentials(store);
      const fetchSpy = vi.fn<FetchLike>(async () =>
        new Response(JSON.stringify({ submission_id: 2107390108 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      // 1. Default provider is local -> rejected offline without touching network or auth
      const defaultLocalRes = await invokeSubmitCli(['-w', setupLocalDefault.ws, 'submit'], {
        submit: {
          fetch: fetchSpy,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
        },
      });
      expect(defaultLocalRes.exitCode).toBe(1);
      expect(defaultLocalRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. Explicit --provider leetcode overrides workspace defaultProvider=local
      const explicitOverrideRes = await invokeSubmitCli(
        ['-w', setupLocalDefault.ws, 'submit', '--provider', 'leetcode'],
        {
          submit: {
            fetch: fetchSpy,
            createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
          },
        },
      );
      expect(explicitOverrideRes.exitCode).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 3. Workspace defaultProvider=leetcode is used when --provider is omitted
      const setupLeetCodeDefault = await setupHydratedWorkspace({ defaultProvider: 'leetcode' });
      fetchSpy.mockClear();
      const workspaceDefaultRes = await invokeSubmitCli(['-w', setupLeetCodeDefault.ws, 'submit'], {
        submit: {
          fetch: fetchSpy,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
        },
      });
      expect(workspaceDefaultRes.exitCode).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 4. Explicit --provider local overrides workspace defaultProvider=leetcode and is rejected
      fetchSpy.mockClear();
      const explicitLocalRes = await invokeSubmitCli(
        ['-w', setupLeetCodeDefault.ws, 'submit', '--provider', 'local'],
        {
          submit: {
            fetch: fetchSpy,
            createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
          },
        },
      );
      expect(explicitLocalRes.exitCode).toBe(1);
      expect(explicitLocalRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
      expect(fetchSpy).not.toHaveBeenCalled();

      // 5. Even if a custom registry improperly attaches a submission provider to 'local', local is never used
      const riggedRegistry = new ProviderRegistry();
      const riggedLocalSubmitSpy = vi.fn(async () => ({
        submissionId: '999',
        status: 'pending' as const,
      }));
      riggedRegistry.register({
        problem: {
          id: 'local',
          displayName: 'Rigged Local',
          capabilities: {
            remoteSearch: false,
            dailyChallenge: false,
            authentication: false,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        submission: { submitSolution: riggedLocalSubmitSpy },
      });
      const riggedLocalRes = await invokeSubmitCli(
        ['-w', setupLeetCodeDefault.ws, 'submit', '--provider', 'local'],
        { submit: { createProviderRegistry: () => riggedRegistry } },
      );
      expect(riggedLocalRes.exitCode).toBe(1);
      expect(riggedLocalRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
      expect(riggedLocalSubmitSpy).not.toHaveBeenCalled();

      // 6. Custom provider with capabilities.submission=false is rejected
      const noSubmitRegistry = new ProviderRegistry();
      noSubmitRegistry.register({
        problem: {
          id: 'readonly-remote',
          displayName: 'Read-only Remote',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: false,
            submission: false,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
      });
      const unsupportedRes = await invokeSubmitCli(
        ['-w', setupLeetCodeDefault.ws, 'submit', '--provider', 'readonly-remote'],
        { submit: { createProviderRegistry: () => noSubmitRegistry } },
      );
      expect(unsupportedRes.exitCode).toBe(1);
      expect(unsupportedRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');

      // 7. Unknown provider is rejected cleanly
      const unknownRes = await invokeSubmitCli(
        ['-w', setupLeetCodeDefault.ws, 'submit', '--provider', 'unknown-judge'],
      );
      expect(unknownRes.exitCode).toBe(1);
      expect(unknownRes.stderr).toContain('PROVIDER_NOT_FOUND');

      // 8. Empty --provider is rejected
      const emptyProviderRes = await invokeSubmitCli(
        ['-w', setupLeetCodeDefault.ws, 'submit', '--provider', '   '],
      );
      expect(emptyProviderRes.exitCode).toBe(1);
      expect(emptyProviderRes.stderr).toContain('INVALID_IDENTIFIER');
    });
  });

  describe('workspace resolution and non-creation', () => {
    it('resolves explicit/active problem, approach, and language without modifying state or creating files', async () => {
      const customJava = 'class Solution { /* custom-java */ }\n';
      const customPy = 'class Solution:\n    pass # custom-py\n';
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        defaultLanguage: 'java',
        javaCode: customJava,
        pythonCode: customPy,
      });

      // Set active language to python3 in state, then also test fallback when activeLanguage is null
      const submitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: '1001',
        status: 'pending',
      }));
      const registry = new ProviderRegistry();
      registry.register({
        problem: {
          id: 'leetcode',
          displayName: 'LeetCode',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: true,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        auth: {
          isAuthenticated: async () => true,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: { submitSolution: submitSpy },
      });

      // Set brute-force java content so we can distinguish explicit --approach brute-force
      const bruteCode = 'class Solution { /* brute-force-java */ }\n';
      await writeFile(setup.bruteJavaPath, bruteCode, 'utf8');

      const stateBefore = await readFile(
        path.join(setup.ws, LEETX_DIR_NAME, STATE_FILE_NAME),
        'utf8',
      );

      // 1. Omitted problem ID uses active problem, omitted approach uses active approach ('optimal'),
      //    and explicit --lang py resolves python3 without mutating state.activeLanguage
      const activeRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', '--lang', 'py'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(activeRes.exitCode).toBe(0);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy).toHaveBeenLastCalledWith({
        problem: { externalId: '2900', slug: 'two-sum' },
        languageId: 'python3',
        code: customPy,
      });
      expect(
        await readFile(path.join(setup.ws, LEETX_DIR_NAME, STATE_FILE_NAME), 'utf8'),
      ).toBe(stateBefore);

      // 2. Explicit problem ID and explicit --approach brute-force --lang java
      submitSpy.mockClear();
      const explicitRes = await invokeSubmitCli(
        [
          '-w',
          setup.ws,
          'submit',
          'leetcode:two-sum',
          '--approach',
          'brute-force',
          '--lang',
          'java',
        ],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(explicitRes.exitCode).toBe(0);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy).toHaveBeenLastCalledWith({
        problem: { externalId: '2900', slug: 'two-sum' },
        languageId: 'java',
        code: bruteCode,
      });
      expect(
        await readFile(path.join(setup.ws, LEETX_DIR_NAME, STATE_FILE_NAME), 'utf8'),
      ).toBe(stateBefore);

      // 3. When state.activeLanguage is null, configured defaultLanguage ('java') is used
      const parsedState = JSON.parse(stateBefore) as Record<string, unknown>;
      parsedState['activeLanguage'] = null;
      await writeFile(
        path.join(setup.ws, LEETX_DIR_NAME, STATE_FILE_NAME),
        JSON.stringify(parsedState, null, 2),
        'utf8',
      );
      submitSpy.mockClear();
      const defaultLangRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: { createProviderRegistry: () => registry },
      });
      expect(defaultLangRes.exitCode).toBe(0);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy).toHaveBeenLastCalledWith({
        problem: { externalId: '2900', slug: 'two-sum' },
        languageId: 'java',
        code: customJava,
      });

      // 4. Missing language in approach does NOT create directory/file
      submitSpy.mockClear();
      const missingLangDir = path.join(setup.problemDir, 'approaches', 'optimal', 'cpp');
      const missingLangRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', '--lang', 'cpp'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(missingLangRes.exitCode).toBe(1);
      expect(missingLangRes.stderr).toContain('CONFLICT');
      expect(await pathExists(missingLangDir)).toBe(false);
      expect(submitSpy).not.toHaveBeenCalled();

      // 5. Missing approach does NOT create approach directory/file
      const missingApproachDir = path.join(setup.problemDir, 'approaches', 'nonexistent');
      const missingApproachRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', '--approach', 'nonexistent'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(missingApproachRes.exitCode).toBe(1);
      expect(missingApproachRes.stderr).toContain('APPROACH_NOT_FOUND');
      expect(await pathExists(missingApproachDir)).toBe(false);
      expect(submitSpy).not.toHaveBeenCalled();

      // 6. Physically deleted solution file does NOT recreate the file
      await unlink(setup.optimalPyPath);
      const deletedFileRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', '--lang', 'python3'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(deletedFileRes.exitCode).toBe(1);
      expect(deletedFileRes.stderr).toContain('CONFLICT');
      expect(await pathExists(setup.optimalPyPath)).toBe(false);
      expect(submitSpy).not.toHaveBeenCalled();
    });
  });

  describe('remote metadata validation', () => {
    it('rejects mismatched source provider, missing/invalid externalId, and missing/invalid slug before calling provider', async () => {
      const ws = await initWorkspace('leetcode', 'java');
      const submitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: '100',
        status: 'pending',
      }));
      const registry = new ProviderRegistry();
      registry.register({
        problem: {
          id: 'leetcode',
          displayName: 'LeetCode',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: true,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        auth: {
          isAuthenticated: async () => true,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: { submitSolution: submitSpy },
      });

      const baseProblem: ProblemMetadata = {
        schemaVersion: 1,
        id: 2,
        frontendId: '170',
        slug: 'two-sum',
        title: 'Two Sum',
        difficulty: 'easy',
        tags: [],
        source: {
          provider: 'leetcode',
          externalId: '2900',
          isPaidOnly: false,
        },
        constraints: [],
        starterSnippets: {},
        status: 'unstarted',
        activeApproach: 'optimal',
        revision: { count: 0, confidence: null, lastReviewedAt: null, dueAt: null },
        createdAt: '2026-12-12T00:00:00.000Z',
        updatedAt: '2026-12-12T00:00:00.000Z',
      };

      const makeResolved = (problemOverride: ProblemMetadata): ResolvedSolutionFile => ({
        problemDir: path.join(ws, 'problems', '0002-two-sum'),
        problem: problemOverride,
        approachDir: path.join(ws, 'problems', '0002-two-sum', 'approaches', 'optimal'),
        approach: {
          schemaVersion: 1,
          name: 'optimal',
          displayName: 'Optimal',
          summary: '',
          languages: {
            java: { entryFile: 'Solution.java', status: 'wip', leetcodeAccepted: false },
          },
          mistakes: [],
          isSubmissionCandidate: false,
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T00:00:00.000Z',
        },
        language: resolveLanguageDescriptor('java')!,
        filePath: '/fake/Solution.java',
        created: false,
      });

      const runWithMetadata = async (problemOverride: ProblemMetadata) =>
        invokeSubmitCli(['-w', ws, 'submit'], {
          submit: {
            createProviderRegistry: () => registry,
            createApproachManager: () => ({
              resolveSolutionFile: async () => makeResolved(problemOverride),
            }),
            readFile: async () => 'class Solution {}\n',
          },
        });

      // Mismatched provider (local problem submitted to leetcode)
      const localMismatch = await runWithMetadata({
        ...baseProblem,
        source: { provider: 'local', isPaidOnly: false },
      });
      expect(localMismatch.exitCode).toBe(1);
      expect(localMismatch.stderr).toContain('CONFLICT');

      // Mismatched other remote provider
      const otherMismatch = await runWithMetadata({
        ...baseProblem,
        source: { provider: 'codeforces', externalId: '2900', isPaidOnly: false },
      });
      expect(otherMismatch.exitCode).toBe(1);
      expect(otherMismatch.stderr).toContain('CONFLICT');

      // Missing externalId
      for (const missingExtId of [undefined, '', '   ']) {
        const res = await runWithMetadata({
          ...baseProblem,
          source: {
            provider: 'leetcode',
            ...(missingExtId !== undefined ? { externalId: missingExtId } : {}),
            isPaidOnly: false,
          },
        });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain('INVALID_IDENTIFIER');
      }

      // Invalid externalId for LeetCode
      for (const badExtId of ['0', '-5', '01', 'abc', 'LCR 001', '1.5']) {
        const res = await runWithMetadata({
          ...baseProblem,
          source: { provider: 'leetcode', externalId: badExtId, isPaidOnly: false },
        });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain('INVALID_IDENTIFIER');
      }

      // Missing or invalid slug
      for (const badSlug of ['', '   ', '123', '../two-sum', 'Two Sum', 'two/sum']) {
        const res = await runWithMetadata({
          ...baseProblem,
          slug: badSlug,
        });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain('INVALID_IDENTIFIER');
      }

      expect(submitSpy).not.toHaveBeenCalled();

      // Valid metadata uses source.externalId (2900), never workspaceId (2) or frontendId (170)
      const validRes = await runWithMetadata(baseProblem);
      expect(validRes.exitCode).toBe(0);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      const sentRequest = submitSpy.mock.calls[0]![0];
      expect(sentRequest.problem).toEqual({
        externalId: '2900',
        slug: 'two-sum',
      });
      expect(sentRequest.problem.externalId).not.toBe(String(baseProblem.id));
      expect(sentRequest.problem.externalId).not.toBe(baseProblem.frontendId);
      expect(validRes.stdout).toContain('Problem:      170 - Two Sum');
    });
  });

  describe('source code validation and preservation', () => {
    it('submits exact file contents and rejects empty or whitespace-only files without modifying files', async () => {
      const exactCode = '  // leading spaces\nclass Solution {\n    public int[] twoSum(int[] nums, int target) {\n        return new int[]{0, 1};\n    }\n}\n\n';
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        javaCode: exactCode,
      });

      const store = new FakeCredentialStore();
      seedCredentials(store);
      const fetchMock = vi.fn<FetchLike>(async () =>
        new Response(JSON.stringify({ submission_id: 2107390108 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      // Exact contents submitted and file untouched
      const okRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: fetchMock,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
        },
      });
      expect(okRes.exitCode).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0]!;
      expect(JSON.parse(String(init?.body))).toEqual({
        question_id: '2900',
        lang: 'java',
        typed_code: exactCode,
      });
      expect(await readFile(setup.optimalJavaPath, 'utf8')).toBe(exactCode);

      // Empty file rejected before calling provider
      fetchMock.mockClear();
      await writeFile(setup.optimalJavaPath, '', 'utf8');
      const emptyRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: fetchMock,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
        },
      });
      expect(emptyRes.exitCode).toBe(1);
      expect(emptyRes.stderr).toContain('INVALID_SUBMISSION_REQUEST');
      expect(fetchMock).not.toHaveBeenCalled();

      // Whitespace-only file rejected before calling provider
      await writeFile(setup.optimalJavaPath, '   \n\t \n  ', 'utf8');
      const wsRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: fetchMock,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
        },
      });
      expect(wsRes.exitCode).toBe(1);
      expect(wsRes.stderr).toContain('INVALID_SUBMISSION_REQUEST');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('submission execution, output, auth, and error handling', () => {
    it('displays pending receipt accurately, never calls auth.isAuthenticated(), and never claims Accepted', async () => {
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        externalId: '1',
        frontendId: '1',
        slug: 'two-sum',
        title: 'Two Sum',
        javaCode: 'class Solution {\n    public int[] twoSum(int[] nums, int target) { return new int[]{0,1}; }\n}\n',
      });

      const store = new FakeCredentialStore();
      seedCredentials(store);
      const authService = new LeetCodeAuthService({ credentialStore: store });
      const isAuthenticatedSpy = vi.spyOn(authService, 'isAuthenticated');

      const fetchMock = vi.fn<FetchLike>(async (url, init) => {
        expect(url).toBe('https://leetcode.com/problems/two-sum/submit/');
        expect(init?.method).toBe('POST');
        expect(init?.redirect).toBe('manual');
        return new Response(JSON.stringify({ submission_id: 2107390108 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const res = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: fetchMock,
          createAuthService: () => authService,
        },
      });

      expect(res.exitCode).toBe(0);
      expect(isAuthenticatedSpy).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      expect(res.stdout).toContain('Submitting solution...');
      expect(res.stdout).toContain('Provider:     leetcode');
      expect(res.stdout).toContain('Problem:      1 - Two Sum');
      expect(res.stdout).toContain('Approach:     optimal');
      expect(res.stdout).toContain('Language:     java');
      expect(res.stdout).toContain('Submission:   2107390108');
      expect(res.stdout).toContain('Status:       Pending');
      expect(res.stdout).toContain('Submission was sent successfully.');
      expect(res.stdout).toContain('Check the remote submission status separately.');
      expect(res.stdout.toLowerCase()).not.toContain('accepted');
      expect(res.stdout).not.toContain(SECRET_SESSION);
      expect(res.stdout).not.toContain(SECRET_CSRF);
      expect(res.stderr).not.toContain(SECRET_SESSION);
      expect(res.stderr).not.toContain(SECRET_CSRF);
    });

    it('treats processing and unknown custom-provider receipts as acknowledgements rather than network-ambiguous errors', async () => {
      const ws = await initWorkspace('local', 'java');
      const pm = new ProblemManager(ws, new JsonStorageBackend(ws));
      const am = new ApproachManager(new JsonStorageBackend(ws), pm);
      const hydrated = await pm.hydrateRemoteProblem({
        provider: 'custom-judge',
        externalId: 'cg-42',
        detail: makeRemoteDetail({ id: 42, frontendId: '42', slug: 'two-sum', title: 'Two Sum' }),
        activate: true,
      });
      const added = await am.addApproach({
        problemIdentifier: hydrated.workspaceId,
        name: 'optimal',
        language: 'java',
        activate: true,
      });
      await writeFile(added.solutionFilePath, 'class Solution { int f() { return 1; } }\n', 'utf8');

      const getStatusSpy = vi.fn();
      const processingSubmitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: 'rec-proc-1',
        status: 'processing',
      }));
      const processingRegistry = new ProviderRegistry();
      processingRegistry.register({
        problem: {
          id: 'custom-judge',
          displayName: 'Custom Judge',
          capabilities: {
            remoteSearch: false,
            dailyChallenge: false,
            authentication: false,
            submission: true,
            submissionStatus: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        submission: {
          submitSolution: processingSubmitSpy,
          getSubmissionStatus: getStatusSpy,
        },
      });

      const processingRes = await invokeSubmitCli(
        ['-w', ws, 'submit', '--provider', 'custom-judge'],
        { submit: { createProviderRegistry: () => processingRegistry } },
      );

      expect(processingRes.exitCode).toBe(0);
      expect(processingSubmitSpy).toHaveBeenCalledTimes(1);
      expect(getStatusSpy).not.toHaveBeenCalled();
      expect(processingRes.stdout).toContain('Provider:     custom-judge');
      expect(processingRes.stdout).toContain('Submission:   rec-proc-1');
      expect(processingRes.stdout).toContain('Status:       Processing');
      expect(processingRes.stdout).toContain('Submission was sent successfully.');
      expect(processingRes.stdout).toContain('Check the remote submission status separately.');
      expect(processingRes.stderr).toBe('');

      const unknownSubmitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: 'rec-unk-2',
        status: 'unknown',
      }));
      const unknownRegistry = new ProviderRegistry();
      unknownRegistry.register({
        problem: {
          id: 'custom-judge',
          displayName: 'Custom Judge',
          capabilities: {
            remoteSearch: false,
            dailyChallenge: false,
            authentication: false,
            submission: true,
            submissionStatus: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        submission: {
          submitSolution: unknownSubmitSpy,
          getSubmissionStatus: getStatusSpy,
        },
      });

      const unknownRes = await invokeSubmitCli(
        ['-w', ws, 'submit', '--provider', 'custom-judge'],
        { submit: { createProviderRegistry: () => unknownRegistry } },
      );

      expect(unknownRes.exitCode).toBe(0);
      expect(unknownSubmitSpy).toHaveBeenCalledTimes(1);
      expect(getStatusSpy).not.toHaveBeenCalled();
      expect(unknownRes.stdout).toContain('Provider:     custom-judge');
      expect(unknownRes.stdout).toContain('Submission:   rec-unk-2');
      expect(unknownRes.stdout).toContain('Status:       Unknown');
      expect(unknownRes.stdout).toContain('Submission was sent successfully.');
      expect(unknownRes.stdout).toContain(
        'Provider returned an unknown receipt status; check the remote submission status separately.',
      );
      expect(unknownRes.stdout).not.toContain('Submission outcome is unknown');
      expect(unknownRes.stdout).not.toContain('may have reached');
      expect(unknownRes.stdout).not.toContain('before attempting another submission');
      expect(unknownRes.stderr).toBe('');
    });

    it.each([
      { status: 'accepted', label: 'Accepted' },
      { status: 'wrong_answer', label: 'Wrong Answer' },
      { status: 'time_limit_exceeded', label: 'Time Limit Exceeded' },
      { status: 'memory_limit_exceeded', label: 'Memory Limit Exceeded' },
      { status: 'runtime_error', label: 'Runtime Error' },
      { status: 'compile_error', label: 'Compile Error' },
      { status: 'internal_error', label: 'Internal Error' },
    ] as const)(
      'treats $status receipt as an acknowledgement rather than a final verdict',
      async ({ status, label }) => {
        const ws = await initWorkspace('local', 'java');
        const pm = new ProblemManager(ws, new JsonStorageBackend(ws));
        const am = new ApproachManager(new JsonStorageBackend(ws), pm);
        const hydrated = await pm.hydrateRemoteProblem({
          provider: 'custom-judge',
          externalId: 'cg-42',
          detail: makeRemoteDetail({ id: 42, frontendId: '42', slug: 'two-sum', title: 'Two Sum' }),
          activate: true,
        });
        const added = await am.addApproach({
          problemIdentifier: hydrated.workspaceId,
          name: 'optimal',
          language: 'java',
          activate: true,
        });
        await writeFile(added.solutionFilePath, 'class Solution { int f() { return 1; } }\n', 'utf8');

        const getStatusSpy = vi.fn();
        const submitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
          submissionId: `rec-${status}`,
          status,
        }));
        const registry = new ProviderRegistry();
        registry.register({
          problem: {
            id: 'custom-judge',
            displayName: 'Custom Judge',
            capabilities: {
              remoteSearch: false,
              dailyChallenge: false,
              authentication: false,
              submission: true,
              submissionStatus: true,
            },
            searchProblems: async () => [],
            getProblem: async () => makeRemoteDetail(),
          },
          submission: {
            submitSolution: submitSpy,
            getSubmissionStatus: getStatusSpy,
          },
        });

        const res = await invokeSubmitCli(
          ['-w', ws, 'submit', '--provider', 'custom-judge'],
          { submit: { createProviderRegistry: () => registry } },
        );

        expect(res.exitCode).toBe(0);
        expect(submitSpy).toHaveBeenCalledTimes(1);
        expect(getStatusSpy).not.toHaveBeenCalled();
        expect(res.stdout).toContain('Provider:     custom-judge');
        expect(res.stdout).toContain(`Submission:   rec-${status}`);
        expect(res.stdout).toContain(`Status:       ${label}`);
        expect(res.stdout).toContain('Submission was sent successfully.');
        expect(res.stdout).toContain(
          'Receipt is not a final verdict; check the remote submission status separately.',
        );
        expect(res.stdout).not.toMatch(/submission was (accepted|rejected)/i);
        expect(res.stderr).toBe('');
      },
    );

    it('handles auth, keyring, challenge, rate limit, unavailable, rejection, and unknown outcome errors without retries or secret leaks', async () => {
      const code = 'class Solution { int x = 1; }\n';
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        javaCode: code,
      });

      // 1. Missing keyring credentials -> AUTH_REQUIRED
      const emptyStore = new FakeCredentialStore();
      const unauthFetch = vi.fn<FetchLike>();
      const unauthRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: unauthFetch,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: emptyStore }),
        },
      });
      expect(unauthRes.exitCode).toBe(1);
      expect(unauthRes.stderr).toContain('AUTH_REQUIRED');
      expect(unauthFetch).not.toHaveBeenCalled();

      // 2. Malformed credentials -> AUTH_INVALID_CREDENTIALS
      const malformedStore = new FakeCredentialStore();
      malformedStore.entries.set(DEFAULT_LEETCODE_ACCOUNT, '{broken-json');
      const malformedRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: unauthFetch,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: malformedStore }),
        },
      });
      expect(malformedRes.exitCode).toBe(1);
      expect(malformedRes.stderr).toContain('AUTH_INVALID_CREDENTIALS');
      expect(unauthFetch).not.toHaveBeenCalled();

      // 3. Keyring unavailable -> KEYCHAIN_UNAVAILABLE
      const lockedStore = new FakeCredentialStore();
      lockedStore.readError = new KeychainUnavailableError('read');
      const lockedRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: unauthFetch,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: lockedStore }),
        },
      });
      expect(lockedRes.exitCode).toBe(1);
      expect(lockedRes.stderr).toContain('KEYCHAIN_UNAVAILABLE');
      expect(unauthFetch).not.toHaveBeenCalled();

      // 4. Server-side session expired (403) -> AUTH_SESSION_EXPIRED (single attempt, no retry)
      const validStore = new FakeCredentialStore();
      seedCredentials(validStore);
      const expiredFetch = vi.fn<FetchLike>(async () =>
        new Response(JSON.stringify({ detail: 'Authentication credentials were not provided.' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const expiredRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: expiredFetch,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: validStore }),
        },
      });
      expect(expiredRes.exitCode).toBe(1);
      expect(expiredRes.stderr).toContain('AUTH_SESSION_EXPIRED');
      expect(expiredFetch).toHaveBeenCalledTimes(1);

      // 5. Submission rejected (HTTP 400 with error) -> REMOTE_SUBMISSION_ERROR, leaks no secrets
      const rejectedFetch = vi.fn<FetchLike>(async () =>
        new Response(
          JSON.stringify({ error: `Submission too frequent ${SECRET_SESSION} ${SECRET_CSRF}` }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      );
      const rejectedRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: rejectedFetch,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: validStore }),
        },
      });
      expect(rejectedRes.exitCode).toBe(1);
      expect(rejectedRes.stderr).toContain('REMOTE_SUBMISSION_ERROR');
      expect(rejectedRes.stderr).toContain('Remote provider "leetcode" rejected the submission.');
      expect(rejectedRes.stderr).not.toContain(SECRET_SESSION);
      expect(rejectedRes.stderr).not.toContain(SECRET_CSRF);
      expect(rejectedFetch).toHaveBeenCalledTimes(1);

      // 6. Network / ambiguous failure -> REMOTE_SUBMISSION_OUTCOME_UNKNOWN, single call, clear warning
      const networkFailFetch = vi.fn<FetchLike>(async () => {
        throw new Error(`socket hang up ${SECRET_SESSION}`);
      });
      const unknownRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: networkFailFetch,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: validStore }),
        },
      });
      expect(unknownRes.exitCode).toBe(1);
      expect(unknownRes.stderr).toContain('REMOTE_SUBMISSION_OUTCOME_UNKNOWN');
      expect(unknownRes.stderr).toContain('Submission outcome unknown');
      expect(unknownRes.stderr.toLowerCase()).toContain('check your remote submissions');
      expect(unknownRes.stderr).not.toContain(SECRET_SESSION);
      expect(networkFailFetch).toHaveBeenCalledTimes(1);

      // 7. Provider-injected typed error paths: Challenge, RateLimit, Unavailable, Rejection, OutcomeUnknown (short message)
      for (const scenario of [
        {
          error: new RemoteChallengeError('leetcode'),
          expectedCode: 'REMOTE_CHALLENGE',
        },
        {
          error: new RemoteRateLimitError('leetcode'),
          expectedCode: 'REMOTE_RATE_LIMITED',
        },
        {
          error: new RemoteProviderUnavailableError('leetcode', 'Bad gateway', 502),
          expectedCode: 'REMOTE_PROVIDER_UNAVAILABLE',
        },
        {
          error: new RemoteSubmissionError('leetcode', 'Rejected by remote judge.'),
          expectedCode: 'REMOTE_SUBMISSION_ERROR',
        },
        {
          error: new RemoteSubmissionOutcomeUnknownError('leetcode', 'Socket closed'),
          expectedCode: 'REMOTE_SUBMISSION_OUTCOME_UNKNOWN',
          expectedText: 'Check your remote submissions before attempting another submission',
        },
      ]) {
        const submitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => {
          throw scenario.error;
        });
        const customRegistry = new ProviderRegistry();
        customRegistry.register({
          problem: {
            id: 'leetcode',
            displayName: 'LeetCode',
            capabilities: {
              remoteSearch: true,
              dailyChallenge: false,
              authentication: true,
              submission: true,
            },
            searchProblems: async () => [],
            getProblem: async () => makeRemoteDetail(),
          },
          auth: {
            isAuthenticated: async () => true,
            loginInteractive: async () => {},
            logout: async () => {},
          },
          submission: { submitSolution: submitSpy },
        });

        const res = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
          submit: { createProviderRegistry: () => customRegistry },
        });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain(scenario.expectedCode);
        if (scenario.expectedText) {
          expect(res.stderr).toContain(scenario.expectedText);
          expect(res.stderr).toContain('LeetCode');
        }
        expect(submitSpy).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('mutation safety', () => {
    it('never mutates workspace config, state, problem/approach metadata, submissions manifest, or files on success or failure', async () => {
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        javaCode: 'class Solution { public int[] twoSum(int[] nums, int target) { return new int[]{0,1}; } }\n',
      });

      // Pre-populate an existing promoted submission for brute-force so we verify manifest and submissions/ are untouched
      const sm = new SubmissionManager(
        setup.storage,
        new ProblemManager(setup.ws, setup.storage),
        new ApproachManager(setup.storage, new ProblemManager(setup.ws, setup.storage)),
      );
      await sm.promoteApproach({
        problemIdentifier: setup.problemId,
        approachName: 'brute-force',
        language: 'java',
      });

      const beforeSnapshot = await snapshotWorkspaceTree(setup.ws);

      const store = new FakeCredentialStore();
      seedCredentials(store);
      const successFetch = vi.fn<FetchLike>(async () =>
        new Response(JSON.stringify({ submission_id: 778899 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      // Submit explicit non-active approach ('brute-force') and explicit problem ID
      const okRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', String(setup.problemId), '--approach', 'brute-force'],
        {
          submit: {
            fetch: successFetch,
            createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
          },
        },
      );
      expect(okRes.exitCode).toBe(0);

      const afterSuccessSnapshot = await snapshotWorkspaceTree(setup.ws);
      expect(afterSuccessSnapshot).toEqual(beforeSnapshot);

      // Also verify on failed submission
      const failFetch = vi.fn<FetchLike>(async () => {
        throw new Error('network error');
      });
      const failRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          fetch: failFetch,
          createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
        },
      });
      expect(failRes.exitCode).toBe(1);

      const afterFailSnapshot = await snapshotWorkspaceTree(setup.ws);
      expect(afterFailSnapshot).toEqual(beforeSnapshot);

      // Explicitly verify key metadata files exist and were not modified
      expect(
        await stat(path.join(setup.ws, LEETX_DIR_NAME, CONFIG_FILE_NAME)),
      ).toBeDefined();
      expect(
        await stat(path.join(setup.ws, LEETX_DIR_NAME, LANGUAGES_FILE_NAME)),
      ).toBeDefined();
      expect(
        await stat(path.join(setup.problemDir, PROBLEM_FILE_NAME)),
      ).toBeDefined();
      expect(
        await stat(path.join(setup.problemDir, 'approaches', 'optimal', APPROACH_FILE_NAME)),
      ).toBeDefined();
      expect(
        await stat(path.join(setup.problemDir, 'submissions', SUBMISSION_MANIFEST_FILE_NAME)),
      ).toBeDefined();
    });
  });

  describe('Phase 4.4.3C hardening and additional edge cases', () => {
    it('rejects traversal, absolute, and separator-containing entryFile values without mutating workspace', async () => {
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        javaCode: 'class Solution {}\n',
      });
      const approachDir = path.join(setup.problemDir, 'approaches', 'optimal');
      const approachJsonPath = path.join(approachDir, APPROACH_FILE_NAME);
      const originalApproachRaw = await readFile(approachJsonPath, 'utf8');
      const parsedApproach = JSON.parse(originalApproachRaw) as {
        languages: Record<string, { entryFile: string; status: string; leetcodeAccepted: boolean }>;
      };

      const submitSpy = vi.fn();
      const registry = new ProviderRegistry();
      registry.register({
        problem: {
          id: 'leetcode',
          displayName: 'LeetCode',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: true,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        auth: {
          isAuthenticated: async () => true,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: { submitSolution: submitSpy },
      });

      const unsafeEntryFiles = [
        '../secret.java',
        '..\\secret.java',
        'sub/Solution.java',
        'sub\\Solution.java',
        '/etc/passwd',
        'C:\\Solution.java',
        'C:Solution.java',
        'Solution\0.java',
        '',
        '   ',
      ];

      for (const badEntry of unsafeEntryFiles) {
        // 1. Tampered approach.json on disk -> rejected at schema/storage validation
        const tampered = structuredClone(parsedApproach);
        tampered.languages['java']!.entryFile = badEntry;
        await writeFile(approachJsonPath, JSON.stringify(tampered, null, 2), 'utf8');

        const cliDiskRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
          submit: { createProviderRegistry: () => registry },
        });
        expect(cliDiskRes.exitCode).toBe(1);
        expect(cliDiskRes.stderr).toContain('STORAGE_CORRUPTION');
        expect(cliDiskRes.stdout).toBe('');

        // 2. Unvalidated storage backend -> rejected by ApproachManager.resolveSolutionFile with UNSAFE_PATH
        const unvalidatedStorage = new JsonStorageBackend(setup.ws);
        vi.spyOn(unvalidatedStorage, 'readApproach').mockResolvedValueOnce(
          tampered as unknown as Awaited<ReturnType<JsonStorageBackend['readApproach']>>,
        );
        const pm = new ProblemManager(setup.ws, unvalidatedStorage);
        const am = new ApproachManager(unvalidatedStorage, pm);
        const err = await am
          .resolveSolutionFile({
            problemIdentifier: setup.problemId,
            approachName: 'optimal',
            language: 'java',
            createLanguageIfMissing: false,
          })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(LeetxError);
        expect((err as LeetxError).code).toBe('UNSAFE_PATH');
      }

      // Restore original approach.json and verify no extra files were created
      await writeFile(approachJsonPath, originalApproachRaw, 'utf8');
      expect(submitSpy).not.toHaveBeenCalled();
    });

    it('rejects symlink targets and directory targets, and accepts valid regular solution files without workspace mutation', async () => {
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        javaCode: 'class Solution { int ok = 1; }\n',
      });

      const secretOutside = path.join(setup.ws, 'outside-secret.txt');
      await writeFile(secretOutside, 'TOP_SECRET_OUTSIDE_CONTENT\n', 'utf8');

      const submitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: '555001',
        status: 'pending',
      }));
      const registry = new ProviderRegistry();
      registry.register({
        problem: {
          id: 'leetcode',
          displayName: 'LeetCode',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: true,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        auth: {
          isAuthenticated: async () => true,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: { submitSolution: submitSpy },
      });

      // 1. Valid regular solution file succeeds via resolveSolutionFile, readRegularFileSafely, and CLI
      const am = new ApproachManager(setup.storage, new ProblemManager(setup.ws, setup.storage));
      const resolvedOk = await am.resolveSolutionFile({
        problemIdentifier: setup.problemId,
        approachName: 'optimal',
        language: 'java',
        createLanguageIfMissing: false,
      });
      expect(
        await readRegularFileSafely(resolvedOk.filePath, {
          expectedDir: path.dirname(resolvedOk.filePath),
        }),
      ).toBe('class Solution { int ok = 1; }\n');

      const validRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: { createProviderRegistry: () => registry },
      });
      expect(validRes.exitCode).toBe(0);
      expect(submitSpy).toHaveBeenCalledTimes(1);

      // 2. Replace Solution.java with a symlink -> rejected in resolveSolutionFile, readRegularFileSafely, and CLI
      submitSpy.mockClear();
      await unlink(setup.optimalJavaPath);
      await symlink(secretOutside, setup.optimalJavaPath);

      const snapshotSymlink = await snapshotWorkspaceTree(setup.ws);

      const symlinkResolveErr = await am
        .resolveSolutionFile({
          problemIdentifier: setup.problemId,
          approachName: 'optimal',
          language: 'java',
          createLanguageIfMissing: false,
        })
        .catch((e: unknown) => e);
      expect(symlinkResolveErr).toBeInstanceOf(LeetxError);
      expect((symlinkResolveErr as LeetxError).code).toBe('UNSAFE_PATH');

      const symlinkReadErr = await readRegularFileSafely(setup.optimalJavaPath, {
        expectedDir: path.dirname(setup.optimalJavaPath),
      }).catch((e: unknown) => e);
      expect(symlinkReadErr).toBeInstanceOf(LeetxError);
      expect((symlinkReadErr as LeetxError).code).toBe('UNSAFE_PATH');

      const symlinkCliRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: { createProviderRegistry: () => registry },
      });
      expect(symlinkCliRes.exitCode).toBe(1);
      expect(symlinkCliRes.stderr).toContain('UNSAFE_PATH');
      expect(symlinkCliRes.stdout).toBe('');
      expect(submitSpy).not.toHaveBeenCalled();
      expect(await snapshotWorkspaceTree(setup.ws)).toEqual(snapshotSymlink);

      // 3. Replace Solution.java with a directory -> rejected in resolveSolutionFile, readRegularFileSafely, and CLI
      await unlink(setup.optimalJavaPath);
      await mkdir(setup.optimalJavaPath);

      const snapshotDir = await snapshotWorkspaceTree(setup.ws);

      const dirResolveErr = await am
        .resolveSolutionFile({
          problemIdentifier: setup.problemId,
          approachName: 'optimal',
          language: 'java',
          createLanguageIfMissing: false,
        })
        .catch((e: unknown) => e);
      expect(dirResolveErr).toBeInstanceOf(LeetxError);
      expect((dirResolveErr as LeetxError).code).toBe('UNSAFE_PATH');

      const dirReadErr = await readRegularFileSafely(setup.optimalJavaPath, {
        expectedDir: path.dirname(setup.optimalJavaPath),
      }).catch((e: unknown) => e);
      expect(dirReadErr).toBeInstanceOf(LeetxError);
      expect((dirReadErr as LeetxError).code).toBe('UNSAFE_PATH');

      const dirCliRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: { createProviderRegistry: () => registry },
      });
      expect(dirCliRes.exitCode).toBe(1);
      expect(dirCliRes.stderr).toContain('UNSAFE_PATH');
      expect(dirCliRes.stdout).toBe('');
      expect(submitSpy).not.toHaveBeenCalled();
      expect(await snapshotWorkspaceTree(setup.ws)).toEqual(snapshotDir);
    });

    it('sanitizes unexpected file-read and provider exceptions while preserving LeetxError propagation', async () => {
      const secretCode = 'class Solution { String k = "SECRET_BODY_CODE_999"; }\n';
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        javaCode: secretCode,
      });

      const submitSpy = vi.fn<SubmissionProvider['submitSolution']>();
      const registry = new ProviderRegistry();
      registry.register({
        problem: {
          id: 'leetcode',
          displayName: 'LeetCode',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: true,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        auth: {
          isAuthenticated: async () => true,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: { submitSolution: submitSpy },
      });

      // 1. Unexpected file-read exception containing secrets -> sanitized SUBMISSION_FILE_READ_ERROR, no stdout
      const fileErr = Object.assign(
        new Error(`EACCES reading ${SECRET_SESSION} ${SECRET_CSRF} ${secretCode}`),
        { code: 'EACCES' },
      );
      const fileErrRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          createProviderRegistry: () => registry,
          readFile: async () => {
            throw fileErr;
          },
        },
      });
      expect(fileErrRes.exitCode).toBe(1);
      expect(fileErrRes.stderr).toContain('SUBMISSION_FILE_READ_ERROR');
      expect(fileErrRes.stderr).toContain('EACCES');
      expect(fileErrRes.stderr).not.toContain(SECRET_SESSION);
      expect(fileErrRes.stderr).not.toContain(SECRET_CSRF);
      expect(fileErrRes.stderr).not.toContain('SECRET_BODY_CODE_999');
      expect(fileErrRes.stdout).toBe('');
      expect(submitSpy).not.toHaveBeenCalled();

      // 2. Unexpected provider exception containing simulated secrets -> sanitized SUBMISSION_FAILED, no retry, no stdout
      submitSpy.mockRejectedValueOnce(
        Object.assign(
          new TypeError(
            `Cookie=LEETCODE_SESSION=${SECRET_SESSION}; x-csrftoken=${SECRET_CSRF}; Authorization: Bearer tok; body=${secretCode}`,
          ),
          { code: 'ECONNRESET' },
        ),
      );
      const providerErrRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: { createProviderRegistry: () => registry },
      });
      expect(providerErrRes.exitCode).toBe(1);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(providerErrRes.stderr).toContain('SUBMISSION_FAILED');
      expect(providerErrRes.stderr).toContain('leetcode');
      expect(providerErrRes.stderr).toContain('TypeError');
      expect(providerErrRes.stderr).toContain('ECONNRESET');
      expect(providerErrRes.stderr).not.toContain(SECRET_SESSION);
      expect(providerErrRes.stderr).not.toContain(SECRET_CSRF);
      expect(providerErrRes.stderr).not.toContain('SECRET_BODY_CODE_999');
      expect(providerErrRes.stderr).not.toContain('Bearer tok');
      expect(providerErrRes.stdout).toBe('');

      // 3. Untrusted LeetxError instances from injected deps.readFile are sanitized (never leak code or secrets)
      submitSpy.mockClear();
      const untrustedFileLeetxErr = new LeetxError(
        'UNSAFE_PATH',
        `File read leaked code=${secretCode} LEETCODE_SESSION=${SECRET_SESSION} csrftoken=${SECRET_CSRF}`,
        3,
      );
      const untrustedFileErrRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: {
          createProviderRegistry: () => registry,
          readFile: async () => {
            throw untrustedFileLeetxErr;
          },
        },
      });
      expect(untrustedFileErrRes.exitCode).toBe(1);
      expect(untrustedFileErrRes.stderr).toContain('SUBMISSION_FILE_READ_ERROR');
      expect(untrustedFileErrRes.stderr).not.toContain('SECRET_BODY_CODE_999');
      expect(untrustedFileErrRes.stderr).not.toContain(SECRET_SESSION);
      expect(untrustedFileErrRes.stderr).not.toContain(SECRET_CSRF);
      expect(untrustedFileErrRes.stderr).not.toContain('File read leaked');
      expect(untrustedFileErrRes.stdout).toBe('');
      expect(submitSpy).not.toHaveBeenCalled();

      // 4. Untrusted LeetxError from custom provider containing code or credentials is sanitized
      submitSpy.mockClear();
      submitSpy.mockRejectedValueOnce(
        new LeetxError('LEAKED_CODE_ERR', `Compile failed on ${secretCode}`, 2),
      );
      const leakedCodeRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: { createProviderRegistry: () => registry },
      });
      expect(leakedCodeRes.exitCode).toBe(1);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(leakedCodeRes.stderr).toContain('SUBMISSION_FAILED');
      expect(leakedCodeRes.stderr).toContain('code=LEAKED_CODE_ERR');
      expect(leakedCodeRes.stderr).not.toContain('SECRET_BODY_CODE_999');
      expect(leakedCodeRes.stderr).not.toContain('Compile failed on');
      expect(leakedCodeRes.stdout).toBe('');

      submitSpy.mockClear();
      submitSpy.mockRejectedValueOnce(
        new LeetxError(
          'LEAKED_CRED_ERR',
          `Rejected with LEETCODE_SESSION=secret-value csrftoken=${SECRET_CSRF}`,
          2,
        ),
      );
      const leakedCredRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
        submit: { createProviderRegistry: () => registry },
      });
      expect(leakedCredRes.exitCode).toBe(1);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(leakedCredRes.stderr).toContain('SUBMISSION_FAILED');
      expect(leakedCredRes.stderr).not.toContain('secret-value');
      expect(leakedCredRes.stderr).not.toContain(SECRET_CSRF);
      expect(leakedCredRes.stderr).not.toContain('LEETCODE_SESSION=');
      expect(leakedCredRes.stdout).toBe('');

      // 5. Known internal error types reconstruct canonical safe CLI errors even if constructed with secrets
      for (const scenario of [
        {
          error: new AuthenticationRequiredError(`LEETCODE_SESSION=secret-value ${secretCode}`),
          expectedCode: 'AUTH_REQUIRED',
          expectedText: 'LeetCode authentication is required. Run "leetx auth login" first.',
        },
        {
          error: new SessionExpiredError(`LEETCODE_SESSION=secret-value ${secretCode}`),
          expectedCode: 'AUTH_SESSION_EXPIRED',
          expectedText: 'LeetCode session has expired or signed out. Run "leetx auth login" to re-authenticate.',
        },
        {
          error: new KeychainUnavailableError('read', `LEETCODE_SESSION=secret-value ${secretCode}`),
          expectedCode: 'KEYCHAIN_UNAVAILABLE',
          expectedText: 'OS credential store is unavailable or locked during credential read.',
        },
        {
          error: new RemoteChallengeError('custom-provider', `LEETCODE_SESSION=secret-value ${secretCode}`, 403),
          expectedCode: 'REMOTE_CHALLENGE',
          expectedText: 'Remote provider "leetcode" blocked the request with an anti-bot or Cloudflare challenge.',
        },
        {
          error: new RemoteRateLimitError('custom-provider', `LEETCODE_SESSION=secret-value ${secretCode}`, 429),
          expectedCode: 'REMOTE_RATE_LIMITED',
          expectedText: 'Remote provider "leetcode" rate-limited the request.',
        },
        {
          error: new RemoteProviderUnavailableError('custom-provider', `LEETCODE_SESSION=secret-value ${secretCode}`, 503),
          expectedCode: 'REMOTE_PROVIDER_UNAVAILABLE',
          expectedText: 'Remote provider "leetcode" is currently unavailable (HTTP 503).',
        },
        {
          error: new RemoteSubmissionError('custom-provider', `Server response contained ${secretCode}`),
          expectedCode: 'REMOTE_SUBMISSION_ERROR',
          expectedText: 'Remote provider "leetcode" rejected the submission.',
        },
        {
          error: new RemoteSubmissionError('leetcode', `LEETCODE_SESSION=secret-value ${secretCode}`),
          expectedCode: 'REMOTE_SUBMISSION_ERROR',
          expectedText: 'Remote provider "leetcode" rejected the submission.',
        },
      ]) {
        submitSpy.mockClear();
        submitSpy.mockRejectedValueOnce(scenario.error);
        const trustedRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
          submit: { createProviderRegistry: () => registry },
        });
        expect(trustedRes.exitCode).toBe(1);
        expect(submitSpy).toHaveBeenCalledTimes(1);
        expect(trustedRes.stderr).toContain(`Error [${scenario.expectedCode}]: ${scenario.expectedText}`);
        expect(trustedRes.stderr).not.toContain('custom-provider');
        expect(trustedRes.stderr).not.toContain('SECRET_BODY_CODE_999');
        expect(trustedRes.stderr).not.toContain('secret-value');
        expect(trustedRes.stderr).not.toContain('Server response contained');
        expect(trustedRes.stderr).not.toContain('LEETCODE_SESSION=');
        expect(trustedRes.stdout).toBe('');
      }

      // 6. RemoteSubmissionOutcomeUnknownError always reconstructs canonical guidance, never retaining arbitrary messages or invalid HTTP status
      for (const unknownScenario of [
        {
          label: 'guidance + submitted code',
          error: new RemoteSubmissionOutcomeUnknownError(
            'leetcode',
            `Check your remote submissions before attempting another submission. ${secretCode}`,
            504,
          ),
          expectedProvider: 'LeetCode',
          expectedStatusText: 'HTTP 504',
          forbidden: ['SECRET_BODY_CODE_999'],
        },
        {
          label: 'guidance + session and CSRF credentials',
          error: new RemoteSubmissionOutcomeUnknownError(
            'leetcode',
            `Check your remote submissions before attempting another submission. LEETCODE_SESSION=secret-value csrftoken=${SECRET_CSRF}`,
            502,
          ),
          expectedProvider: 'LeetCode',
          expectedStatusText: 'HTTP 502',
          forbidden: ['secret-value', SECRET_CSRF, 'LEETCODE_SESSION='],
        },
        {
          label: 'spoofed providerId + raw response body + invalid HTTP status (999)',
          error: new RemoteSubmissionOutcomeUnknownError(
            'custom-judge',
            '{"raw":"internal_stack_trace_leak"}',
            999,
          ),
          expectedProvider: 'LeetCode',
          expectedStatusText: undefined,
          forbidden: ['custom-judge', 'internal_stack_trace_leak', '999', 'HTTP'],
        },
        {
          label: 'invalid non-integer/out-of-range HTTP status (99)',
          error: new RemoteSubmissionOutcomeUnknownError(
            'leetcode',
            `Raw body LEETCODE_SESSION=secret-value ${secretCode}`,
            99,
          ),
          expectedProvider: 'LeetCode',
          expectedStatusText: undefined,
          forbidden: ['secret-value', 'SECRET_BODY_CODE_999', 'Raw body', '99', 'HTTP'],
        },
      ]) {
        submitSpy.mockClear();
        submitSpy.mockRejectedValueOnce(unknownScenario.error);
        const unknownLeakRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
          submit: { createProviderRegistry: () => registry },
        });
        expect(unknownLeakRes.exitCode, unknownScenario.label).toBe(1);
        expect(submitSpy, unknownScenario.label).toHaveBeenCalledTimes(1);
        expect(unknownLeakRes.stderr, unknownScenario.label).toContain(
          'REMOTE_SUBMISSION_OUTCOME_UNKNOWN',
        );
        expect(unknownLeakRes.stderr, unknownScenario.label).toContain(
          unknownScenario.expectedProvider,
        );
        expect(unknownLeakRes.stderr, unknownScenario.label).toContain(
          'Check your remote submissions before attempting another submission.',
        );
        if (unknownScenario.expectedStatusText) {
          expect(unknownLeakRes.stderr, unknownScenario.label).toContain(
            unknownScenario.expectedStatusText,
          );
        }
        for (const forbidden of unknownScenario.forbidden) {
          expect(unknownLeakRes.stderr, unknownScenario.label).not.toContain(forbidden);
        }
        expect(unknownLeakRes.stdout, unknownScenario.label).toBe('');
      }

      // 7. Custom provider throwing an error claiming a different providerId ("leetcode") cannot spoof reported provider identity
      const customWs = await initWorkspace('local', 'java');
      const customPm = new ProblemManager(customWs, new JsonStorageBackend(customWs));
      const customAm = new ApproachManager(new JsonStorageBackend(customWs), customPm);
      const customHydrated = await customPm.hydrateRemoteProblem({
        provider: 'custom-judge',
        externalId: 'cj-1',
        detail: makeRemoteDetail({ id: 1, frontendId: '1', slug: 'two-sum', title: 'Two Sum' }),
        activate: true,
      });
      const customAdded = await customAm.addApproach({
        problemIdentifier: customHydrated.workspaceId,
        name: 'optimal',
        language: 'java',
        activate: true,
      });
      await writeFile(customAdded.solutionFilePath, 'class Solution { int x = 1; }\n', 'utf8');

      const spoofSpy = vi.fn<SubmissionProvider['submitSolution']>();
      const customJudgeRegistry = new ProviderRegistry();
      customJudgeRegistry.register({
        problem: {
          id: 'custom-judge',
          displayName: 'Custom Judge',
          capabilities: {
            remoteSearch: false,
            dailyChallenge: false,
            authentication: false,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        submission: { submitSolution: spoofSpy },
      });

      for (const spoofedScenario of [
        {
          error: new RemoteSubmissionError('leetcode', 'spoofed'),
          expectedCode: 'REMOTE_SUBMISSION_ERROR',
          expectedText: 'Remote provider "custom-judge" rejected the submission.',
        },
        {
          error: new RemoteProviderUnavailableError('leetcode', 'spoofed', 502),
          expectedCode: 'REMOTE_PROVIDER_UNAVAILABLE',
          expectedText: 'Remote provider "custom-judge" is currently unavailable (HTTP 502).',
        },
        {
          error: new RemoteSubmissionOutcomeUnknownError('leetcode', 'spoofed', 504),
          expectedCode: 'REMOTE_SUBMISSION_OUTCOME_UNKNOWN',
          expectedText:
            'Submission outcome unknown: the submission may have reached custom-judge (HTTP 504). Check your remote submissions before attempting another submission.',
        },
      ]) {
        spoofSpy.mockClear();
        spoofSpy.mockRejectedValueOnce(spoofedScenario.error);
        const spoofRes = await invokeSubmitCli(
          ['-w', customWs, 'submit', '--provider', 'custom-judge'],
          { submit: { createProviderRegistry: () => customJudgeRegistry } },
        );
        expect(spoofRes.exitCode).toBe(1);
        expect(spoofSpy).toHaveBeenCalledTimes(1);
        expect(spoofRes.stderr).toContain(`Error [${spoofedScenario.expectedCode}]: ${spoofedScenario.expectedText}`);
        expect(spoofRes.stderr.toLowerCase()).not.toContain('leetcode');
        expect(spoofRes.stdout).toBe('');
      }
    });

    it('rejects local provider before consulting a custom registry that omits local', async () => {
      const setup = await setupHydratedWorkspace({ defaultProvider: 'local' });
      const customSubmitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: 'cg-100',
        status: 'pending',
      }));
      const registryWithoutLocal = new ProviderRegistry();
      registryWithoutLocal.register({
        problem: {
          id: 'custom-judge',
          displayName: 'Custom Judge',
          capabilities: {
            remoteSearch: false,
            dailyChallenge: false,
            authentication: false,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        submission: { submitSolution: customSubmitSpy },
      });
      const getSubmissionSpy = vi.spyOn(registryWithoutLocal, 'getSubmissionProvider');

      // Local rejected before registry.getSubmissionProvider()
      const localRes = await invokeSubmitCli(['-w', setup.ws, 'submit', '--provider', 'local'], {
        submit: { createProviderRegistry: () => registryWithoutLocal },
      });
      expect(localRes.exitCode).toBe(1);
      expect(localRes.stderr).toContain('PROVIDER_CAPABILITY_UNSUPPORTED');
      expect(getSubmissionSpy).not.toHaveBeenCalled();

      // Unknown provider still rejects with PROVIDER_NOT_FOUND
      const missingRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', '--provider', 'missing-provider'],
        { submit: { createProviderRegistry: () => registryWithoutLocal } },
      );
      expect(missingRes.exitCode).toBe(1);
      expect(missingRes.stderr).toContain('PROVIDER_NOT_FOUND');
    });

    it('supports leetcode:<externalId>, unqualified slug, mixed-case/padded --provider, receipt detail, and rejects ambiguity/corruption/uninitialized', async () => {
      const secretCode = 'class Solution { int sentinel = 42; /* ECHO_SECRET_CODE_888 */ }\n';
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'local',
        externalId: '2900',
        frontendId: '170',
        slug: 'two-sum',
        title: 'Two Sum',
        javaCode: secretCode,
      });

      const submitSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: '900111',
        status: 'pending',
        detail: 'Queued in worker pool A',
      }));
      const registry = new ProviderRegistry();
      registry.register({
        problem: {
          id: 'leetcode',
          displayName: 'LeetCode',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: true,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        auth: {
          isAuthenticated: async () => true,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: { submitSolution: submitSpy },
      });

      // 1. Submit by leetcode:<externalId> + mixed-case/padded --provider; unsafe receipt.detail is omitted
      const byExternalId = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', 'leetcode:2900', '--provider', '  LeetCode  '],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(byExternalId.exitCode).toBe(0);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy.mock.calls[0]![0].problem).toEqual({
        externalId: '2900',
        slug: 'two-sum',
      });
      expect(byExternalId.stdout).toContain('Provider:     leetcode');
      expect(byExternalId.stdout).toContain('Problem:      170 - Two Sum');
      expect(byExternalId.stdout).toContain('Submission:   900111');
      expect(byExternalId.stdout).toContain('Status:       Pending');
      expect(byExternalId.stdout).not.toContain('Queued in worker pool A');
      expect(byExternalId.stdout).not.toContain('Details:');

      // 1b. Provider receipt detail containing submitted code or credential-like text is never printed
      submitSpy.mockResolvedValueOnce({
        submissionId: '900112',
        status: 'pending',
        detail: `Echoed code: ${secretCode}`,
      });
      const detailWithCodeRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', 'leetcode:2900', '--provider', 'leetcode'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(detailWithCodeRes.exitCode).toBe(0);
      expect(detailWithCodeRes.stdout).toContain('Submission:   900112');
      expect(detailWithCodeRes.stdout).toContain('Status:       Pending');
      expect(detailWithCodeRes.stdout).toContain('Submission was sent successfully.');
      expect(detailWithCodeRes.stdout).not.toContain('ECHO_SECRET_CODE_888');
      expect(detailWithCodeRes.stdout).not.toContain('Echoed code:');
      expect(detailWithCodeRes.stdout).not.toContain('Details:');

      submitSpy.mockResolvedValueOnce({
        submissionId: '900113',
        status: 'pending',
        detail: `LEETCODE_SESSION=secret-value csrftoken=${SECRET_CSRF}`,
      });
      const detailWithCredRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', 'leetcode:2900', '--provider', 'leetcode'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(detailWithCredRes.exitCode).toBe(0);
      expect(detailWithCredRes.stdout).toContain('Submission:   900113');
      expect(detailWithCredRes.stdout).toContain('Status:       Pending');
      expect(detailWithCredRes.stdout).toContain('Submission was sent successfully.');
      expect(detailWithCredRes.stdout).not.toContain('secret-value');
      expect(detailWithCredRes.stdout).not.toContain(SECRET_CSRF);
      expect(detailWithCredRes.stdout).not.toContain('LEETCODE_SESSION=');
      expect(detailWithCredRes.stdout).not.toContain('Details:');

      // 2. Submit by unqualified slug ("two-sum")
      submitSpy.mockClear();
      const bySlug = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', 'two-sum', '--provider', 'leetcode'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(bySlug.exitCode).toBe(0);
      expect(submitSpy).toHaveBeenCalledTimes(1);

      // 3. Ambiguous slug when local and leetcode problems share "two-sum" -> AMBIGUOUS_PROBLEM
      const pm = new ProblemManager(setup.ws, setup.storage);
      await pm.pickProblem({ id: 3, title: 'Two Sum Local', slug: 'two-sum' });
      submitSpy.mockClear();
      const ambiguousRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', 'two-sum', '--provider', 'leetcode'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(ambiguousRes.exitCode).toBe(1);
      expect(ambiguousRes.stderr).toContain('AMBIGUOUS_PROBLEM');
      expect(submitSpy).not.toHaveBeenCalled();

      // 4. End-to-end CLI redaction when simulated LeetCode server error echoes submitted code
      const store = new FakeCredentialStore();
      seedCredentials(store);
      const echoFetch = vi.fn<FetchLike>(async () =>
        new Response(
          JSON.stringify({
            error: `Compile preview rejected: ${secretCode} cookie=${SECRET_SESSION}`,
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      );
      const echoErrRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', 'leetcode:2900', '--provider', 'leetcode'],
        {
          submit: {
            fetch: echoFetch,
            createAuthService: () => new LeetCodeAuthService({ credentialStore: store }),
          },
        },
      );
      expect(echoErrRes.exitCode).toBe(1);
      expect(echoErrRes.stderr).toContain('REMOTE_SUBMISSION_ERROR');
      expect(echoErrRes.stderr).not.toContain('ECHO_SECRET_CODE_888');
      expect(echoErrRes.stderr).not.toContain(SECRET_SESSION);
      expect(echoErrRes.stdout).toBe('');

      // 5. Corrupted workspace problem.json -> STORAGE_CORRUPTION before provider/network
      await writeFile(path.join(setup.problemDir, PROBLEM_FILE_NAME), '{invalid json', 'utf8');
      const corruptRes = await invokeSubmitCli(
        ['-w', setup.ws, 'submit', 'leetcode:2900', '--provider', 'leetcode'],
        { submit: { createProviderRegistry: () => registry } },
      );
      expect(corruptRes.exitCode).toBe(1);
      expect(corruptRes.stderr).toContain('STORAGE_CORRUPTION');
      expect(submitSpy).not.toHaveBeenCalled();

      // 6. Uninitialized workspace with explicit --provider leetcode -> WORKSPACE_NOT_INITIALIZED
      const emptyDir = await makeTempDir('leetx-uninit-');
      const uninitFetch = vi.fn<FetchLike>();
      const uninitRes = await invokeSubmitCli(
        ['-w', emptyDir, 'submit', '--provider', 'leetcode'],
        { submit: { fetch: uninitFetch } },
      );
      expect(uninitRes.exitCode).toBe(1);
      expect(uninitRes.stderr).toContain('WORKSPACE_NOT_INITIALIZED');
      expect(uninitFetch).not.toHaveBeenCalled();
    });

    it('validates receipt.submissionId before printing and rejects control characters, ANSI escapes, empty, or overlong IDs without retry', async () => {
      const setup = await setupHydratedWorkspace({
        defaultProvider: 'leetcode',
        javaCode: 'class Solution { int ok = 1; }\n',
      });

      const submitSpy = vi.fn<SubmissionProvider['submitSolution']>();
      const registry = new ProviderRegistry();
      registry.register({
        problem: {
          id: 'leetcode',
          displayName: 'LeetCode',
          capabilities: {
            remoteSearch: true,
            dailyChallenge: false,
            authentication: true,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        auth: {
          isAuthenticated: async () => true,
          loginInteractive: async () => {},
          logout: async () => {},
        },
        submission: { submitSolution: submitSpy },
      });

      // 1. Valid numeric, non-numeric, and 128-char boundary submission IDs are preserved verbatim
      const maxLenId = 's'.repeat(128);
      for (const validId of ['2107390108', 'sub_abc-123:xyz', maxLenId]) {
        submitSpy.mockClear();
        submitSpy.mockResolvedValueOnce({
          submissionId: validId,
          status: 'pending',
        });
        const okRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
          submit: { createProviderRegistry: () => registry },
        });
        expect(okRes.exitCode).toBe(0);
        expect(submitSpy).toHaveBeenCalledTimes(1);
        expect(okRes.stdout).toContain(`Submission:   ${validId}`);
        expect(okRes.stdout).toContain('Status:       Pending');
        expect(okRes.stdout).toContain('Submission was sent successfully.');
        expect(okRes.stderr).toBe('');
      }

      // 2. Invalid/unsafe submission IDs fail before printing any receipt fields or success message
      //    and warn that the submission may have reached the selected provider
      const invalidCases = [
        { label: 'empty string', id: '', needle: undefined },
        { label: 'whitespace-only', id: '   ', needle: undefined },
        { label: 'leading space', id: ' 998877', needle: '998877' },
        { label: 'trailing space', id: '998877 ', needle: '998877' },
        { label: 'newline injection', id: '123\nInjected: fake', needle: 'Injected: fake' },
        { label: 'carriage return injection', id: '123\rOverwrite', needle: 'Overwrite' },
        { label: 'tab character', id: '123\tTabbed', needle: 'Tabbed' },
        { label: 'ANSI ESC sequence', id: '\x1b[31mSPOOFED_ID\x1b[0m', needle: 'SPOOFED_ID' },
        { label: '8-bit CSI escape', id: '\x9b31mCSI_SPOOF', needle: 'CSI_SPOOF' },
        { label: 'overlong > 128 chars', id: `OVERLONG_${'z'.repeat(125)}`, needle: 'OVERLONG_' },
      ];

      for (const testCase of invalidCases) {
        submitSpy.mockClear();
        submitSpy.mockResolvedValueOnce({
          submissionId: testCase.id,
          status: 'pending',
          detail: 'UNTRUSTED_RECEIPT_DETAIL_SECRET',
        });
        const badRes = await invokeSubmitCli(['-w', setup.ws, 'submit'], {
          submit: { createProviderRegistry: () => registry },
        });
        expect(badRes.exitCode, testCase.label).toBe(1);
        expect(submitSpy, testCase.label).toHaveBeenCalledTimes(1);
        expect(badRes.stderr, testCase.label).toContain('INVALID_SUBMISSION_RECEIPT');
        expect(badRes.stderr, testCase.label).toContain('Provider "leetcode"');
        expect(badRes.stderr, testCase.label).toContain(
          'the submission may have reached LeetCode. Check your remote submissions before attempting another submission.',
        );
        expect(badRes.stdout, testCase.label).toBe('');
        expect(badRes.stdout, testCase.label).not.toContain('Submission was sent successfully');
        expect(badRes.stderr, testCase.label).not.toContain('Submission was sent successfully');
        expect(badRes.stdout, testCase.label).not.toContain('UNTRUSTED_RECEIPT_DETAIL_SECRET');
        expect(badRes.stderr, testCase.label).not.toContain('UNTRUSTED_RECEIPT_DETAIL_SECRET');
        if (testCase.id.length > 0) {
          expect(badRes.stdout, testCase.label).not.toContain(testCase.id);
          expect(badRes.stderr, testCase.label).not.toContain(testCase.id);
        }
        if (testCase.needle) {
          expect(badRes.stdout, testCase.label).not.toContain(testCase.needle);
          expect(badRes.stderr, testCase.label).not.toContain(testCase.needle);
        }
      }

      // 3. Authoritative selected provider ID is used in invalid-receipt warnings for non-LeetCode providers
      const customWs = await initWorkspace('local', 'java');
      const customPm = new ProblemManager(customWs, new JsonStorageBackend(customWs));
      const customAm = new ApproachManager(new JsonStorageBackend(customWs), customPm);
      const customHydrated = await customPm.hydrateRemoteProblem({
        provider: 'custom-judge',
        externalId: 'cj-2',
        detail: makeRemoteDetail({ id: 2, frontendId: '2', slug: 'two-sum', title: 'Two Sum' }),
        activate: true,
      });
      const customAdded = await customAm.addApproach({
        problemIdentifier: customHydrated.workspaceId,
        name: 'optimal',
        language: 'java',
        activate: true,
      });
      await writeFile(customAdded.solutionFilePath, 'class Solution { int x = 1; }\n', 'utf8');

      const customSpy = vi.fn<SubmissionProvider['submitSolution']>(async () => ({
        submissionId: ' 42 ',
        status: 'pending',
      }));
      const customRegistry = new ProviderRegistry();
      customRegistry.register({
        problem: {
          id: 'custom-judge',
          displayName: 'Custom Judge',
          capabilities: {
            remoteSearch: false,
            dailyChallenge: false,
            authentication: false,
            submission: true,
          },
          searchProblems: async () => [],
          getProblem: async () => makeRemoteDetail(),
        },
        submission: { submitSolution: customSpy },
      });

      const customBadRes = await invokeSubmitCli(
        ['-w', customWs, 'submit', '--provider', 'custom-judge'],
        { submit: { createProviderRegistry: () => customRegistry } },
      );
      expect(customBadRes.exitCode).toBe(1);
      expect(customSpy).toHaveBeenCalledTimes(1);
      expect(customBadRes.stderr).toContain('INVALID_SUBMISSION_RECEIPT');
      expect(customBadRes.stderr).toContain(
        'Provider "custom-judge" returned a submission ID with leading or trailing whitespace; the submission may have reached custom-judge. Check your remote submissions before attempting another submission.',
      );
      expect(customBadRes.stderr.toLowerCase()).not.toContain('leetcode');
      expect(customBadRes.stdout).toBe('');
    });
  });
});
