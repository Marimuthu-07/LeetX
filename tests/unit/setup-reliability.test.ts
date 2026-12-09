import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemMetadataSchema, TestSuiteFileSchema } from '../../src/config/schema.js';
import {
  ConflictError,
  LeetxError,
  SetupRollbackError,
  StaleSetupPlanError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import {
  computeExamplesFingerprint,
  computeProblemMetadataFingerprint,
  SetupManager,
} from '../../src/core/setup-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const tempDirs: string[] = [];

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeWorkspace(options?: {
  readonly removeDir?: ((dirPath: string) => Promise<void>) | undefined;
}): Promise<{
  root: string;
  storage: JsonStorageBackend;
  problems: ProblemManager;
  tests: TestCaseManager;
  setup: SetupManager;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-setup-rel-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage);
  const tests = new TestCaseManager(storage, problems);
  const setup = new SetupManager({
    workspaceRoot: root,
    storage,
    problemManager: problems,
    testCaseManager: tests,
    removeDir: options?.removeDir,
  });

  await workspace.initWorkspace({ defaultLanguage: 'java' });
  return { root, storage, problems, tests, setup };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PASTE_V1 = `
42. Weighted Beacon Grid
Medium
Tags: matrix, dp

Find minimum path cost.

Example 1:
Input: grid = [[1,3],[2,4]]
Output: 7

Example 2:
Input: grid = [[2,2],[1,5]]
Output: 9

Constraints:
- 1 <= n <= 20

class Solution {
    public int minBeaconCost(int[][] grid) {
        return 0;
    }
}
`;

const PASTE_V2 = `
42. Weighted Beacon Grid v2
Hard
Tags: matrix, graph

Find minimum path cost with updated rules.

Example 1:
Input: grid = [[1,3],[2,4]]
Output: 17

Example 2:
Input: grid = [[2,2],[1,5]]
Output: 19

Constraints:
- 1 <= n <= 50

class Solution {
    public int minBeaconCostV2(int[][] grid) {
        return 0;
    }
}
`;

describe('SetupManager Phase 3c.1 — Stale setup-plan protection', () => {
  it('produces deterministic fingerprints regardless of key order, object identity, or undefined optional fields', () => {
    const now = '2026-12-07T12:00:00.000Z';
    const metaA = ProblemMetadataSchema.parse({
      id: 42,
      frontendId: '42',
      slug: 'weighted-beacon-grid',
      title: 'Weighted Beacon Grid',
      difficulty: 'medium',
      tags: ['matrix', 'dp'],
      source: { provider: 'local', url: undefined, fetchedAt: undefined },
      constraints: ['1 <= n <= 20'],
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'minBeaconCost',
        params: [{ name: 'grid', type: 'int[][]' }],
        returnType: 'int',
        mutates: undefined,
      },
      starterSnippets: { python3: 'def f(): pass', java: 'class Solution {}' },
      createdAt: now,
      updatedAt: now,
    });

    const metaB = ProblemMetadataSchema.parse({
      updatedAt: now,
      createdAt: now,
      difficulty: 'medium',
      title: 'Weighted Beacon Grid',
      slug: 'weighted-beacon-grid',
      frontendId: '42',
      id: 42,
      starterSnippets: { java: 'class Solution {}', python3: 'def f(): pass' },
      signature: {
        returnType: 'int',
        params: [{ type: 'int[][]', name: 'grid' }],
        methodName: 'minBeaconCost',
        className: 'Solution',
        kind: 'function',
      },
      constraints: ['1 <= n <= 20'],
      source: { provider: 'local' },
      tags: ['matrix', 'dp'],
    });

    expect(metaA).not.toBe(metaB);
    expect(computeProblemMetadataFingerprint(metaA)).toBe(computeProblemMetadataFingerprint(metaB));

    const metaChanged = ProblemMetadataSchema.parse({
      ...metaA,
      title: 'Different Title',
    });
    expect(computeProblemMetadataFingerprint(metaChanged)).not.toBe(
      computeProblemMetadataFingerprint(metaA),
    );
  });

  it('allows application when metadata is unchanged and supports new-problem setup', async () => {
    const { setup, storage } = await makeWorkspace();

    const newPlan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });
    expect(newPlan.existingProblem).toBeUndefined();
    const created = await setup.applySetup(newPlan);
    expect(created.created).toBe(true);

    const updatePlan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    expect(updatePlan.existingProblem?.metadataFingerprint).toMatch(/^[a-f0-9]{64}$/);

    const updated = await setup.applySetup(updatePlan, {
      confirmExistingProblem: true,
      confirmSignatureOverwrite: true,
      replaceExamples: true,
      confirmReplaceExamples: true,
    });

    expect(updated.created).toBe(false);
    expect(updated.metadata.title).toBe('Weighted Beacon Grid v2');
    expect((await storage.readProblem(created.problemDir)).title).toBe('Weighted Beacon Grid v2');
  });

  it('aborts without partial writes and keeps newer metadata intact when metadata changes after preview', async () => {
    const { storage, setup } = await makeWorkspace();

    const initialPlan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });
    const created = await setup.applySetup(initialPlan);
    const problemDir = created.problemDir;
    const testsDir = path.join(problemDir, 'tests');

    const stalePlan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });

    // Simulate external metadata change after preview (e.g. status/tags/title/signature update)
    const beforeExternalChange = await storage.readProblem(problemDir);
    const newerMetadata = ProblemMetadataSchema.parse({
      ...beforeExternalChange,
      title: 'Newer Concurrent Title',
      status: 'solved',
      tags: ['matrix', 'shortest-path'],
      updatedAt: '2026-12-09T10:00:00.000Z',
    });
    await storage.writeProblem(problemDir, newerMetadata);

    const examplesBeforeAbort = await storage.readTestCases(testsDir, 'examples');
    const stateBeforeAbort = await storage.readState();

    const spyWriteProblem = vi.spyOn(storage, 'writeProblem');
    const spyWriteTests = vi.spyOn(storage, 'writeTestCases');
    const spyWriteState = vi.spyOn(storage, 'writeState');

    let caught: unknown;
    try {
      await setup.applySetup(stalePlan, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(StaleSetupPlanError);
    expect(caught).toBeInstanceOf(ConflictError);
    expect(caught).toBeInstanceOf(LeetxError);
    expect((caught as LeetxError).code).toBe('STALE_SETUP_PLAN');
    expect((caught as Error).message).toMatch(/stale/i);
    expect((caught as Error).message).toMatch(/preview/i);

    // Zero partial writes occurred
    expect(spyWriteProblem).not.toHaveBeenCalled();
    expect(spyWriteTests).not.toHaveBeenCalled();
    expect(spyWriteState).not.toHaveBeenCalled();

    // Newer metadata, examples, and state remain intact
    expect(await storage.readProblem(problemDir)).toEqual(newerMetadata);
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(examplesBeforeAbort);
    expect(await storage.readState()).toEqual(stateBeforeAbort);
  });

  it('aborts when example count or problem existence changes after preview', async () => {
    const { storage, tests, setup } = await makeWorkspace();

    // 1. New-problem plan becomes stale if problem #42 is created before apply
    const planForMissingProblem = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });
    await setup.applySetup(await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }));

    await expect(setup.applySetup(planForMissingProblem)).rejects.toThrow(StaleSetupPlanError);
    const problemDir = path.join(storage.workspaceRoot, 'problems', '0042-weighted-beacon-grid');
    expect(await pathExists(problemDir)).toBe(true);

    // 2. Existing-problem plan becomes stale if example count changes between preview and apply
    const planForExisting = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const metaBefore = await storage.readProblem(problemDir);
    await tests.addTestCase({
      problemIdentifier: 42,
      argsJson: '[[[1]]]',
      expectedJson: '1',
      suite: 'examples',
    });
    const examplesBefore = await storage.readTestCases(path.join(problemDir, 'tests'), 'examples');

    await expect(
      setup.applySetup(planForExisting, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      }),
    ).rejects.toThrow(StaleSetupPlanError);

    expect(await storage.readProblem(problemDir)).toEqual(metaBefore);
    expect(await storage.readTestCases(path.join(problemDir, 'tests'), 'examples')).toEqual(
      examplesBefore,
    );
  });
});

