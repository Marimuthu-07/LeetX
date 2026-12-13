import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  EXAMPLES_TEST_FILE_NAME,
  PROBLEM_FILE_NAME,
} from '../../src/config/defaults.js';
import { ProblemMetadataSchema, type ProblemMetadata } from '../../src/config/schema.js';
import {
  AmbiguousProblemError,
  ConflictError,
  InvalidIdentifierError,
  ProblemNotFoundError,
  StorageCorruptionError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SetupManager } from '../../src/core/setup-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { atomicWriteJson, withWorkspaceLock } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<{
  readonly root: string;
  readonly storage: JsonStorageBackend;
  readonly workspace: WorkspaceManager;
  readonly problems: ProblemManager;
  readonly testCases: TestCaseManager;
  readonly setup: SetupManager;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-id-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage);
  const testCases = new TestCaseManager(storage, problems);
  const setup = new SetupManager({
    workspaceRoot: root,
    storage,
    problemManager: problems,
    testCaseManager: testCases,
  });
  await workspace.initWorkspace();
  return { root, storage, workspace, problems, testCases, setup };
}

async function seedProblemRecord(
  root: string,
  dirName: string,
  overrides: {
    readonly id: number;
    readonly frontendId: string;
    readonly slug: string;
    readonly title: string;
    readonly provider: string;
    readonly externalId?: string | undefined;
  },
): Promise<string> {
  const problemDir = path.join(root, 'problems', dirName);
  await mkdir(path.join(problemDir, 'approaches'), { recursive: true });
  await mkdir(path.join(problemDir, 'submissions'), { recursive: true });
  await mkdir(path.join(problemDir, 'tests'), { recursive: true });
  const now = new Date().toISOString();
  const metadata: ProblemMetadata = ProblemMetadataSchema.parse({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: overrides.id,
    frontendId: overrides.frontendId,
    slug: overrides.slug,
    title: overrides.title,
    difficulty: 'easy',
    tags: [],
    source: {
      provider: overrides.provider,
      ...(overrides.externalId !== undefined ? { externalId: overrides.externalId } : {}),
      isPaidOnly: false,
    },
    constraints: [],
    starterSnippets: {},
    status: 'unstarted',
    activeApproach: null,
    revision: {
      count: 0,
      confidence: null,
      lastReviewedAt: null,
      dueAt: null,
    },
    createdAt: now,
    updatedAt: now,
  });
  await atomicWriteJson(path.join(problemDir, PROBLEM_FILE_NAME), metadata);
  await atomicWriteJson(path.join(problemDir, 'tests', EXAMPLES_TEST_FILE_NAME), {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    cases: [],
  });
  return problemDir;
}

