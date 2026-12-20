import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPROACH_FILE_NAME,
  CURRENT_SCHEMA_VERSION,
  PROBLEM_FILE_NAME,
  SUBMISSION_MANIFEST_FILE_NAME,
  TEST_RESULTS_FILE_NAME,
} from '../../src/config/defaults.js';
import { TestSuiteFileSchema } from '../../src/config/schema.js';
import { ApproachManager } from '../../src/core/approach-manager.js';
import {
  LeetxError,
  SetupRollbackError,
  StorageCorruptionError,
  TransactionRollbackError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import {
  computeExamplesFingerprint,
  computeProblemMetadataFingerprint,
  SetupManager,
  type SetupPlan,
} from '../../src/core/setup-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { createDefaultLanguageRegistry } from '../../src/languages/registry.js';
import { parseValidatedJsonText, pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { ExecutionEngine } from '../../src/testing/engine.js';
import { LeetxTestRunner } from '../../src/testing/test-runner.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'leetx-local-harden-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeWorkspace() {
  const root = await makeTempDir('leetx-ws-');
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage);
  const approaches = new ApproachManager(storage, problems);
  const submissions = new SubmissionManager(storage, problems, approaches);
  const testCases = new TestCaseManager(storage, problems);
  const setup = new SetupManager({
    workspaceRoot: root,
    storage,
    problemManager: problems,
    testCaseManager: testCases,
  });
  await workspace.initWorkspace({ defaultLanguage: 'python3' });
  return { root, storage, workspace, problems, approaches, submissions, testCases, setup };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Phase 4.4.5G — Local Workspace Filesystem Hardening', () => {
  it('F-01: rejects symlinked submissions/ with missing manifest and symlinked submission leaf on overwrite', async () => {
    const outsideDir = await makeTempDir('leetx-ext-sub-');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideSecret, 'EXTERNAL_SECRET_CONTENT', 'utf8');

    // 1. Symlinked submissions/ with missing manifest.json
    const ws1 = await makeWorkspace();
    const picked1 = await ws1.problems.pickProblem({ id: 1, title: 'Two Sum' });
    await ws1.approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
      activate: true,
    });
    const submissionsDir1 = path.join(picked1.problemDir, 'submissions');
    await rm(submissionsDir1, { recursive: true, force: true });
    await symlink(outsideDir, submissionsDir1);

    await expect(
      ws1.submissions.promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    expect(await readdir(outsideDir)).toEqual(['secret.txt']);
    expect(await pathExists(path.join(outsideDir, SUBMISSION_MANIFEST_FILE_NAME))).toBe(false);

    // 2. Normal promotion + overwrite still work; symlinked leaf with overwrite=true is rejected
    const ws2 = await makeWorkspace();
    const picked2 = await ws2.problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await ws2.approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
      activate: true,
    });
    await writeFile(added.solutionFilePath, 'def two_sum(): return [0, 1]\n', 'utf8');

    const promoted = await ws2.submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
    });
    expect(await readFile(promoted.submissionFilePath, 'utf8')).toContain('two_sum');

    // Valid overwrite works
    await writeFile(added.solutionFilePath, 'def two_sum(): return [1, 2]\n', 'utf8');
    const overwritten = await ws2.submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      overwrite: true,
    });
    expect(overwritten.overwritten).toBe(true);
    expect(await readFile(overwritten.submissionFilePath, 'utf8')).toContain('[1, 2]');

    // Replace submission leaf with symlink -> overwrite rejects without reading or modifying outsideSecret
    await unlink(promoted.submissionFilePath);
    await symlink(outsideSecret, promoted.submissionFilePath);

    const err = await ws2.submissions
      .promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        overwrite: true,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LeetxError);
    expect((err as LeetxError).code).toBe('UNSAFE_PATH');
    expect(String(err)).not.toContain('EXTERNAL_SECRET_CONTENT');
    expect(await readFile(outsideSecret, 'utf8')).toBe('EXTERNAL_SECRET_CONTENT');
    expect(await pathExists(path.join(picked2.problemDir, 'submissions', SUBMISSION_MANIFEST_FILE_NAME))).toBe(
      true,
    );
  });

  it('F-06: prevents SubmissionManager rollback from touching external files when submissions/ becomes a symlink mid-promotion', async () => {
    const outsideSub = await makeTempDir('leetx-ext-sub-rb-');
    const fakeLangDir = path.join(outsideSub, 'python3');
    await mkdir(fakeLangDir, { recursive: true });
    const fakeManifest = path.join(outsideSub, SUBMISSION_MANIFEST_FILE_NAME);
    const fakeSolution = path.join(fakeLangDir, 'solution.py');
    await writeFile(fakeManifest, 'OUTSIDE_MANIFEST_SENTINEL', 'utf8');
    await writeFile(fakeSolution, 'OUTSIDE_SOLUTION_SENTINEL', 'utf8');

    const { root, storage, problems, approaches, submissions } = await makeWorkspace();
    const picked = await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
      activate: true,
    });
    await writeFile(added.solutionFilePath, 'def f(): return 1\n', 'utf8');

    const submissionsDir = path.join(picked.problemDir, 'submissions');
    const backupSubmissionsDir = path.join(picked.problemDir, 'submissions.backup');
    const originalErr = new Error('Simulated writeApproach failure during promotion');
    vi.spyOn(storage, 'writeApproach').mockImplementationOnce(async () => {
      await rename(submissionsDir, backupSubmissionsDir);
      await symlink(outsideSub, submissionsDir);
      throw originalErr;
    });

    const err = await submissions
      .promoteApproach({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TransactionRollbackError);
    const rb = err as TransactionRollbackError;
    expect(rb.originalError).toBe(originalErr);
    expect(
      rb.rollbackFailures.some(
        (f) => f.error instanceof LeetxError && f.error.code === 'UNSAFE_PATH',
      ),
    ).toBe(true);
    expect(rb.message).not.toContain(outsideSub);
    expect(await readFile(fakeManifest, 'utf8')).toBe('OUTSIDE_MANIFEST_SENTINEL');
    expect(await readFile(fakeSolution, 'utf8')).toBe('OUTSIDE_SOLUTION_SENTINEL');
    expect(root).toBeTruthy();
  });

  it('F-02: rejects symlinked tests/ in readTestResults and appendTestResult when results.json is absent while preserving normal behavior', async () => {
    const outsideTests = await makeTempDir('leetx-ext-tests-');
    const { storage, problems } = await makeWorkspace();
    const picked = await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const testsDir = path.join(picked.problemDir, 'tests');

    const record = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      approachName: 'hashmap',
      languageId: 'python3',
      suiteKind: 'examples' as const,
      passedCount: 1,
      totalCount: 1,
      totalDurationMs: 12,
      ranAt: '2026-12-20T12:00:00.000Z',
    };

    // Normal missing -> [] and append -> persists
    expect(await storage.readTestResults(testsDir)).toEqual([]);
    await storage.appendTestResult(testsDir, record);
    expect(await storage.readTestResults(testsDir)).toEqual([record]);

    // Replace tests/ with symlink to empty outsideTests -> both reject with UNSAFE_PATH
    await rm(testsDir, { recursive: true, force: true });
    await symlink(outsideTests, testsDir);

    await expect(storage.readTestResults(testsDir)).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    await expect(storage.appendTestResult(testsDir, record)).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });
    expect(await pathExists(path.join(outsideTests, TEST_RESULTS_FILE_NAME))).toBe(false);
    expect(await readdir(outsideTests)).toEqual([]);
  });

  it('F-03: rejects crafted external existingProblem.problemDir and blocks SetupManager create rollback through symlinked problems/', async () => {
    const outsideWs = await makeWorkspace();
    const outsidePicked = await outsideWs.problems.pickProblem({ id: 1, title: 'Outside Problem' });
    const outsideMeta = outsidePicked.metadata;
    const outsideExamples = await outsideWs.storage.readTestCases(
      path.join(outsidePicked.problemDir, 'tests'),
      'examples',
    );
    const outsideMetaBefore = await readFile(
      path.join(outsidePicked.problemDir, PROBLEM_FILE_NAME),
      'utf8',
    );

    const ws = await makeWorkspace();
    const craftedPlan: SetupPlan = {
      parsed: {
        problemId: 1,
        title: 'Overwrite Outside',
        difficulty: 'easy',
        tags: [],
        constraints: [],
        description: '',
        suggestsUnorderedArray: false,
        comparisonMode: 'exact',
        signature: {
          kind: 'function',
          methodName: 'solve',
          params: [],
          returnType: 'int',
        },
        examples: [],
      },
      existingProblem: {
        problemDir: outsidePicked.problemDir,
        metadata: outsideMeta,
        existingExampleCount: outsideExamples.cases.length,
        metadataFingerprint: computeProblemMetadataFingerprint(outsideMeta),
        examplesFingerprint: computeExamplesFingerprint(outsideExamples),
      },
    };

    await expect(
      ws.setup.applySetup(craftedPlan, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    expect(await readFile(path.join(outsidePicked.problemDir, PROBLEM_FILE_NAME), 'utf8')).toBe(
      outsideMetaBefore,
    );

    // Create rollback: swap <ws>/problems -> symlink to outsideProblems containing 0002-new-problem
    const outsideProblems = await makeTempDir('leetx-ext-setup-probs-');
    const externalKeepDir = path.join(outsideProblems, '0002-new-problem');
    await mkdir(externalKeepDir, { recursive: true });
    const externalKeepFile = path.join(externalKeepDir, 'keep.txt');
    await writeFile(externalKeepFile, 'OUTSIDE_KEEP', 'utf8');

    const rbWs = await makeWorkspace();
    const rbProblemsRoot = path.join(rbWs.root, 'problems');
    const rbProblemsBackup = path.join(rbWs.root, 'problems.backup');
    const rbErr = new Error('Simulated setProblemSignature failure');
    vi.spyOn(rbWs.testCases, 'setProblemSignature').mockImplementationOnce(async () => {
      await rename(rbProblemsRoot, rbProblemsBackup);
      await symlink(outsideProblems, rbProblemsRoot);
      throw rbErr;
    });

    const newPlan = await rbWs.setup.previewSetup({
      problemId: 2,
      rawText: [
        '2. New Problem',
        'Easy',
        'Example 1:',
        'Input: x = 1',
        'Output: 1',
        '```java',
        'class Solution {',
        '    public int solve(int x) {',
        '        return x;',
        '    }',
        '}',
        '```',
      ].join('\n'),
    });
    const caught = await rbWs.setup.applySetup(newPlan).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(SetupRollbackError);
    const srb = caught as SetupRollbackError;
    expect(srb.originalError).toBe(rbErr);
    expect(
      srb.rollbackFailures.some(
        (f) => f.error instanceof LeetxError && f.error.code === 'UNSAFE_PATH',
      ),
    ).toBe(true);
    expect(srb.message).not.toContain(outsideProblems);
    expect(await readFile(externalKeepFile, 'utf8')).toBe('OUTSIDE_KEEP');
  });

  it('F-04: rejects symlinked approaches/ directory during direct ApproachManager.resolveSolutionFile()', async () => {
    const outsideApproaches = await makeTempDir('leetx-ext-approaches-');
    const extApproachDir = path.join(outsideApproaches, 'hashmap');
    const extLangDir = path.join(extApproachDir, 'python3');
    await mkdir(extLangDir, { recursive: true });
    const extSolution = path.join(extLangDir, 'solution.py');
    await writeFile(extSolution, 'def two_sum(): return []\n', 'utf8');
    await writeFile(
      path.join(extApproachDir, APPROACH_FILE_NAME),
      JSON.stringify({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        name: 'hashmap',
        displayName: 'Hash Map',
        summary: '',
        languages: {
          python3: { entryFile: 'solution.py', status: 'stub', leetcodeAccepted: false },
        },
        mistakes: [],
        isSubmissionCandidate: false,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      }),
      'utf8',
    );

    const { problems, approaches } = await makeWorkspace();
    const picked = await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const approachesDir = path.join(picked.problemDir, 'approaches');
    await rm(approachesDir, { recursive: true, force: true });
    await symlink(outsideApproaches, approachesDir);

    await expect(
      approaches.resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: false,
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  });

  it('F-05: rejects symlinked solution file swapped between resolveSolutionFile() and test-runner validation read', async () => {
    const outsideDir = await makeTempDir('leetx-ext-runner-');
    const outsideSecret = path.join(outsideDir, 'secret.py');
    await writeFile(outsideSecret, 'SECRET_RUNNER_CONTENT = 42\n', 'utf8');

    const { storage, problems, approaches, testCases } = await makeWorkspace();
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await testCases.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSum',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
    });
    await testCases.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[2,7],9]',
      expectedJson: '[0,1]',
    });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
      activate: true,
    });

    const origResolve = approaches.resolveSolutionFile.bind(approaches);
    vi.spyOn(approaches, 'resolveSolutionFile').mockImplementationOnce(async (input) => {
      const resolved = await origResolve(input);
      await unlink(resolved.filePath);
      await symlink(outsideSecret, resolved.filePath);
      return resolved;
    });

    const runner = new LeetxTestRunner({
      storage,
      problemManager: problems,
      approachManager: approaches,
      testCaseManager: testCases,
      registry: createDefaultLanguageRegistry(),
    });

    const err = await runner
      .runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'python3' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LeetxError);
    expect((err as LeetxError).code).toBe('UNSAFE_PATH');
    expect(String(err)).not.toContain('SECRET_RUNNER_CONTENT');
  });

  it('F-07: parseValidatedJsonText parses valid JSON text and throws StorageCorruptionError without I/O', () => {
    const parsed = parseValidatedJsonText(
      JSON.stringify({ schemaVersion: CURRENT_SCHEMA_VERSION, cases: [] }),
      '/virtual/examples.json',
      TestSuiteFileSchema,
    );
    expect(parsed.cases).toEqual([]);

    expect(() =>
      parseValidatedJsonText('{broken', '/virtual/examples.json', TestSuiteFileSchema),
    ).toThrow(StorageCorruptionError);

    expect(() =>
      parseValidatedJsonText(
        JSON.stringify({ schemaVersion: 999, cases: [] }),
        '/virtual/examples.json',
        TestSuiteFileSchema,
      ),
    ).toThrow(StorageCorruptionError);
  });

  it('ApproachManager rollback blocks metadata restoration when approachDir becomes a symlink mid-transaction', async () => {
    const outsideApproachDir = await makeTempDir('leetx-ext-app-rb-');
    const outsideMeta = path.join(outsideApproachDir, APPROACH_FILE_NAME);
    const outsideLangDir = path.join(outsideApproachDir, 'python3');
    await mkdir(outsideLangDir, { recursive: true });
    const outsideSolution = path.join(outsideLangDir, 'solution.py');
    await writeFile(outsideMeta, 'OUTSIDE_APPROACH_META_SENTINEL', 'utf8');
    await writeFile(outsideSolution, 'OUTSIDE_SOLUTION_SENTINEL', 'utf8');

    const { storage, problems } = await makeWorkspace();
    const picked = await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const approaches = new ApproachManager(storage, problems);
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'cpp',
      activate: true,
    });
    const backupApproachDir = path.join(picked.problemDir, 'approaches', 'hashmap.backup');
    const originalErr = new Error('Simulated writeApproach failure with approachDir symlink swap');
    vi.spyOn(storage, 'writeApproach').mockImplementationOnce(async () => {
      await rename(added.approachDir, backupApproachDir);
      await symlink(outsideApproachDir, added.approachDir);
      throw originalErr;
    });

    const err = await approaches
      .resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: true,
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TransactionRollbackError);
    const rb = err as TransactionRollbackError;
    expect(rb.originalError).toBe(originalErr);
    expect(rb.rollbackFailures).toHaveLength(3);
    expect(
      rb.rollbackFailures.every(
        (f) => f.error instanceof LeetxError && f.error.code === 'UNSAFE_PATH',
      ),
    ).toBe(true);
    expect(rb.message).not.toContain(outsideApproachDir);
    expect(await readFile(outsideMeta, 'utf8')).toBe('OUTSIDE_APPROACH_META_SENTINEL');
    expect(await readFile(outsideSolution, 'utf8')).toBe('OUTSIDE_SOLUTION_SENTINEL');
  });

  it('ApproachManager rollback blocks solution file deletion and dir removal when langDir becomes a symlink mid-transaction', async () => {
    const outsideLangDir = await makeTempDir('leetx-ext-lang-rb-');
    const outsideSolution = path.join(outsideLangDir, 'solution.py');
    await writeFile(outsideSolution, 'OUTSIDE_PY_SENTINEL', 'utf8');

    const { storage, problems } = await makeWorkspace();
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    const approaches = new ApproachManager(storage, problems);
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'cpp',
      activate: true,
    });
    const metaBefore = await storage.readApproach(added.approachDir);
    const langDir = path.join(added.approachDir, 'python3');
    const backupLangDir = path.join(added.approachDir, 'python3.backup');
    const originalErr = new Error('Simulated writeApproach failure with langDir symlink swap');
    vi.spyOn(storage, 'writeApproach').mockImplementationOnce(async () => {
      await rename(langDir, backupLangDir);
      await symlink(outsideLangDir, langDir);
      throw originalErr;
    });

    const err = await approaches
      .resolveSolutionFile({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        createLanguageIfMissing: true,
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TransactionRollbackError);
    const rb = err as TransactionRollbackError;
    expect(rb.originalError).toBe(originalErr);
    expect(rb.rollbackFailures).toHaveLength(2);
    expect(
      rb.rollbackFailures.every(
        (f) => f.error instanceof LeetxError && f.error.code === 'UNSAFE_PATH',
      ),
    ).toBe(true);
    expect(rb.message).not.toContain(outsideLangDir);
    expect(await readFile(outsideSolution, 'utf8')).toBe('OUTSIDE_PY_SENTINEL');
    expect(await storage.readApproach(added.approachDir)).toEqual(metaBefore);
  });

  it('ExecutionEngine writes supplied sourceCode without reopening sourceFilePath and LeetxTestRunner ignores post-validation source swaps', async () => {
    // 1. Direct ExecutionEngine check: writes sourceCode even when sourceFilePath does not exist
    const nonExistentSource = path.join(await makeTempDir('leetx-no-src-'), 'missing.py');
    const engine = new ExecutionEngine();
    let observedTempDir = '';
    let observedCopiedContent = '';
    const outcome = await engine.runInTempWorkspace(
      {
        sourceFilePath: nonExistentSource,
        sourceCode: 'VALIDATED_CONTENT = "ok"\n',
        onWarning: () => {},
      },
      async (ws) => {
        observedTempDir = ws.tempDir;
        observedCopiedContent = await readFile(ws.copiedSolutionPath, 'utf8');
        return { ok: true, result: null };
      },
    );
    expect(outcome.ok).toBe(true);
    expect(observedCopiedContent).toBe('VALIDATED_CONTENT = "ok"\n');
    expect(await pathExists(observedTempDir)).toBe(false);

    // 2. LeetxTestRunner handoff check: replacing disk file after validation read cannot alter copied workspace source
    const { storage, problems, approaches, testCases } = await makeWorkspace();
    await problems.pickProblem({ id: 1, title: 'Two Sum' });
    await testCases.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSum',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
    });
    await testCases.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[2,7],9]',
      expectedJson: '[0,1]',
    });
    const added = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
      activate: true,
    });
    const originalValidatedSource =
      'class Solution:\n    def twoSum(self, nums, target):\n        return [0, 1]\n';
    await writeFile(added.solutionFilePath, originalValidatedSource, 'utf8');

    const registry = createDefaultLanguageRegistry();
    const realAdapter = registry.getAdapter('python3')!;
    const origDetectRuntime = realAdapter.detectRuntime.bind(realAdapter);
    vi.spyOn(realAdapter, 'detectRuntime').mockImplementationOnce(async () => {
      // Mutate the file on disk after runner validated the already-read content, before engine launch.
      await writeFile(
        added.solutionFilePath,
        'class Solution:\n    def twoSum(self, nums, target):\n        return [999, 999]\n',
        'utf8',
      );
      return origDetectRuntime();
    });

    let capturedTempSource = '';
    const realEngine = new ExecutionEngine();
    const spyEngine = {
      runInTempWorkspace: async (
        options: Parameters<ExecutionEngine['runInTempWorkspace']>[0],
        callback: Parameters<ExecutionEngine['runInTempWorkspace']>[1],
      ) => {
        expect(options.sourceCode).toBe(originalValidatedSource);
        return realEngine.runInTempWorkspace(options, async (ws) => {
          capturedTempSource = await readFile(ws.copiedSolutionPath, 'utf8');
          return callback(ws);
        });
      },
    } as unknown as ExecutionEngine;

    const runner = new LeetxTestRunner({
      storage,
      problemManager: problems,
      approachManager: approaches,
      testCaseManager: testCases,
      registry,
      engine: spyEngine,
    });

    const result = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
    });
    expect(capturedTempSource).toBe(originalValidatedSource);
    expect(capturedTempSource).not.toContain('999');
    expect(result.passedCount).toBe(1);
    expect(result.totalCount).toBe(1);
  });
});