describe('SetupManager Phase 3c.1 follow-up — Example content fingerprint', () => {
  it('normalizes optional/missing fields and key ordering deterministically while keeping case order significant', () => {
    const suiteA = TestSuiteFileSchema.parse({
      schemaVersion: 1,
      lastCaseNumber: undefined,
      cases: [
        {
          id: 'ex-1',
          name: undefined,
          args: [{ b: 2, a: 1 }],
          expected: { z: true, y: [1, 2] },
          comparisonMode: 'exact',
        },
        {
          id: 'ex-2',
          name: 'second',
          args: [[3, 4]],
          expected: 7,
        },
      ],
    });

    const suiteB = TestSuiteFileSchema.parse({
      cases: [
        {
          comparisonMode: 'exact',
          expected: { y: [1, 2], z: true },
          args: [{ a: 1, b: 2 }],
          id: 'ex-1',
        },
        {
          args: [[3, 4]],
          id: 'ex-2',
          expected: 7,
          name: 'second',
          comparisonMode: 'exact',
        },
      ],
      schemaVersion: 1,
    });

    expect(computeExamplesFingerprint(suiteA)).toBe(computeExamplesFingerprint(suiteB));

    // Reordering cases changes the fingerprint
    const reordered = TestSuiteFileSchema.parse({
      schemaVersion: 1,
      cases: [suiteA.cases[1]!, suiteA.cases[0]!],
    });
    expect(computeExamplesFingerprint(reordered)).not.toBe(computeExamplesFingerprint(suiteA));

    // Reordering array elements inside args changes the fingerprint
    const reorderedArgs = TestSuiteFileSchema.parse({
      schemaVersion: 1,
      cases: [
        suiteA.cases[0]!,
        {
          ...suiteA.cases[1]!,
          args: [[4, 3]],
        },
      ],
    });
    expect(computeExamplesFingerprint(reorderedArgs)).not.toBe(computeExamplesFingerprint(suiteA));
  });

  it('allows application when example contents are unchanged or only JSON key ordering differs', async () => {
    const { setup, storage } = await makeWorkspace();
    const created = await setup.applySetup(
      await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }),
    );
    const testsDir = path.join(created.problemDir, 'tests');
    const examplesPath = path.join(testsDir, 'examples.json');

    const plan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    expect(plan.existingProblem?.examplesFingerprint).toMatch(/^[a-f0-9]{64}$/);

    // Rewrite examples.json with different property insertion order & omitted default fields
    const current = await storage.readTestCases(testsDir, 'examples');
    const reorderedKeysJson = {
      cases: current.cases.map((c) => ({
        expected: c.expected,
        args: c.args,
        id: c.id,
        ...(c.name !== undefined ? { name: c.name } : {}),
      })),
      lastCaseNumber: current.lastCaseNumber,
    };
    await writeFile(examplesPath, `${JSON.stringify(reorderedKeysJson, null, 2)}\n`, 'utf8');

    const applied = await setup.applySetup(plan, {
      confirmExistingProblem: true,
      confirmSignatureOverwrite: true,
      replaceExamples: true,
      confirmReplaceExamples: true,
    });
    expect(applied.examplesAction).toBe('replaced');
    expect((await storage.readTestCases(testsDir, 'examples')).cases.map((c) => c.expected)).toEqual([
      17,
      19,
    ]);
  });

  it('rejects stale plan with zero writes and keeps newer examples intact when example content changes with the same count', async () => {
    const { setup, storage } = await makeWorkspace();
    const created = await setup.applySetup(
      await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }),
    );
    const problemDir = created.problemDir;
    const testsDir = path.join(problemDir, 'tests');

    const stalePlan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });

    // Modify one example's expected value while keeping the exact same count (2) and leaving problem.json untouched
    const beforeExamples = await storage.readTestCases(testsDir, 'examples');
    const modifiedExamples = TestSuiteFileSchema.parse({
      ...beforeExamples,
      cases: [
        beforeExamples.cases[0]!,
        {
          ...beforeExamples.cases[1]!,
          expected: 999,
        },
      ],
    });
    await storage.writeTestCases(testsDir, 'examples', modifiedExamples);

    const problemBeforeAbort = await storage.readProblem(problemDir);
    const stateBeforeAbort = await storage.readState();

    const spyWriteProblem = vi.spyOn(storage, 'writeProblem');
    const spyWriteTests = vi.spyOn(storage, 'writeTestCases');
    const spyWriteState = vi.spyOn(storage, 'writeState');

    let caught: unknown;
    try {
      await setup.applySetup(stalePlan, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(StaleSetupPlanError);
    expect((caught as LeetxError).code).toBe('STALE_SETUP_PLAN');
    expect(spyWriteProblem).not.toHaveBeenCalled();
    expect(spyWriteTests).not.toHaveBeenCalled();
    expect(spyWriteState).not.toHaveBeenCalled();

    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(modifiedExamples);
    expect(await storage.readProblem(problemDir)).toEqual(problemBeforeAbort);
    expect(await storage.readState()).toEqual(stateBeforeAbort);
  });

  it('detects reordered example cases with the same count and aborts without writes', async () => {
    const { setup, storage } = await makeWorkspace();
    const created = await setup.applySetup(
      await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }),
    );
    const problemDir = created.problemDir;
    const testsDir = path.join(problemDir, 'tests');

    const stalePlan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });

    const beforeExamples = await storage.readTestCases(testsDir, 'examples');
    const reorderedExamples = TestSuiteFileSchema.parse({
      ...beforeExamples,
      cases: [beforeExamples.cases[1]!, beforeExamples.cases[0]!],
    });
    await storage.writeTestCases(testsDir, 'examples', reorderedExamples);

    const spyWriteProblem = vi.spyOn(storage, 'writeProblem');
    const spyWriteTests = vi.spyOn(storage, 'writeTestCases');
    const spyWriteState = vi.spyOn(storage, 'writeState');

    await expect(
      setup.applySetup(stalePlan, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      }),
    ).rejects.toThrow(StaleSetupPlanError);

    expect(spyWriteProblem).not.toHaveBeenCalled();
    expect(spyWriteTests).not.toHaveBeenCalled();
    expect(spyWriteState).not.toHaveBeenCalled();
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(reorderedExamples);
  });

  it('rejects plans missing examplesFingerprint rather than silently overwriting examples', async () => {
    const { setup, storage } = await makeWorkspace();
    const created = await setup.applySetup(
      await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }),
    );
    const problemDir = created.problemDir;
    const testsDir = path.join(problemDir, 'tests');
    const prevExamples = await storage.readTestCases(testsDir, 'examples');
    const prevProblem = await storage.readProblem(problemDir);

    const fullPlan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const legacyPlan = {
      parsed: fullPlan.parsed,
      existingProblem: {
        problemDir: fullPlan.existingProblem!.problemDir,
        metadata: fullPlan.existingProblem!.metadata,
        existingExampleCount: fullPlan.existingProblem!.existingExampleCount,
        metadataFingerprint: fullPlan.existingProblem!.metadataFingerprint,
      },
    };

    const spyWriteProblem = vi.spyOn(storage, 'writeProblem');
    const spyWriteTests = vi.spyOn(storage, 'writeTestCases');
    const spyWriteState = vi.spyOn(storage, 'writeState');

    await expect(
      setup.applySetup(legacyPlan, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      }),
    ).rejects.toThrow(StaleSetupPlanError);

    expect(spyWriteProblem).not.toHaveBeenCalled();
    expect(spyWriteTests).not.toHaveBeenCalled();
    expect(spyWriteState).not.toHaveBeenCalled();
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(prevExamples);
    expect(await storage.readProblem(problemDir)).toEqual(prevProblem);
  });
});