const VALID_SETUP_PASTE = `
20. Valid Parentheses
Easy
Tags: stack

Given a string s containing just the characters '(', ')', determine if the input string is valid.

Example 1:
Input: s = "()"
Output: true

Constraints:
- 1 <= s.length <= 10^4

class Solution {
    public boolean isValid(String s) {
        return true;
    }
}
`;

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Phase 4.3.6B-1 Workspace Identity & Ambiguity Hardening', () => {
  it('supports legacy numeric, explicit workspace:, provider-qualified, and non-numeric LCR 001 lookups without shadowing', async () => {
    const { root, problems } = await makeTempWorkspace();

    // Local problem #1 (legacy without externalId)
    await seedProblemRecord(root, '0001-local-custom', {
      id: 1,
      frontendId: '1',
      slug: 'local-custom',
      title: 'Local Custom',
      provider: 'local',
    });

    // Remapped remote LeetCode problem #1 (workspaceId=2, externalId='1', frontendId='1', slug='two-sum')
    await seedProblemRecord(root, '0002-two-sum', {
      id: 2,
      frontendId: '1',
      slug: 'two-sum',
      title: 'Two Sum',
      provider: 'leetcode',
      externalId: '1',
    });

    // Contest divergence: questionId=2900 (workspaceId=2900) with frontendId='2696'
    await seedProblemRecord(root, '2900-min-str', {
      id: 2900,
      frontendId: '2696',
      slug: 'min-str',
      title: 'Min String',
      provider: 'leetcode',
      externalId: '2900',
    });

    // Non-numeric frontendId LCR 001
    await seedProblemRecord(root, '100042-xoh6oh', {
      id: 100042,
      frontendId: 'LCR 001',
      slug: 'xoh6oh',
      title: 'Integer Division',
      provider: 'leetcode',
      externalId: '100042',
    });

    // Legacy numeric workspace lookup keeps workspace #1 even when leetcode externalId='1' exists
    expect((await problems.resolveProblem(1)).metadata.slug).toBe('local-custom');
    expect((await problems.resolveProblem('1')).metadata.slug).toBe('local-custom');
    expect((await problems.resolveProblem('workspace:1')).metadata.slug).toBe('local-custom');
    expect((await problems.resolveProblem('workspace:2')).metadata.slug).toBe('two-sum');

    // Provider-qualified lookups never shadow with workspace IDs
    expect((await problems.resolveProblem('leetcode:1')).metadata.id).toBe(2);
    expect((await problems.resolveProblem('leetcode:two-sum')).metadata.id).toBe(2);
    expect((await problems.resolveProblem('leetcode:2900')).metadata.id).toBe(2900);
    expect((await problems.resolveProblem('leetcode:2696')).metadata.id).toBe(2900);
    expect((await problems.resolveProblem('local:1')).metadata.id).toBe(1);

    // Provider prefix never falls back to matching workspace metadata.id
    await expect(problems.resolveProblem('leetcode:2')).rejects.toThrow(ProblemNotFoundError);

    // Non-numeric LCR 001 resolves case-insensitively and with provider qualification
    expect((await problems.resolveProblem('LCR 001')).metadata.id).toBe(100042);
    expect((await problems.resolveProblem('lcr 001')).metadata.id).toBe(100042);
    expect((await problems.resolveProblem('leetcode:LCR 001')).metadata.id).toBe(100042);

    // Unqualified numeric lookup strictly resolves metadata.id and NEVER falls back to provider
    // externalId/frontendId/slug even when no workspace problem holds that ID
    await seedProblemRecord(root, '0050-dup-check', {
      id: 50,
      frontendId: '2697',
      slug: 'dup-check',
      title: 'Dup Check',
      provider: 'leetcode',
      externalId: '2697',
    });
    await expect(problems.resolveProblem(2696)).rejects.toThrow(ProblemNotFoundError);
    await expect(problems.resolveProblem('2696')).rejects.toThrow(ProblemNotFoundError);
    await expect(problems.resolveProblem('workspace:2696')).rejects.toThrow(ProblemNotFoundError);
    await expect(problems.resolveProblem(2697)).rejects.toThrow(ProblemNotFoundError);
    await expect(problems.resolveProblem('2697')).rejects.toThrow(ProblemNotFoundError);
    await expect(problems.resolveProblem('workspace:2697')).rejects.toThrow(ProblemNotFoundError);

    // Candidate deduplication: a provider-qualified lookup whose externalId === frontendId does not self-conflict
    expect((await problems.resolveProblem('leetcode:2697')).metadata.id).toBe(50);
  });

  it('rejects ambiguous unqualified slugs and frontend IDs with sanitized AmbiguousProblemError and rejects malformed qualified identifiers', async () => {
    const { root, problems } = await makeTempWorkspace();

    await seedProblemRecord(root, '0001-two-sum', {
      id: 1,
      frontendId: '1',
      slug: 'two-sum',
      title: 'Local Two Sum',
      provider: 'local',
    });
    await seedProblemRecord(root, '0002-two-sum', {
      id: 2,
      frontendId: '1',
      slug: 'two-sum',
      title: 'LeetCode Two Sum',
      provider: 'leetcode',
      externalId: '1',
    });
    await seedProblemRecord(root, '0010-lcr-a', {
      id: 10,
      frontendId: 'LCR 001',
      slug: 'lcr-a',
      title: 'LCR Local',
      provider: 'local',
    });
    await seedProblemRecord(root, '0011-lcr-b', {
      id: 11,
      frontendId: 'LCR 001',
      slug: 'lcr-b',
      title: 'LCR Remote',
      provider: 'leetcode',
      externalId: '100042',
    });

    // Ambiguous unqualified slug -> AmbiguousProblemError
    const slugErr = await problems.resolveProblem('two-sum').catch((e: unknown) => e);
    expect(slugErr).toBeInstanceOf(AmbiguousProblemError);
    expect((slugErr as AmbiguousProblemError).code).toBe('AMBIGUOUS_PROBLEM');
    expect((slugErr as AmbiguousProblemError).candidates).toHaveLength(2);
    expect(String(slugErr)).not.toContain(root);
    expect((slugErr as Error).stack ?? '').not.toContain(root);
    expect(JSON.stringify(slugErr)).not.toContain(root);

    // Ambiguous unqualified non-numeric frontendId -> AmbiguousProblemError
    await expect(problems.resolveProblem('LCR 001')).rejects.toThrow(AmbiguousProblemError);

    // Qualified lookups disambiguate cleanly
    expect((await problems.resolveProblem('local:two-sum')).metadata.id).toBe(1);
    expect((await problems.resolveProblem('leetcode:two-sum')).metadata.id).toBe(2);
    expect((await problems.resolveProblem('workspace:2')).metadata.id).toBe(2);

    // Malformed qualified identifiers fail cleanly with InvalidIdentifierError
    for (const bad of [
      ':two-sum',
      'leetcode:',
      'workspace:abc',
      'workspace:0',
      'workspace:-5',
      'bad prefix:1',
      '../x:1',
      'leetcode:two:sum',
    ]) {
      await expect(problems.resolveProblem(bad)).rejects.toThrow(InvalidIdentifierError);
    }
  });

  it('detects duplicate workspace IDs, directory ID mismatches, legacy noncanonical folders, and corrupt JSON safely', async () => {
    const { root, storage, problems, setup } = await makeTempWorkspace();

    // 1. Legacy noncanonical directory (no numeric prefix) is readable and diagnostic-reported
    await seedProblemRecord(root, 'legacy-two-sum', {
      id: 1,
      frontendId: '1',
      slug: 'two-sum',
      title: 'Legacy Two Sum',
      provider: 'local',
    });
    const integrityLegacy = await storage.inspectProblemIntegrity(path.join(root, 'problems'));
    expect(integrityLegacy.records).toHaveLength(1);
    expect(integrityLegacy.legacyNoncanonicalDirectories).toEqual(['legacy-two-sum']);
    expect(integrityLegacy.directoryMismatches).toEqual([]);
    expect((await problems.resolveProblem(1)).metadata.slug).toBe('two-sum');

    // 2. Directory numeric prefix mismatch (0005-wrong has metadata id 4) is reported and blocks mutation
    const mismatchDir = await seedProblemRecord(root, '0005-wrong', {
      id: 4,
      frontendId: '4',
      slug: 'wrong',
      title: 'Wrong Prefix',
      provider: 'local',
    });
    const integrityMismatch = await storage.inspectProblemIntegrity(path.join(root, 'problems'));
    expect(integrityMismatch.directoryMismatches).toEqual([
      {
        problemDir: mismatchDir,
        dirName: '0005-wrong',
        directoryId: 5,
        metadataId: 4,
      },
    ]);
    await expect(problems.pickProblem({ id: 4 })).rejects.toThrow(ConflictError);
    await expect(
      storage.writeProblem(mismatchDir, await storage.readProblem(mismatchDir)),
    ).rejects.toThrow(ConflictError);
    await expect(
      setup.previewSetup({ problemId: 4, rawText: VALID_SETUP_PASTE.replace('20.', '4.') }),
    ).rejects.toThrow(ConflictError);

    // 3. Duplicate metadata.id across different directories fails on listProblems()
    await seedProblemRecord(root, '9999-dup-id', {
      id: 1,
      frontendId: '1',
      slug: 'dup-id',
      title: 'Duplicate ID',
      provider: 'leetcode',
      externalId: '1',
    });
    await expect(storage.listProblems(path.join(root, 'problems'))).rejects.toThrow(ConflictError);
    await expect(problems.resolveProblem(1)).rejects.toThrow(ConflictError);

    // 4. Corrupt problem.json continues to raise StorageCorruptionError
    await rm(path.join(root, 'problems', '9999-dup-id'), { recursive: true, force: true });
    await rm(mismatchDir, { recursive: true, force: true });
    await mkdir(path.join(root, 'problems', '0003-corrupt'), { recursive: true });
    await writeFile(
      path.join(root, 'problems', '0003-corrupt', PROBLEM_FILE_NAME),
      '{corrupt json',
      'utf8',
    );
    await expect(storage.listProblems(path.join(root, 'problems'))).rejects.toThrow(
      StorageCorruptionError,
    );
  });

  it('serializes concurrent pickProblem() calls and setup.applySetup() cleanly without nested-lock deadlock', async () => {
    const { root, storage, problems, setup } = await makeTempWorkspace();

    // Concurrent pickProblem calls for the same ID: first acquires lock and creates,
    // second runs concurrently and reuses cleanly once the first releases.
    const origReadConfig = storage.readConfig.bind(storage);
    const firstPickInsideLock = createDeferred<void>();
    const releaseFirstPick = createDeferred<void>();
    vi.spyOn(storage, 'readConfig').mockImplementationOnce(async () => {
      firstPickInsideLock.resolve();
      await releaseFirstPick.promise;
      return origReadConfig();
    });

    let p1: Promise<Awaited<ReturnType<typeof problems.pickProblem>>> | undefined;
    let p2: Promise<Awaited<ReturnType<typeof problems.pickProblem>>> | undefined;
    try {
      p1 = problems.pickProblem({ id: 1, title: 'Two Sum', difficulty: 'easy' });
      await Promise.race([firstPickInsideLock.promise, p1]);

      p2 = problems.pickProblem({ id: 1, title: 'Two Sum Ignored', difficulty: 'hard' });
      releaseFirstPick.resolve();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect([r1.created, r2.created].filter(Boolean)).toHaveLength(1);
      expect(r1.created).toBe(true);
      expect(r2.created).toBe(false);
      expect(r1.metadata.title).toBe('Two Sum');
      expect(r2.metadata.title).toBe('Two Sum');
      expect(await storage.listProblems(path.join(root, 'problems'))).toHaveLength(1);
    } finally {
      releaseFirstPick.resolve();
      await Promise.allSettled([p1, p2]);
    }

    // SetupManager.applySetup() -> ProblemManager.pickProblem() nested reentrant lock does NOT deadlock,
    // and serializes properly with concurrent pickProblem() on the same workspace.
    const plan = await setup.previewSetup({ problemId: 20, rawText: VALID_SETUP_PASTE });
    const origPick = problems.pickProblem.bind(problems);
    let insideApplyPick = false;
    let pick21CompletedDuringApply = false;
    const applyEnteredPick = createDeferred<void>();
    const releaseApplyPick = createDeferred<void>();

    vi.spyOn(problems, 'pickProblem').mockImplementationOnce(async (input) => {
      insideApplyPick = true;
      applyEnteredPick.resolve();
      try {
        await releaseApplyPick.promise;
        return await origPick(input);
      } finally {
        insideApplyPick = false;
      }
    });

    let applyPromise: Promise<Awaited<ReturnType<typeof setup.applySetup>>> | undefined;
    let pick21Promise: Promise<Awaited<ReturnType<typeof problems.pickProblem>>> | undefined;
    try {
      applyPromise = setup.applySetup(plan);
      await Promise.race([applyEnteredPick.promise, applyPromise]);
      expect(insideApplyPick).toBe(true);

      pick21Promise = problems.pickProblem({ id: 21, title: 'Merge Two Sorted Lists' }).then((res) => {
        pick21CompletedDuringApply = !insideApplyPick;
        return res;
      });

      releaseApplyPick.resolve();

      const [setupResult, pick21Result] = await Promise.all([applyPromise, pick21Promise]);
      expect(setupResult.created).toBe(true);
      expect(setupResult.metadata.id).toBe(20);
      expect(pick21Result.created).toBe(true);
      expect(pick21CompletedDuringApply).toBe(true);
    } finally {
      releaseApplyPick.resolve();
      await Promise.allSettled([applyPromise, pick21Promise]);
    }
  });

  it('enforces mutual exclusion on independent callers, parallel siblings, and symlink aliases while keeping distinct roots independent', async () => {
    const wsA = await makeTempWorkspace();
    const wsB = await makeTempWorkspace();

    const runWithMutexProbe = async (
      probe: { active: number; maxConcurrent: number; events: string[] },
      label: string,
      fn: () => Promise<void>,
    ): Promise<void> => {
      probe.active += 1;
      probe.maxConcurrent = Math.max(probe.maxConcurrent, probe.active);
      expect(probe.active).toBe(1);
      probe.events.push(`${label}:start`);
      try {
        await fn();
        expect(probe.active).toBe(1);
      } finally {
        probe.events.push(`${label}:end`);
        probe.active -= 1;
      }
    };

    const expectNonOverlappingPairs = (events: readonly string[], expectedLabels: readonly string[]) => {
      expect(events).toHaveLength(expectedLabels.length * 2);
      const seenLabels: string[] = [];
      for (let i = 0; i < events.length; i += 2) {
        const start = events[i]!;
        const end = events[i + 1]!;
        expect(start.endsWith(':start')).toBe(true);
        const label = start.slice(0, -':start'.length);
        expect(end).toBe(`${label}:end`);
        seenLabels.push(label);
      }
      expect(seenLabels.sort()).toEqual([...expectedLabels].sort());
    };

    // 1. Two independent callers never enter critical sections concurrently (gate + maxConcurrent)
    const independentProbe = { active: 0, maxConcurrent: 0, events: [] as string[] };
    let firstInFlight = false;
    let caller1StartedResolve!: () => void;
    const caller1Started = new Promise<void>((r) => {
      caller1StartedResolve = r;
    });
    let caller1Release!: () => void;
    const caller1Gate = new Promise<void>((r) => {
      caller1Release = r;
    });

    const p1 = withWorkspaceLock(wsA.root, () =>
      runWithMutexProbe(independentProbe, 'caller1', async () => {
        firstInFlight = true;
        caller1StartedResolve();
        await caller1Gate;
        firstInFlight = false;
      }),
    );

    // Wait until caller1 definitely holds the lock inside its critical section, then launch caller2
    await caller1Started;
    let caller2Entered = false;
    const p2 = withWorkspaceLock(wsA.root, () =>
      runWithMutexProbe(independentProbe, 'caller2', async () => {
        expect(firstInFlight).toBe(false);
        caller2Entered = true;
      }),
    );

    // Give caller2 time to resolve realpath and queue on the lock; it must still be blocked
    await new Promise((r) => setTimeout(r, 20));
    expect(caller2Entered).toBe(false);
    expect(independentProbe.active).toBe(1);

    caller1Release();
    await Promise.all([p1, p2]);
    expect(caller2Entered).toBe(true);
    expect(independentProbe.maxConcurrent).toBe(1);
    expect(independentProbe.active).toBe(0);
    expect(independentProbe.events).toEqual([
      'caller1:start',
      'caller1:end',
      'caller2:start',
      'caller2:end',
    ]);

    // Additional un-gated Promise.all race on independent callers also enforces maxConcurrent === 1
    const raceProbe = { active: 0, maxConcurrent: 0, events: [] as string[] };
    await Promise.all([
      withWorkspaceLock(wsA.root, () =>
        runWithMutexProbe(raceProbe, 'race1', () => new Promise((r) => setTimeout(r, 15))),
      ),
      withWorkspaceLock(wsA.root, () =>
        runWithMutexProbe(raceProbe, 'race2', () => new Promise((r) => setTimeout(r, 5))),
      ),
    ]);
    expect(raceProbe.maxConcurrent).toBe(1);
    expect(raceProbe.active).toBe(0);
    expectNonOverlappingPairs(raceProbe.events, ['race1', 'race2']);

    // 2. Sequential nested acquisition does not deadlock &
    // 3. Parallel sibling operations spawned inside one lock-owning context serialize strictly
    const siblingProbe = { active: 0, maxConcurrent: 0, events: [] as string[] };
    const nestedEvents: string[] = [];
    await withWorkspaceLock(wsA.root, async () => {
      nestedEvents.push('outer:start');

      await withWorkspaceLock(wsA.root, async () => {
        nestedEvents.push('seq-child:start');
        await withWorkspaceLock(wsA.root, async () => {
          nestedEvents.push('seq-grandchild');
        });
        nestedEvents.push('seq-child:end');
      });

      await Promise.all([
        withWorkspaceLock(wsA.root, () =>
          runWithMutexProbe(siblingProbe, 'sib1', async () => {
            nestedEvents.push('sib1:start');
            await new Promise((r) => setTimeout(r, 20));
            nestedEvents.push('sib1:end');
          }),
        ),
        withWorkspaceLock(wsA.root, () =>
          runWithMutexProbe(siblingProbe, 'sib2', async () => {
            nestedEvents.push('sib2:start');
            await new Promise((r) => setTimeout(r, 5));
            nestedEvents.push('sib2:end');
          }),
        ),
      ]);

      nestedEvents.push('outer:end');
    });
    expect(siblingProbe.maxConcurrent).toBe(1);
    expect(siblingProbe.active).toBe(0);
    expectNonOverlappingPairs(siblingProbe.events, ['sib1', 'sib2']);
    expect(nestedEvents.slice(0, 4)).toEqual([
      'outer:start',
      'seq-child:start',
      'seq-grandchild',
      'seq-child:end',
    ]);
    expect(nestedEvents.at(-1)).toBe('outer:end');

    // 4. Rejected nested operations release child slot cleanly while retaining outer lock
    const rejectEvents: string[] = [];
    await withWorkspaceLock(wsA.root, async () => {
      rejectEvents.push('outer:start');
      await expect(
        withWorkspaceLock(wsA.root, async () => {
          rejectEvents.push('nested-fail');
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      await withWorkspaceLock(wsA.root, async () => {
        rejectEvents.push('nested-recover');
      });
      rejectEvents.push('outer:end');
    });
    expect(rejectEvents).toEqual(['outer:start', 'nested-fail', 'nested-recover', 'outer:end']);

    await withWorkspaceLock(wsA.root, async () => {
      rejectEvents.push('after-outer');
    });
    expect(rejectEvents).toContain('after-outer');

    // 5. Different workspace roots execute truly concurrently without blocking each other
    let aEntered!: () => void;
    const waitA = new Promise<void>((r) => {
      aEntered = r;
    });
    let bEntered!: () => void;
    const waitB = new Promise<void>((r) => {
      bEntered = r;
    });
    let crossRootConcurrent = 0;
    let maxCrossRootConcurrent = 0;

    await Promise.all([
      withWorkspaceLock(wsA.root, async () => {
        crossRootConcurrent += 1;
        maxCrossRootConcurrent = Math.max(maxCrossRootConcurrent, crossRootConcurrent);
        aEntered();
        await waitB;
        crossRootConcurrent -= 1;
      }),
      withWorkspaceLock(wsB.root, async () => {
        crossRootConcurrent += 1;
        maxCrossRootConcurrent = Math.max(maxCrossRootConcurrent, crossRootConcurrent);
        bEntered();
        await waitA;
        crossRootConcurrent -= 1;
      }),
    ]);
    expect(maxCrossRootConcurrent).toBe(2);

    // 6. Realpath symlink alias shares the exact same lock identity (mutual exclusion + reentrancy)
    const aliasParent = await mkdtemp(path.join(os.tmpdir(), 'leetx-alias-'));
    tempDirs.push(aliasParent);
    const aliasRoot = path.join(aliasParent, 'wsA-link');
    await symlink(wsA.root, aliasRoot, 'dir');

    const aliasProbe = { active: 0, maxConcurrent: 0, events: [] as string[] };
    await Promise.all([
      withWorkspaceLock(wsA.root, () =>
        runWithMutexProbe(aliasProbe, 'real', () => new Promise((r) => setTimeout(r, 20))),
      ),
      withWorkspaceLock(aliasRoot, () =>
        runWithMutexProbe(aliasProbe, 'alias', () => new Promise((r) => setTimeout(r, 5))),
      ),
    ]);
    expect(aliasProbe.maxConcurrent).toBe(1);
    expect(aliasProbe.active).toBe(0);
    expectNonOverlappingPairs(aliasProbe.events, ['real', 'alias']);

    let reentrantAliasRan = false;
    await withWorkspaceLock(wsA.root, async () => {
      await withWorkspaceLock(aliasRoot, async () => {
        reentrantAliasRan = true;
      });
    });
    expect(reentrantAliasRan).toBe(true);
  });
});