describe('SetupManager Phase 3c.1 — Rollback error reporting (fault injection)', () => {
  it('handles forward write failures on existing problems (metadata, examples, state) and rolls back cleanly', async () => {
    const { storage, setup } = await makeWorkspace();

    const created = await setup.applySetup(await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }));
    const problemDir = created.problemDir;
    const testsDir = path.join(problemDir, 'tests');
    const prevProblem = await storage.readProblem(problemDir);
    const prevExamples = await storage.readTestCases(testsDir, 'examples');
    const prevState = await storage.readState();

    // 1. Metadata write failure
    const planA = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const spyMetaFail = vi
      .spyOn(storage, 'writeProblem')
      .mockRejectedValueOnce(new Error('Injected metadata write failure'));
    await expect(
      setup.applySetup(planA, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
      }),
    ).rejects.toThrow('Injected metadata write failure');
    spyMetaFail.mockRestore();
    expect(await storage.readProblem(problemDir)).toEqual(prevProblem);
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(prevExamples);
    expect(await storage.readState()).toEqual(prevState);

    // 2. Example-suite write failure
    const planB = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const spyExamplesFail = vi
      .spyOn(storage, 'writeTestCases')
      .mockRejectedValueOnce(new Error('Injected example-suite write failure'));
    await expect(
      setup.applySetup(planB, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      }),
    ).rejects.toThrow('Injected example-suite write failure');
    spyExamplesFail.mockRestore();
    expect(await storage.readProblem(problemDir)).toEqual(prevProblem);
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(prevExamples);
    expect(await storage.readState()).toEqual(prevState);

    // 3. State write failure
    const planC = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const spyStateFail = vi
      .spyOn(storage, 'writeState')
      .mockRejectedValueOnce(new Error('Injected state write failure'));
    await expect(
      setup.applySetup(planC, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      }),
    ).rejects.toThrow('Injected state write failure');
    spyStateFail.mockRestore();
    expect(await storage.readProblem(problemDir)).toEqual(prevProblem);
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(prevExamples);
    expect(await storage.readState()).toEqual(prevState);
  });

  it('reports metadata restoration failure without hiding original error', async () => {
    const { storage, setup } = await makeWorkspace();
    const created = await setup.applySetup(await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }));
    const plan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });

    const forwardErr = new Error('Forward metadata failure');
    const rollbackErr = new Error('Metadata restoration failure');
    const spyWriteProblem = vi
      .spyOn(storage, 'writeProblem')
      .mockRejectedValueOnce(forwardErr)
      .mockRejectedValueOnce(rollbackErr);

    let caught: unknown;
    try {
      await setup.applySetup(plan, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
      });
    } catch (err) {
      caught = err;
    }
    spyWriteProblem.mockRestore();

    expect(caught).toBeInstanceOf(SetupRollbackError);
    const rb = caught as SetupRollbackError;
    expect(rb.code).toBe('SETUP_ROLLBACK_FAILED');
    expect(rb.originalError).toBe(forwardErr);
    expect(rb.cause).toBe(forwardErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]?.step).toBe('restore problem metadata');
    expect(rb.rollbackFailures[0]?.resource).toBe(path.join(created.problemDir, 'problem.json'));
    expect(rb.rollbackFailures[0]?.error).toBe(rollbackErr);
    expect(rb.message).toContain('Forward metadata failure');
    expect(rb.message).toContain('Metadata restoration failure');
  });

  it('continues restoring metadata when example restoration fails after state write failure', async () => {
    const { storage, setup } = await makeWorkspace();
    const created = await setup.applySetup(await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }));
    const problemDir = created.problemDir;
    const testsDir = path.join(problemDir, 'tests');
    const prevProblem = await storage.readProblem(problemDir);
    const prevState = await storage.readState();

    const plan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });

    const originalErr = new Error('Forward state failure');
    const exampleRollbackErr = new Error('Example restoration failure');

    // Forward writeState fails; forward writeTestCases succeeds then rollback writeTestCases fails
    const spyState = vi.spyOn(storage, 'writeState').mockRejectedValueOnce(originalErr);
    const origWriteTestCases = storage.writeTestCases.bind(storage);
    let testCaseCall = 0;
    const spyTests = vi
      .spyOn(storage, 'writeTestCases')
      .mockImplementation(async (dir, kind, suite) => {
        testCaseCall += 1;
        if (testCaseCall === 2) {
          throw exampleRollbackErr;
        }
        return origWriteTestCases(dir, kind, suite);
      });
    const spyProblem = vi.spyOn(storage, 'writeProblem');

    let caught: unknown;
    try {
      await setup.applySetup(plan, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      });
    } catch (err) {
      caught = err;
    }

    // Both state restoration and metadata restoration still ran!
    expect(spyState).toHaveBeenCalledTimes(2);
    expect(spyProblem).toHaveBeenCalledTimes(2);

    spyState.mockRestore();
    spyTests.mockRestore();
    spyProblem.mockRestore();

    expect(caught).toBeInstanceOf(SetupRollbackError);
    const rb = caught as SetupRollbackError;
    expect(rb.originalError).toBe(originalErr);
    expect(rb.rollbackFailures).toHaveLength(1);
    expect(rb.rollbackFailures[0]?.step).toBe('restore example test cases');
    expect(rb.rollbackFailures[0]?.resource).toBe(path.join(testsDir, 'examples.json'));
    expect(rb.rollbackFailures[0]?.error).toBe(exampleRollbackErr);

    expect(await storage.readProblem(problemDir)).toEqual(prevProblem);
    expect(await storage.readState()).toEqual(prevState);
  });

  it('continues restoring examples and metadata when state restoration fails, and handles multiple simultaneous rollback failures', async () => {
    const { storage, setup } = await makeWorkspace();
    const created = await setup.applySetup(await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }));
    const problemDir = created.problemDir;
    const testsDir = path.join(problemDir, 'tests');
    const prevProblem = await storage.readProblem(problemDir);
    const prevExamples = await storage.readTestCases(testsDir, 'examples');

    // Part A: Only state restoration fails -> examples and metadata are still restored
    const planA = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const origErrA = new Error('Forward state write error A');
    const stateRbErrA = new Error('State restoration error A');
    const spyStateA = vi
      .spyOn(storage, 'writeState')
      .mockRejectedValueOnce(origErrA)
      .mockRejectedValueOnce(stateRbErrA);
    const spyTestsA = vi.spyOn(storage, 'writeTestCases');
    const spyProblemA = vi.spyOn(storage, 'writeProblem');

    let caughtA: unknown;
    try {
      await setup.applySetup(planA, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      });
    } catch (err) {
      caughtA = err;
    }

    expect(spyTestsA).toHaveBeenCalledTimes(2);
    expect(spyProblemA).toHaveBeenCalledTimes(2);

    spyStateA.mockRestore();
    spyTestsA.mockRestore();
    spyProblemA.mockRestore();

    expect(caughtA).toBeInstanceOf(SetupRollbackError);
    const rbA = caughtA as SetupRollbackError;
    expect(rbA.originalError).toBe(origErrA);
    expect(rbA.rollbackFailures).toHaveLength(1);
    expect(rbA.rollbackFailures[0]?.step).toBe('restore workspace state');
    expect(rbA.rollbackFailures[0]?.error).toBe(stateRbErrA);
    expect(await storage.readProblem(problemDir)).toEqual(prevProblem);
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(prevExamples);

    // Part B: Multiple simultaneous rollback failures (state + examples + metadata all fail during rollback)
    const planB = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const origErrB = new Error('Forward state write error B');
    const stateRbErrB = new Error('State rollback error B');
    const exRbErrB = new Error('Examples rollback error B');
    const metaRbErrB = new Error('Metadata rollback error B');

    const spyStateB = vi
      .spyOn(storage, 'writeState')
      .mockRejectedValueOnce(origErrB)
      .mockRejectedValueOnce(stateRbErrB);

    const origWriteTestCases = storage.writeTestCases.bind(storage);
    let tcCalls = 0;
    const spyTestsB = vi
      .spyOn(storage, 'writeTestCases')
      .mockImplementation(async (dir, kind, suite) => {
        tcCalls += 1;
        if (tcCalls === 2) {
          throw exRbErrB;
        }
        return origWriteTestCases(dir, kind, suite);
      });

    const origWriteProblem = storage.writeProblem.bind(storage);
    let probCalls = 0;
    const spyProblemB = vi
      .spyOn(storage, 'writeProblem')
      .mockImplementation(async (dir, meta) => {
        probCalls += 1;
        if (probCalls === 2) {
          throw metaRbErrB;
        }
        return origWriteProblem(dir, meta);
      });

    let caughtB: unknown;
    try {
      await setup.applySetup(planB, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      });
    } catch (err) {
      caughtB = err;
    }
    spyStateB.mockRestore();
    spyTestsB.mockRestore();
    spyProblemB.mockRestore();

    expect(caughtB).toBeInstanceOf(SetupRollbackError);
    const rbB = caughtB as SetupRollbackError;
    expect(rbB.originalError).toBe(origErrB);
    expect(rbB.cause).toBe(origErrB);
    expect(rbB.rollbackFailures).toHaveLength(3);
    expect(rbB.rollbackFailures.map((f) => f.error)).toEqual([stateRbErrB, exRbErrB, metaRbErrB]);
    expect(rbB.message).toContain('3 rollback step(s) failed');
  });

  it('handles new-problem creation failure, directory cleanup failure, state restoration failure, and simultaneous rollback failures', async () => {
    // 1. New-problem creation failure (pickProblem fails)
    {
      const { problems, setup } = await makeWorkspace();
      const plan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });
      const pickErr = new Error('Injected pickProblem failure');
      vi.spyOn(problems, 'pickProblem').mockRejectedValueOnce(pickErr);
      await expect(setup.applySetup(plan)).rejects.toBe(pickErr);
    }

    // 2. Failure during directory cleanup (state restoration succeeds, removeDir fails)
    {
      const dirErr = new Error('Injected EACCES on rm');
      const removeDirSpy = vi.fn(async () => {
        throw dirErr;
      });
      const { root, storage, tests, setup } = await makeWorkspace({ removeDir: removeDirSpy });
      const initialState = await storage.readState();
      const plan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });

      const sigErr = new Error('Injected signature failure');
      vi.spyOn(tests, 'setProblemSignature').mockRejectedValueOnce(sigErr);

      let caught: unknown;
      try {
        await setup.applySetup(plan);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SetupRollbackError);
      const rb = caught as SetupRollbackError;
      expect(rb.originalError).toBe(sigErr);
      expect(rb.rollbackFailures).toHaveLength(1);
      expect(rb.rollbackFailures[0]?.step).toBe('remove created problem directory');
      expect(rb.rollbackFailures[0]?.resource).toBe(
        path.join(root, 'problems', '0042-weighted-beacon-grid'),
      );
      expect(rb.rollbackFailures[0]?.error).toBe(dirErr);
      expect(removeDirSpy).toHaveBeenCalledTimes(1);
      expect(await storage.readState()).toEqual(initialState);
    }

    // 3. Failure during state restoration on new problem (removeDir still runs!)
    {
      const removeDirCalls: string[] = [];
      const { root, storage, tests, setup } = await makeWorkspace({
        removeDir: async (dirPath) => {
          removeDirCalls.push(dirPath);
          await rm(dirPath, { recursive: true, force: true });
        },
      });
      const plan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });

      const addErr = new Error('Injected addTestCase failure');
      const stateRbErr = new Error('Injected state restore failure');
      vi.spyOn(tests, 'addTestCase').mockRejectedValueOnce(addErr);

      // First writeState is inside pickProblem (succeeds), second is rollback (fails)
      const origWriteState = storage.writeState.bind(storage);
      let stateCalls = 0;
      const spyState = vi.spyOn(storage, 'writeState').mockImplementation(async (s) => {
        stateCalls += 1;
        if (stateCalls === 2) {
          throw stateRbErr;
        }
        return origWriteState(s);
      });

      let caught: unknown;
      try {
        await setup.applySetup(plan);
      } catch (err) {
        caught = err;
      }
      spyState.mockRestore();

      expect(caught).toBeInstanceOf(SetupRollbackError);
      const rb = caught as SetupRollbackError;
      expect(rb.originalError).toBe(addErr);
      expect(rb.rollbackFailures).toHaveLength(1);
      expect(rb.rollbackFailures[0]?.step).toBe('restore workspace state');
      expect(rb.rollbackFailures[0]?.error).toBe(stateRbErr);
      expect(removeDirCalls).toEqual([
        path.join(root, 'problems', '0042-weighted-beacon-grid'),
      ]);
      expect(await pathExists(path.join(root, 'problems', '0042-weighted-beacon-grid'))).toBe(
        false,
      );
    }

    // 4. Multiple simultaneous rollback failures on new problem (both writeState and removeDir fail)
    {
      const dirErr = new Error('Injected rm failure');
      const stateRbErr = new Error('Injected state rollback failure');
      const addErr = new Error('Injected addTestCase failure');
      const removeDirSpy = vi.fn(async () => {
        throw dirErr;
      });
      const { storage, tests, setup } = await makeWorkspace({ removeDir: removeDirSpy });
      const plan = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });

      vi.spyOn(tests, 'addTestCase').mockRejectedValueOnce(addErr);
      const origWriteState = storage.writeState.bind(storage);
      let stateCalls = 0;
      vi.spyOn(storage, 'writeState').mockImplementation(async (s) => {
        stateCalls += 1;
        if (stateCalls === 2) {
          throw stateRbErr;
        }
        return origWriteState(s);
      });

      let caught: unknown;
      try {
        await setup.applySetup(plan);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SetupRollbackError);
      const rb = caught as SetupRollbackError;
      expect(rb.originalError).toBe(addErr);
      expect(rb.cause).toBe(addErr);
      expect(rb.rollbackFailures).toHaveLength(2);
      expect(rb.rollbackFailures.map((f) => f.error)).toEqual([stateRbErr, dirErr]);
      expect(removeDirSpy).toHaveBeenCalledTimes(1);
    }
  });
});

describe('SetupManager Phase 3c.1 — Concurrency protection (in-process per-workspace mutex)', () => {
  it('serializes overlapping operations on the same workspace and rejects the second stale plan instead of overwriting', async () => {
    const { root, storage, setup } = await makeWorkspace();
    const created = await setup.applySetup(await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 }));

    // Create a second SetupManager instance pointing via symlink to verify canonical lock key sharing
    const linkParent = await mkdtemp(path.join(os.tmpdir(), 'leetx-setup-link-'));
    tempDirs.push(linkParent);
    const symlinkWorkspace = path.join(linkParent, 'ws-link');
    await symlink(root, symlinkWorkspace);
    const storage2 = new JsonStorageBackend(symlinkWorkspace);
    const problems2 = new ProblemManager(symlinkWorkspace, storage2);
    const tests2 = new TestCaseManager(storage2, problems2);
    const setup2 = new SetupManager({
      workspaceRoot: symlinkWorkspace,
      storage: storage2,
      problemManager: problems2,
      testCaseManager: tests2,
    });

    const plan1 = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const plan2 = await setup2.previewSetup({
      problemId: 42,
      rawText: PASTE_V2.replace('42. Weighted Beacon Grid v2', '42. Competing Update'),
    });

    const enteredOp1Write = createDeferred<void>();
    const releaseOp1Write = createDeferred<void>();
    const origWriteProblem = storage.writeProblem.bind(storage);

    vi.spyOn(storage, 'writeProblem').mockImplementationOnce(async (dir, meta) => {
      enteredOp1Write.resolve();
      await releaseOp1Write.promise;
      return origWriteProblem(dir, meta);
    });

    const spyStorage2ReadProblem = vi.spyOn(storage2, 'readProblem');

    const op1Promise = setup.applySetup(plan1, {
      confirmExistingProblem: true,
      confirmSignatureOverwrite: true,
      replaceExamples: true,
      confirmReplaceExamples: true,
    });

    await enteredOp1Write.promise;

    let op2Settled = false;
    const op2Promise = setup2
      .applySetup(plan2, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      })
      .finally(() => {
        op2Settled = true;
      });

    // Yield microtasks: op2 must remain blocked behind op1's workspace lock
    await Promise.resolve();
    await Promise.resolve();
    expect(op2Settled).toBe(false);
    expect(spyStorage2ReadProblem).not.toHaveBeenCalled();

    releaseOp1Write.resolve();

    const op1Result = await op1Promise;
    expect(op1Result.metadata.title).toBe('Weighted Beacon Grid v2');

    await expect(op2Promise).rejects.toThrow(StaleSetupPlanError);
    expect((await storage.readProblem(created.problemDir)).title).toBe(
      'Weighted Beacon Grid v2',
    );
  });

  it('does not block operations on different workspaces', async () => {
    const wsA = await makeWorkspace();
    const wsB = await makeWorkspace();

    const planA = await wsA.setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });
    const planB = await wsB.setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });

    const enteredA = createDeferred<void>();
    const releaseA = createDeferred<void>();
    const origPickA = wsA.problems.pickProblem.bind(wsA.problems);

    vi.spyOn(wsA.problems, 'pickProblem').mockImplementationOnce(async (input) => {
      enteredA.resolve();
      await releaseA.promise;
      return origPickA(input);
    });

    const promiseA = wsA.setup.applySetup(planA);
    await enteredA.promise;

    // Workspace B completes completely while Workspace A is still blocked inside its lock
    const resultB = await wsB.setup.applySetup(planB);
    expect(resultB.created).toBe(true);
    expect(resultB.metadata.id).toBe(42);

    releaseA.resolve();
    const resultA = await promiseA;
    expect(resultA.created).toBe(true);
    expect(resultA.metadata.id).toBe(42);
  });

  it('releases coordination lock on failure and allows subsequent operations to succeed', async () => {
    const { storage, setup } = await makeWorkspace();

    const plan1 = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });
    const plan2 = await setup.previewSetup({ problemId: 42, rawText: PASTE_V1 });

    const enteredFail = createDeferred<void>();
    const releaseFail = createDeferred<void>();
    const injectedErr = new Error('Failure while holding lock');

    vi.spyOn(storage, 'writeState').mockImplementationOnce(async () => {
      enteredFail.resolve();
      await releaseFail.promise;
      throw injectedErr;
    });

    const op1Promise = setup.applySetup(plan1);
    await enteredFail.promise;

    let op2Completed = false;
    const op2Promise = setup.applySetup(plan2).then((res) => {
      op2Completed = true;
      return res;
    });

    // Op2 is blocked while Op1 holds the lock
    await Promise.resolve();
    await Promise.resolve();
    expect(op2Completed).toBe(false);

    // Let Op1 fail inside its critical section
    releaseFail.resolve();
    await expect(op1Promise).rejects.toBe(injectedErr);

    // Lock was released on failure -> Op2 proceeds and succeeds
    const op2Result = await op2Promise;
    expect(op2Completed).toBe(true);
    expect(op2Result.created).toBe(true);
    expect(op2Result.metadata.id).toBe(42);

    // Also verify a subsequent operation succeeds even after a SetupRollbackError
    const plan3 = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const spyState = vi
      .spyOn(storage, 'writeState')
      .mockRejectedValueOnce(new Error('Forward state err'))
      .mockRejectedValueOnce(new Error('Rollback state err'));
    await expect(
      setup.applySetup(plan3, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
      }),
    ).rejects.toBeInstanceOf(SetupRollbackError);
    spyState.mockRestore();

    const plan4 = await setup.previewSetup({ problemId: 42, rawText: PASTE_V2 });
    const res4 = await setup.applySetup(plan4, {
      confirmExistingProblem: true,
      confirmSignatureOverwrite: true,
    });
    expect(res4.metadata.title).toBe('Weighted Beacon Grid v2');
  });
});
