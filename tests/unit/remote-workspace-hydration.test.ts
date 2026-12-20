import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  EXAMPLES_TEST_FILE_NAME,
  NOTES_FILE_NAME,
  PROBLEM_FILE_NAME,
  README_FILE_NAME,
  REMOTE_DESCRIPTION_FILE_NAME,
  REMOTE_EXAMPLES_BASELINE_FILE_NAME,
} from '../../src/config/defaults.js';
import { ProblemMetadataSchema, type ProblemMetadata } from '../../src/config/schema.js';
import { ApproachManager } from '../../src/core/approach-manager.js';
import {
  ConfigValidationError,
  ConflictError,
  InvalidIdentifierError,
  LeetxError,
  TransactionRollbackError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import type { ProblemDetail } from '../../src/providers/provider.interface.js';
import { atomicWriteJson, pathExists, withWorkspaceLock } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const tempDirs: string[] = [];

async function makeWorkspace(options?: {
  readonly removeDir?: ((dirPath: string) => Promise<void>) | undefined;
  readonly renamePath?: ((oldPath: string, newPath: string) => Promise<void>) | undefined;
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-hydrate-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage, {
    removeDir: options?.removeDir,
    renamePath: options?.renamePath,
  });
  const approaches = new ApproachManager(storage, problems);
  const submissions = new SubmissionManager(storage, problems, approaches);
  const testCases = new TestCaseManager(storage, problems);
  await workspace.initWorkspace({ defaultLanguage: 'python3' });
  return { root, storage, workspace, problems, approaches, submissions, testCases };
}

function makeProblemDetail(overrides: Partial<ProblemDetail> = {}): ProblemDetail {
  return {
    id: 1,
    frontendId: '1',
    slug: 'two-sum',
    title: 'Two Sum',
    difficulty: 'easy',
    tags: ['Array', 'Hash Table'],
    isPaidOnly: false,
    descriptionMarkdown: 'Given an array of integers `nums` and an integer `target`.',
    constraints: ['2 <= nums.length <= 10^4'],
    examples: [
      {
        id: 'ex-1',
        name: 'example-1',
        args: [[2, 7, 11, 15], 9],
        expected: [0, 1],
        comparisonMode: 'exact',
      },
    ],
    signature: {
      kind: 'function',
      className: 'Solution',
      methodName: 'twoSum',
      params: [
        { name: 'nums', type: 'int[]' },
        { name: 'target', type: 'int' },
      ],
      returnType: 'int[]',
    },
    starterSnippets: {
      python3: 'class Solution:\n    def twoSum(self, nums: List[int], target: int) -> List[int]:\n        pass',
      java: 'class Solution {\n    public int[] twoSum(int[] nums, int target) {\n    }\n}',
    },
    url: 'https://leetcode.com/problems/two-sum/',
    ...overrides,
  };
}

async function seedRawProblem(
  root: string,
  dirName: string,
  metadata: ProblemMetadata,
): Promise<string> {
  const dir = path.join(root, 'problems', dirName);
  await mkdir(path.join(dir, 'approaches'), { recursive: true });
  await mkdir(path.join(dir, 'submissions'), { recursive: true });
  await mkdir(path.join(dir, 'tests'), { recursive: true });
  await atomicWriteJson(path.join(dir, PROBLEM_FILE_NAME), metadata);
  await atomicWriteJson(path.join(dir, 'tests', EXAMPLES_TEST_FILE_NAME), {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    cases: [],
  });
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Phase 4.3.6B-2 Atomic Remote Workspace Hydration', () => {
  it('creates new remote problems, allocates IDs safely on collision or non-numeric externalId, and isolates providers', async () => {
    const { root, storage, problems } = await makeWorkspace();

    // Local problem #1 already exists
    const localPick = await problems.pickProblem({
      id: 1,
      title: 'My Custom Problem',
      slug: 'my-custom-problem',
    });
    const localNotesPath = path.join(localPick.problemDir, NOTES_FILE_NAME);
    await writeFile(localNotesPath, '# Local custom notes\n', 'utf8');

    // Hydrate remote LeetCode externalId='1': local #1 is occupied, so allocates maxExisting + 1 = 2
    const leetcode1 = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail(),
      fetchedAt: '2026-12-12T08:00:00Z',
    });
    expect(leetcode1.created).toBe(true);
    expect(leetcode1.workspaceId).toBe(2);
    expect(path.basename(leetcode1.problemDir)).toBe('0002-two-sum');
    expect(leetcode1.metadata.source).toEqual({
      provider: 'leetcode',
      externalId: '1',
      url: 'https://leetcode.com/problems/two-sum/',
      isPaidOnly: false,
      fetchedAt: '2026-12-12T08:00:00Z',
    });
    expect((await storage.readState()).activeProblemId).toBe(2);
    // Local #1 untouched
    expect(await readFile(localNotesPath, 'utf8')).toBe('# Local custom notes\n');
    expect((await storage.readProblem(localPick.problemDir)).title).toBe('My Custom Problem');

    // Different provider sharing same externalId='1' gets its own workspace ID (3) and coexists
    const otherProvider1 = await problems.hydrateRemoteProblem({
      provider: 'lintcode',
      externalId: '1',
      detail: makeProblemDetail({
        title: 'A + B Problem',
        slug: 'a-plus-b',
        url: 'https://lintcode.com/problem/1/',
      }),
    });
    expect(otherProvider1.created).toBe(true);
    expect(otherProvider1.workspaceId).toBe(3);

    // Available numeric externalId (704) uses 704 directly
    const leetcode704 = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '704',
      detail: makeProblemDetail({
        id: 704,
        frontendId: '704',
        slug: 'binary-search',
        title: 'Binary Search',
      }),
    });
    expect(leetcode704.created).toBe(true);
    expect(leetcode704.workspaceId).toBe(704);
    expect(path.basename(leetcode704.problemDir)).toBe('0704-binary-search');

    // Non-numeric externalId allocates maxExisting (704) + 1 = 705
    const codeforces = await problems.hydrateRemoteProblem({
      provider: 'codeforces',
      externalId: 'cf-1900A',
      detail: makeProblemDetail({
        id: 1900,
        frontendId: '1900A',
        slug: 'cover-in-water',
        title: 'Cover in Water',
      }),
    });
    expect(codeforces.created).toBe(true);
    expect(codeforces.workspaceId).toBe(705);
    expect((await problems.resolveProblem('codeforces:cf-1900A')).metadata.id).toBe(705);

    // Overflow guard at Number.MAX_SAFE_INTEGER
    const now = new Date().toISOString();
    await seedRawProblem(
      root,
      `${Number.MAX_SAFE_INTEGER}-max-id`,
      ProblemMetadataSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: Number.MAX_SAFE_INTEGER,
        frontendId: 'MAX',
        slug: 'max-id',
        title: 'Max ID',
        difficulty: 'hard',
        tags: [],
        source: { provider: 'local', isPaidOnly: false },
        constraints: [],
        starterSnippets: {},
        status: 'unstarted',
        activeApproach: null,
        revision: { count: 0, confidence: null, lastReviewedAt: null, dueAt: null },
        createdAt: now,
        updatedAt: now,
      }),
    );
    await expect(
      problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: 'non-numeric-overflow',
        detail: makeProblemDetail({ slug: 'overflow-check' }),
      }),
    ).rejects.toThrow(ConflictError);
  });

  it('deduplicates re-fetches, supports legacy records without externalId, and rejects duplicate provider identities', async () => {
    const { root, problems } = await makeWorkspace();
    const now = new Date().toISOString();

    // Seed legacy remote record without source.externalId
    await seedRawProblem(
      root,
      '0042-legacy-remote',
      ProblemMetadataSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 42,
        frontendId: '42',
        slug: 'legacy-remote',
        title: 'Old Title',
        difficulty: 'medium',
        tags: [],
        source: { provider: 'leetcode', isPaidOnly: false },
        constraints: [],
        starterSnippets: {},
        status: 'in_progress',
        activeApproach: 'two-pointers',
        revision: { count: 3, confidence: 4, lastReviewedAt: now, dueAt: null },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    );

    // Legacy slug fallback reuses workspaceId=42 and backfills externalId='420'
    const backfilled = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '420',
      detail: makeProblemDetail({
        id: 420,
        frontendId: '42',
        slug: 'legacy-remote',
        title: 'Refreshed Title',
      }),
    });
    expect(backfilled.created).toBe(false);
    expect(backfilled.workspaceId).toBe(42);
    expect(path.basename(backfilled.problemDir)).toBe('0042-legacy-remote');
    expect(backfilled.metadata.source.externalId).toBe('420');
    expect(backfilled.metadata.status).toBe('in_progress');
    expect(backfilled.metadata.activeApproach).toBe('two-pointers');

    // Re-fetch by (provider, externalId) updates same directory again
    const refetched = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '420',
      detail: makeProblemDetail({
        id: 420,
        frontendId: '42',
        slug: 'legacy-remote',
        title: 'Refreshed Title v2',
      }),
    });
    expect(refetched.created).toBe(false);
    expect(refetched.workspaceId).toBe(42);
    expect(refetched.metadata.title).toBe('Refreshed Title v2');

    // Duplicate provider externalId present across two folders -> rejected (never silently picks first)
    await seedRawProblem(
      root,
      '0099-dup-ext',
      ProblemMetadataSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        id: 99,
        frontendId: '42',
        slug: 'dup-ext',
        title: 'Dup Ext',
        difficulty: 'easy',
        tags: [],
        source: { provider: 'leetcode', externalId: '420', isPaidOnly: false },
        constraints: [],
        starterSnippets: {},
        status: 'unstarted',
        activeApproach: null,
        revision: { count: 0, confidence: null, lastReviewedAt: null, dueAt: null },
        createdAt: now,
        updatedAt: now,
      }),
    );
    await expect(
      problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '420',
        detail: makeProblemDetail({ id: 420, frontendId: '42', slug: 'legacy-remote' }),
      }),
    ).rejects.toThrow(ConflictError);

    // Duplicate provider slug fallback (two legacy folders without externalId sharing slug)
    await rm(path.join(root, 'problems', '0099-dup-ext'), { recursive: true, force: true });
    for (const [id, dir] of [
      [101, '0101-same-slug'],
      [102, '0102-same-slug'],
    ] as const) {
      await seedRawProblem(
        root,
        dir,
        ProblemMetadataSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          id,
          frontendId: String(id),
          slug: 'shared-slug',
          title: 'Shared',
          difficulty: 'easy',
          tags: [],
          source: { provider: 'leetcode', isPaidOnly: false },
          constraints: [],
          starterSnippets: {},
          status: 'unstarted',
          activeApproach: null,
          revision: { count: 0, confidence: null, lastReviewedAt: null, dueAt: null },
          createdAt: now,
          updatedAt: now,
        }),
      );
    }
    await expect(
      problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '777',
        detail: makeProblemDetail({ id: 777, frontendId: '777', slug: 'shared-slug' }),
      }),
    ).rejects.toThrow(ConflictError);
  });

  it('preserves approaches, submissions, notes, custom tests, user files, and local metadata fields on re-fetch', async () => {
    const { storage, problems, approaches, submissions, testCases } = await makeWorkspace();

    const first = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({ title: 'Two Sum Original' }),
      fetchedAt: '2026-12-01T00:00:00.000Z',
    });

    // User creates approach, promotes submission, edits notes, adds custom test + custom file, and sets activeLanguage
    const approachRes = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
      activate: true,
    });
    await writeFile(approachRes.solutionFilePath, '# User working python solution\n', 'utf8');
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
    });
    const readmePath = path.join(first.problemDir, README_FILE_NAME);
    await writeFile(readmePath, '# Custom User README\nKeep my personal problem writeup.\n', 'utf8');
    const notesPath = path.join(first.problemDir, NOTES_FILE_NAME);
    await writeFile(notesPath, '# My private study notes\n', 'utf8');
    const customUserFile = path.join(first.problemDir, 'scratch.txt');
    await writeFile(customUserFile, 'keep me intact', 'utf8');
    await testCases.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[1,9], 10]',
      expectedJson: '[0,1]',
      suite: 'custom',
      name: 'my-custom',
    });
    await approaches.activateContext(1, 'hashmap', 'cpp');

    // Update local problem status/revision manually
    const beforeMeta = await storage.readProblem(first.problemDir);
    await storage.writeProblem(first.problemDir, {
      ...beforeMeta,
      status: 'solved',
      revision: { count: 2, confidence: 5, lastReviewedAt: '2026-12-10T00:00:00.000Z', dueAt: null },
    });

    // Re-fetch with updated title, tags, constraints, and examples
    const refreshed = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        title: 'Two Sum Updated Title',
        difficulty: 'medium',
        tags: ['Array', 'Hash Table', 'Two Pointers'],
        descriptionMarkdown: 'Updated problem prose.',
        constraints: ['2 <= nums.length <= 10^5'],
        examples: [
          {
            id: 'ex-1',
            name: 'example-1',
            args: [[2, 7, 11, 15], 9],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
          {
            id: 'ex-2',
            name: 'example-2',
            args: [[3, 2, 4], 6],
            expected: [1, 2],
            comparisonMode: 'exact',
          },
        ],
      }),
      fetchedAt: '2026-12-12T12:00:00.000Z',
    });

    expect(refreshed.created).toBe(false);
    expect(refreshed.problemDir).toBe(first.problemDir);
    expect(refreshed.metadata.title).toBe('Two Sum Updated Title');
    expect(refreshed.metadata.difficulty).toBe('medium');
    expect(refreshed.metadata.tags).toEqual(['Array', 'Hash Table', 'Two Pointers']);
    expect(refreshed.metadata.constraints).toEqual(['2 <= nums.length <= 10^5']);
    expect(refreshed.metadata.source.fetchedAt).toBe('2026-12-12T12:00:00.000Z');
    // Locally-owned metadata preserved
    expect(refreshed.metadata.id).toBe(1);
    expect(refreshed.metadata.status).toBe('solved');
    expect(refreshed.metadata.activeApproach).toBe('hashmap');
    expect(refreshed.metadata.revision.count).toBe(2);
    expect(refreshed.metadata.createdAt).toBe(beforeMeta.createdAt);

    // User files, approaches, submissions, custom tests, and workspace activeLanguage preserved
    expect(await readFile(approachRes.solutionFilePath, 'utf8')).toBe(
      '# User working python solution\n',
    );
    expect(await readFile(notesPath, 'utf8')).toBe('# My private study notes\n');
    expect(await readFile(customUserFile, 'utf8')).toBe('keep me intact');
    const customSuite = await storage.readTestCases(path.join(first.problemDir, 'tests'), 'custom');
    expect(customSuite.cases).toHaveLength(1);
    const examplesSuite = await storage.readTestCases(
      path.join(first.problemDir, 'tests'),
      'examples',
    );
    expect(examplesSuite.cases).toHaveLength(2);
    expect(await readFile(readmePath, 'utf8')).toBe(
      '# Custom User README\nKeep my personal problem writeup.\n',
    );
    const descriptionText = await readFile(
      path.join(first.problemDir, REMOTE_DESCRIPTION_FILE_NAME),
      'utf8',
    );
    expect(descriptionText).toContain('Managed by LeetX remote sync');
    expect(descriptionText).toContain('Updated problem prose.');
    const state = await storage.readState();
    expect(state.activeProblemId).toBe(1);
    expect(state.activeApproach).toBe('hashmap');
    expect(state.activeLanguage).toBe('cpp');
  });

  it('maintains transaction safety across validation, staging, promotion, and cleanup failures', async () => {
    // 1. Failure before staging (invalid detail / disallowed provider / empty externalId) leaves workspace untouched
    const ws1 = await makeWorkspace();
    await expect(
      ws1.problems.hydrateRemoteProblem({
        provider: 'local',
        externalId: '1',
        detail: makeProblemDetail(),
      }),
    ).rejects.toThrow(InvalidIdentifierError);
    await expect(
      ws1.problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '   ',
        detail: makeProblemDetail(),
      }),
    ).rejects.toThrow(InvalidIdentifierError);
    await expect(
      ws1.problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({ descriptionMarkdown: '   ' }),
      }),
    ).rejects.toThrow(ConfigValidationError);
    expect(await readdir(path.join(ws1.root, 'problems'))).toEqual([]);
    expect((await ws1.storage.readState()).activeProblemId).toBeNull();

    // 2. Failure during staging (new create): staging directory is removed, target never appears
    vi.spyOn(ws1.storage, 'writeProblem').mockRejectedValueOnce(new Error('Staging disk error'));
    await expect(
      ws1.problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail(),
      }),
    ).rejects.toThrow('Staging disk error');
    expect(await readdir(path.join(ws1.root, 'problems'))).toEqual([]);
    expect((await ws1.storage.readState()).activeProblemId).toBeNull();

    // 3. Failure during promotion (new create renamePath fails -> staging removed, state intact)
    let failNextRename = true;
    const renameErr = new Error('Promotion rename failure');
    const ws2 = await makeWorkspace({
      renamePath: async (oldPath, newPath) => {
        if (failNextRename) {
          failNextRename = false;
          throw renameErr;
        }
        const { rename } = await import('node:fs/promises');
        await rename(oldPath, newPath);
      },
    });
    await expect(
      ws2.problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail(),
      }),
    ).rejects.toThrow('Promotion rename failure');
    expect(await readdir(path.join(ws2.root, 'problems'))).toEqual([]);
    expect((await ws2.storage.readState()).activeProblemId).toBeNull();

    // 4. Mid-promotion failure during re-fetch update rolls back ALL promoted files and state
    const hydrated = await ws2.problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({ title: 'Stable Title' }),
    });
    const origReadme = await readFile(path.join(hydrated.problemDir, README_FILE_NAME), 'utf8');
    const origDescription = await readFile(
      path.join(hydrated.problemDir, REMOTE_DESCRIPTION_FILE_NAME),
      'utf8',
    );

    // Fail on the 2nd rename (DESCRIPTION.md) after problem.json already promoted
    let renameCalls = 0;
    const { rename } = await import('node:fs/promises');
    const wsUpdateFail = new ProblemManager(ws2.root, ws2.storage, {
      renamePath: async (oldPath, newPath) => {
        renameCalls += 1;
        if (renameCalls === 2) {
          throw new Error('Mid-update DESCRIPTION promotion error');
        }
        await rename(oldPath, newPath);
      },
    });
    await expect(
      wsUpdateFail.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({
          title: 'Rolled Back Title',
          descriptionMarkdown: 'Should never remain visible.',
        }),
      }),
    ).rejects.toThrow('Mid-update DESCRIPTION promotion error');

    expect((await ws2.storage.readProblem(hydrated.problemDir)).title).toBe('Stable Title');
    expect(await readFile(path.join(hydrated.problemDir, README_FILE_NAME), 'utf8')).toBe(
      origReadme,
    );
    expect(
      await readFile(path.join(hydrated.problemDir, REMOTE_DESCRIPTION_FILE_NAME), 'utf8'),
    ).toBe(origDescription);
    expect(
      (await readdir(path.join(ws2.root, 'problems'))).filter((n) => n.startsWith('.staging')),
    ).toEqual([]);

    // 5. Post-commit staging cleanup failure does NOT roll back committed data and emits a safe diagnostic warning
    const cleanupErr = Object.assign(new Error('Simulated EACCES removing /secret/host/path'), {
      code: 'EACCES',
    });
    const wsCleanupFail = new ProblemManager(ws2.root, ws2.storage, {
      removeDir: async () => {
        throw cleanupErr;
      },
    });
    const postCleanupRes = await wsCleanupFail.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        title: 'Committed Despite Cleanup Fail',
        descriptionMarkdown: 'Committed description.',
      }),
    });

    expect(postCleanupRes.metadata.title).toBe('Committed Despite Cleanup Fail');
    expect((await ws2.storage.readProblem(hydrated.problemDir)).title).toBe(
      'Committed Despite Cleanup Fail',
    );
    expect(await readFile(path.join(hydrated.problemDir, README_FILE_NAME), 'utf8')).toBe(
      origReadme,
    );
    expect(
      await readFile(path.join(hydrated.problemDir, REMOTE_DESCRIPTION_FILE_NAME), 'utf8'),
    ).toContain('Committed description.');
    expect(await pathExists(hydrated.problemDir)).toBe(true);
    expect(postCleanupRes.warnings).toHaveLength(1);
    expect(postCleanupRes.warnings?.[0]).toContain('.staging-hydrate-update-');
    expect(postCleanupRes.warnings?.[0]).toContain('code=EACCES');
    expect(postCleanupRes.warnings?.[0]).not.toContain('/secret/host/path');

    // Genuine pre-commit failure (writeState throws after file renames) still rolls back committed files
    const preCommitStorage = new JsonStorageBackend(ws2.root);
    const writeStateErr = new Error('Simulated pre-commit state write failure');
    vi.spyOn(preCommitStorage, 'writeState').mockRejectedValueOnce(writeStateErr);
    const wsPreCommitFail = new ProblemManager(ws2.root, preCommitStorage);
    await expect(
      wsPreCommitFail.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({
          title: 'Should Roll Back Pre-Commit',
          descriptionMarkdown: 'Should roll back.',
        }),
      }),
    ).rejects.toThrow(writeStateErr);
    expect((await ws2.storage.readProblem(hydrated.problemDir)).title).toBe(
      'Committed Despite Cleanup Fail',
    );
    expect(
      await readFile(path.join(hydrated.problemDir, REMOTE_DESCRIPTION_FILE_NAME), 'utf8'),
    ).toContain('Committed description.');
  });

  it('serializes concurrent hydration of identical and distinct problems without nested-lock deadlocks', async () => {
    const { root, storage, problems } = await makeWorkspace();

    // Concurrent hydration of the exact same remote problem -> first creates, second updates cleanly
    const [h1, h2] = await Promise.all([
      problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({ title: 'Two Sum First' }),
      }),
      problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({ title: 'Two Sum Second' }),
      }),
    ]);

    expect([h1.created, h2.created].filter(Boolean)).toHaveLength(1);
    expect(h1.workspaceId).toBe(1);
    expect(h2.workspaceId).toBe(1);
    expect(await storage.listProblems(path.join(root, 'problems'))).toHaveLength(1);

    // Concurrent hydration of distinct problems with non-numeric IDs -> distinct workspace IDs
    const [d1, d2] = await Promise.all([
      problems.hydrateRemoteProblem({
        provider: 'codeforces',
        externalId: 'A',
        detail: makeProblemDetail({ id: 10, frontendId: 'A', slug: 'prob-a', title: 'Prob A' }),
      }),
      problems.hydrateRemoteProblem({
        provider: 'codeforces',
        externalId: 'B',
        detail: makeProblemDetail({ id: 11, frontendId: 'B', slug: 'prob-b', title: 'Prob B' }),
      }),
    ]);
    expect(new Set([d1.workspaceId, d2.workspaceId]).size).toBe(2);
    expect(await storage.listProblems(path.join(root, 'problems'))).toHaveLength(3);

    // No deadlock when called inside an outer withWorkspaceLock context
    const nested = await withWorkspaceLock(root, () =>
      problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '704',
        detail: makeProblemDetail({
          id: 704,
          frontendId: '704',
          slug: 'binary-search',
          title: 'Binary Search',
        }),
      }),
    );
    expect(nested.created).toBe(true);
    expect(nested.workspaceId).toBe(704);
    expect((await storage.readState()).activeProblemId).toBe(704);
  });

  it('preserves user-modified README and user modifications/additions/deletions in examples.json and custom.json across re-fetches', async () => {
    const { storage, problems, testCases } = await makeWorkspace();

    const first = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        descriptionMarkdown: 'Initial remote description v1.',
        examples: [
          {
            id: 'ex-1',
            name: 'example-1',
            args: [[2, 7, 11, 15], 9],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
          {
            id: 'ex-2',
            name: 'example-2',
            args: [[3, 2, 4], 6],
            expected: [1, 2],
            comparisonMode: 'exact',
          },
        ],
      }),
    });

    const testsDir = path.join(first.problemDir, 'tests');
    const readmePath = path.join(first.problemDir, README_FILE_NAME);
    const descriptionPath = path.join(first.problemDir, REMOTE_DESCRIPTION_FILE_NAME);

    expect(await pathExists(path.join(testsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME))).toBe(true);
    expect(await readFile(descriptionPath, 'utf8')).toContain('Initial remote description v1.');

    // User customizes README.md
    const customReadme = '# My Solution Notes\nDo NOT clobber my README.\n';
    await writeFile(readmePath, customReadme, 'utf8');

    // User edits ex-1 directly (e.g. switches comparisonMode to unordered_array & customizes name)
    const initialExamples = await storage.readTestCases(testsDir, 'examples');
    await storage.writeTestCases(testsDir, 'examples', {
      ...initialExamples,
      cases: initialExamples.cases.map((tc) =>
        tc.id === 'ex-1' ? { ...tc, name: 'user-edited-ex-1', comparisonMode: 'unordered_array' } : tc,
      ),
    });

    // User removes ex-2 and adds user-owned cases to BOTH examples (default suite) and custom
    await testCases.removeTestCase({ problemIdentifier: 1, caseId: 'ex-2', suite: 'examples' });
    await testCases.addTestCase({
      problemIdentifier: 1,
      suite: 'examples',
      name: 'user-added-in-examples',
      argsJson: '[[0, 0], 0]',
      expectedJson: '[0, 1]',
    });
    await testCases.addTestCase({
      problemIdentifier: 1,
      suite: 'custom',
      name: 'user-custom-case',
      argsJson: '[[5, 5], 10]',
      expectedJson: '[0, 1]',
    });

    // Upstream re-fetch updates description, changes ex-1 & ex-2, and adds a brand-new ex-3 (which collides with user's ex-3!)
    const refreshed = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        descriptionMarkdown: 'Updated remote description v2.',
        examples: [
          {
            id: 'ex-1',
            name: 'upstream-v2-ex-1',
            args: [[1, 2], 3],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
          {
            id: 'ex-2',
            name: 'upstream-v2-ex-2',
            args: [[4, 5], 9],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
          {
            id: 'ex-3',
            name: 'upstream-new-ex-3',
            args: [[6, 7], 13],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
        ],
      }),
    });

    // README preserved untouched while DESCRIPTION.md synced cleanly
    expect(refreshed.updatedFields).not.toContain('readme');
    expect(refreshed.updatedFields).toContain('description');
    expect(await readFile(readmePath, 'utf8')).toBe(customReadme);
    expect(await readFile(descriptionPath, 'utf8')).toContain('Updated remote description v2.');

    // Check examples.json ownership:
    // - ex-1 kept user's edit (not overwritten!)
    // - ex-2 not resurrected after user removed it
    // - ex-3 kept user's added case (not overwritten!)
    // - upstream ex-3 added under allocated ex-4!
    const examplesAfterSecond = await storage.readTestCases(testsDir, 'examples');
    expect(examplesAfterSecond.cases.find((c) => c.id === 'ex-1')).toMatchObject({
      name: 'user-edited-ex-1',
      comparisonMode: 'unordered_array',
      args: [[2, 7, 11, 15], 9],
    });
    expect(examplesAfterSecond.cases.find((c) => c.id === 'ex-2')).toBeUndefined();
    expect(examplesAfterSecond.cases.find((c) => c.id === 'ex-3')).toMatchObject({
      name: 'user-added-in-examples',
      args: [[0, 0], 0],
    });
    expect(examplesAfterSecond.cases.find((c) => c.id === 'ex-4')).toMatchObject({
      name: 'upstream-new-ex-3',
      args: [[6, 7], 13],
    });

    // custom.json completely untouched
    const customAfterSecond = await storage.readTestCases(testsDir, 'custom');
    expect(customAfterSecond.cases).toHaveLength(1);
    expect(customAfterSecond.cases[0]?.name).toBe('user-custom-case');

    // Third re-fetch updates the remapped remote-owned ex-4 in place without duplicating it or touching user edits
    await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        descriptionMarkdown: 'Updated remote description v3.',
        examples: [
          {
            id: 'ex-1',
            name: 'upstream-v3-ex-1',
            args: [[9, 9], 18],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
          {
            id: 'ex-2',
            name: 'upstream-v3-ex-2',
            args: [[8, 8], 16],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
          {
            id: 'ex-3',
            name: 'upstream-v3-ex-3-updated',
            args: [[7, 7], 14],
            expected: [0, 1],
            comparisonMode: 'exact',
          },
        ],
      }),
    });

    const examplesAfterThird = await storage.readTestCases(testsDir, 'examples');
    expect(examplesAfterThird.cases).toHaveLength(3);
    expect(examplesAfterThird.cases.find((c) => c.id === 'ex-1')?.name).toBe('user-edited-ex-1');
    expect(examplesAfterThird.cases.find((c) => c.id === 'ex-3')?.name).toBe(
      'user-added-in-examples',
    );
    expect(examplesAfterThird.cases.find((c) => c.id === 'ex-4')).toMatchObject({
      name: 'upstream-v3-ex-3-updated',
      args: [[7, 7], 14],
    });
  });

  it('uses detail.frontendId for workspace numbering when externalId diverges while preserving source.externalId', async () => {
    const { problems } = await makeWorkspace();

    const result = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '2900',
      detail: makeProblemDetail({
        id: 2900,
        frontendId: '2696',
        slug: 'some-problem',
        title: 'Some Problem',
      }),
    });

    expect(result.created).toBe(true);
    expect(result.workspaceId).toBe(2696);
    expect(path.basename(result.problemDir)).toBe('2696-some-problem');
    expect(result.metadata.frontendId).toBe('2696');
    expect(result.metadata.source.externalId).toBe('2900');

    const resolved = await problems.resolveProblem('leetcode:2900');
    expect(resolved.metadata.id).toBe(2696);
  });

  it('falls back safely when detail.frontendId collides with an existing local workspace problem', async () => {
    const { storage, problems } = await makeWorkspace();

    const localPick = await problems.pickProblem({
      id: 2696,
      title: 'Existing Local Problem',
      slug: 'existing-local-problem',
    });
    const localNotesPath = path.join(localPick.problemDir, NOTES_FILE_NAME);
    await writeFile(localNotesPath, '# Keep my local notes\n', 'utf8');

    const result = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '2900',
      detail: makeProblemDetail({
        id: 2900,
        frontendId: '2696',
        slug: 'some-problem',
        title: 'Some Problem',
      }),
    });

    expect(result.created).toBe(true);
    expect(result.workspaceId).toBe(2697);
    expect(path.basename(result.problemDir)).toBe('2697-some-problem');
    expect(result.metadata.frontendId).toBe('2696');
    expect(result.metadata.source.externalId).toBe('2900');
    expect(await readFile(localNotesPath, 'utf8')).toBe('# Keep my local notes\n');
    expect((await storage.readProblem(localPick.problemDir)).title).toBe('Existing Local Problem');
  });

  it('falls back to maxExistingId + 1 for non-numeric frontendId even when externalId is numeric', async () => {
    const { problems } = await makeWorkspace();

    await problems.pickProblem({
      id: 50,
      title: 'Existing Problem 50',
      slug: 'existing-50',
    });

    const result = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '2901',
      detail: makeProblemDetail({
        id: 2901,
        frontendId: 'LCR 001',
        slug: 'lcr-001',
        title: 'LCR 001',
      }),
    });

    expect(result.created).toBe(true);
    expect(result.workspaceId).toBe(51);
    expect(path.basename(result.problemDir)).toBe('0051-lcr-001');
    expect(result.metadata.frontendId).toBe('LCR 001');
    expect(result.metadata.source.externalId).toBe('2901');
  });

  it('ignores unsafe numeric frontendId greater than Number.MAX_SAFE_INTEGER and uses fallback', async () => {
    const { problems } = await makeWorkspace();

    await problems.pickProblem({
      id: 10,
      title: 'Existing Problem 10',
      slug: 'existing-10',
    });

    const unsafeFrontendId = String(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    const result = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '2902',
      detail: makeProblemDetail({
        id: 2902,
        frontendId: unsafeFrontendId,
        slug: 'unsafe-frontend-id',
        title: 'Unsafe Frontend ID',
      }),
    });

    expect(result.created).toBe(true);
    expect(result.workspaceId).toBe(11);
    expect(path.basename(result.problemDir)).toBe('0011-unsafe-frontend-id');
    expect(result.metadata.frontendId).toBe(unsafeFrontendId);
    expect(result.metadata.source.externalId).toBe('2902');
  });

  it('prevents overwriting an existing directory on disk whose prefix collides with detail.frontendId', async () => {
    const { root, problems } = await makeWorkspace();

    const collidingDiskDir = path.join(root, 'problems', '2696-untracked-user-dir');
    await mkdir(collidingDiskDir, { recursive: true });
    const preservedFile = path.join(collidingDiskDir, 'user-scratch.txt');
    await writeFile(preservedFile, 'do not overwrite', 'utf8');

    const result = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '2900',
      detail: makeProblemDetail({
        id: 2900,
        frontendId: '2696',
        slug: 'some-problem',
        title: 'Some Problem',
      }),
    });

    expect(result.created).toBe(true);
    expect(result.workspaceId).toBe(1);
    expect(path.basename(result.problemDir)).toBe('0001-some-problem');
    expect(await readFile(preservedFile, 'utf8')).toBe('do not overwrite');
  });

  it('rejects symlinked problems root, problem directory, tests directory, and regular problem files across create, update, listing, and rollback', async () => {
    const externalDir = await mkdtemp(path.join(os.tmpdir(), 'leetx-ext-sym-'));
    tempDirs.push(externalDir);
    const externalFile = path.join(externalDir, 'outside.txt');
    await writeFile(externalFile, 'EXTERNAL_SENTINEL', 'utf8');

    // 1. Symlinked problems root blocks create hydration & listProblems
    const { root: root1, storage: storage1, problems: problems1 } = await makeWorkspace();
    await rm(path.join(root1, 'problems'), { recursive: true, force: true });
    await symlink(externalDir, path.join(root1, 'problems'));

    await expect(storage1.listProblems(path.join(root1, 'problems'))).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });
    await expect(
      problems1.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail(),
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
    expect(await readFile(externalFile, 'utf8')).toBe('EXTERNAL_SENTINEL');
    expect(await readdir(externalDir)).toEqual(['outside.txt']);

    // 2. Symlinked problem directory blocks listProblems (and update)
    const { root: root2, storage: storage2 } = await makeWorkspace();
    await symlink(externalDir, path.join(root2, 'problems', '0001-two-sum'));
    await expect(storage2.listProblems(path.join(root2, 'problems'))).rejects.toMatchObject({
      code: 'UNSAFE_PATH',
    });
    expect(await readFile(externalFile, 'utf8')).toBe('EXTERNAL_SENTINEL');

    // 3. Symlinked problem.json, DESCRIPTION.md, tests/, examples.json, and .remote-examples-baseline.json block update/list cleanly
    for (const targetKind of [
      'testsDir',
      'problemJson',
      'descriptionMd',
      'examplesJson',
      'baselineJson',
    ] as const) {
      const { storage, problems } = await makeWorkspace();
      const hydrated = await problems.hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail(),
      });
      const testsDir = path.join(hydrated.problemDir, 'tests');

      if (targetKind === 'testsDir') {
        await rm(testsDir, { recursive: true, force: true });
        await symlink(externalDir, testsDir);
      } else if (targetKind === 'problemJson') {
        const p = path.join(hydrated.problemDir, PROBLEM_FILE_NAME);
        await unlink(p);
        await symlink(externalFile, p);
        await expect(storage.listProblems(path.dirname(hydrated.problemDir))).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        });
      } else if (targetKind === 'descriptionMd') {
        const p = path.join(hydrated.problemDir, REMOTE_DESCRIPTION_FILE_NAME);
        await unlink(p);
        await symlink(externalFile, p);
      } else if (targetKind === 'examplesJson') {
        const p = path.join(testsDir, EXAMPLES_TEST_FILE_NAME);
        await unlink(p);
        await symlink(externalFile, p);
      } else {
        const p = path.join(testsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME);
        await unlink(p);
        await symlink(externalFile, p);
      }

      await expect(
        problems.hydrateRemoteProblem({
          provider: 'leetcode',
          externalId: '1',
          detail: makeProblemDetail({ title: 'Should Reject Symlink' }),
        }),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
      expect(await readFile(externalFile, 'utf8')).toBe('EXTERNAL_SENTINEL');
    }

    // 4. Rollback refuses to write through a symlinked tests directory injected mid-commit
    const wsRb = await makeWorkspace();
    const initial = await wsRb.problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({ title: 'Original Before Race' }),
    });
    const testsDirRb = path.join(initial.problemDir, 'tests');
    const rbStorage = new JsonStorageBackend(wsRb.root);
    vi.spyOn(rbStorage, 'writeState').mockImplementationOnce(async () => {
      await rm(testsDirRb, { recursive: true, force: true });
      await symlink(externalDir, testsDirRb);
      throw new Error('Injected state write failure during symlinked rollback test');
    });

    const rbProblems = new ProblemManager(wsRb.root, rbStorage);
    const rbErr = await rbProblems
      .hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({
          title: 'Updated Title',
          examples: [
            { id: 'ex-1', args: [[9, 1], 10], expected: [0, 1], comparisonMode: 'exact' },
          ],
        }),
      })
      .catch((e: unknown) => e);

    expect(rbErr).toBeInstanceOf(TransactionRollbackError);
    const typedRb = rbErr as TransactionRollbackError;
    expect(
      typedRb.rollbackFailures.some(
        (failure) =>
          failure.error instanceof LeetxError && failure.error.code === 'UNSAFE_PATH',
      ),
    ).toBe(true);
    expect(await readFile(externalFile, 'utf8')).toBe('EXTERNAL_SENTINEL');
    expect(await readdir(externalDir)).toEqual(['outside.txt']);
  });

  it('deduplicates equivalent pre-existing examples when .remote-examples-baseline.json is missing without merging differing cases', async () => {
    const { storage, problems } = await makeWorkspace();

    // 1. Existing examples identical to incoming (baseline missing) -> no duplicate ex-N entries created
    const first = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        examples: [
          { id: 'ex-1', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' },
          { id: 'ex-2', args: [[3, 2, 4], 6], expected: [1, 2], comparisonMode: 'exact' },
        ],
      }),
    });
    const testsDir = path.join(first.problemDir, 'tests');
    const baselinePath = path.join(testsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME);
    await unlink(baselinePath);

    const sameRes = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        examples: [
          { id: 'ex-1', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' },
          { id: 'ex-2', args: [[3, 2, 4], 6], expected: [1, 2], comparisonMode: 'exact' },
        ],
      }),
    });
    expect(sameRes.updatedFields).toEqual(['metadata', 'description']);
    const suiteAfterSame = await storage.readTestCases(testsDir, 'examples');
    expect(suiteAfterSame.cases.map((c) => c.id)).toEqual(['ex-1', 'ex-2']);
    expect(await pathExists(baselinePath)).toBe(true);

    // 2. Existing examples include distinct user-created case + renumbered matching cases -> preserve all user IDs, no duplicates
    await unlink(baselinePath);
    await storage.writeTestCases(testsDir, 'examples', {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      lastCaseNumber: 3,
      cases: [
        { id: 'ex-1', name: 'user-note', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' },
        { id: 'ex-2', args: [[1, 2], 3], expected: [0, 1], comparisonMode: 'unordered_array' },
        { id: 'ex-3', args: [[3, 2, 4], 6], expected: [1, 2], comparisonMode: 'exact' },
      ],
    });

    await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        examples: [
          // Differs in name ('user-note' vs undefined) from ex-1 -> must NOT merge with ex-1
          { id: 'ex-1', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' },
          // Matches ex-3 content despite different ID ('ex-2' vs 'ex-3') -> must deduplicate against ex-3
          { id: 'ex-2', args: [[3, 2, 4], 6], expected: [1, 2], comparisonMode: 'exact' },
          // Materially different (expected [0, 2] vs ex-2 [0, 1] / comparisonMode exact vs unordered_array) -> appended
          { id: 'ex-3', args: [[1, 2], 3], expected: [0, 2], comparisonMode: 'exact' },
        ],
      }),
    });

    const suiteAfterMixed = await storage.readTestCases(testsDir, 'examples');
    const ids = suiteAfterMixed.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Original 3 user cases preserved verbatim + 2 distinct incoming examples added without duplicating ex-3's matched case
    expect(suiteAfterMixed.cases).toHaveLength(5);
    expect(suiteAfterMixed.cases[0]?.name).toBe('user-note');
    expect(suiteAfterMixed.cases[1]?.comparisonMode).toBe('unordered_array');
    expect(suiteAfterMixed.cases[2]?.id).toBe('ex-3');
    expect(suiteAfterMixed.cases.slice(3).map((c) => c.expected)).toEqual([
      [0, 1],
      [0, 2],
    ]);
  });

  it('recreates missing tests directory and example artifacts safely during remote problem rehydration', async () => {
    const { root, storage, problems } = await makeWorkspace();
    const externalSiblingDir = await mkdtemp(path.join(os.tmpdir(), 'leetx-missing-tests-ext-'));
    tempDirs.push(externalSiblingDir);
    const externalSentinel = path.join(externalSiblingDir, 'sentinel.txt');
    await writeFile(externalSentinel, 'OUTSIDE_UNTOUCHED', 'utf8');

    const initial = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        title: 'Two Sum',
        descriptionMarkdown: 'Initial description.',
        examples: [
          { id: 'ex-1', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' },
        ],
      }),
    });

    const testsDir = path.join(initial.problemDir, 'tests');
    await rm(testsDir, { recursive: true, force: true });
    expect(await pathExists(testsDir)).toBe(false);

    const updatedExamples = [
      { id: 'ex-1', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' as const },
      { id: 'ex-2', args: [[3, 2, 4], 6], expected: [1, 2], comparisonMode: 'exact' as const },
    ];

    const rehydrated = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        title: 'Two Sum Updated',
        difficulty: 'medium',
        descriptionMarkdown: 'Updated remote description with recreated tests.',
        examples: updatedExamples,
      }),
    });

    expect(rehydrated.created).toBe(false);
    expect(rehydrated.workspaceId).toBe(initial.workspaceId);
    expect(rehydrated.problemDir).toBe(initial.problemDir);
    expect(rehydrated.updatedFields).toEqual(['metadata', 'description', 'examples']);

    const storedMeta = await storage.readProblem(initial.problemDir);
    expect(storedMeta.id).toBe(initial.metadata.id);
    expect(storedMeta.slug).toBe(initial.metadata.slug);
    expect(storedMeta.title).toBe('Two Sum Updated');
    expect(storedMeta.difficulty).toBe('medium');
    expect(storedMeta.createdAt).toBe(initial.metadata.createdAt);

    const descriptionText = await readFile(
      path.join(initial.problemDir, REMOTE_DESCRIPTION_FILE_NAME),
      'utf8',
    );
    expect(descriptionText).toContain('Updated remote description with recreated tests.');

    expect(await pathExists(testsDir)).toBe(true);

    const recreatedSuite = await storage.readTestCases(testsDir, 'examples');
    expect(recreatedSuite.cases).toEqual(updatedExamples);
    const caseIds = recreatedSuite.cases.map((c) => c.id);
    expect(new Set(caseIds).size).toBe(caseIds.length);

    const baselineRaw = await readFile(
      path.join(testsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME),
      'utf8',
    );
    const baseline = JSON.parse(baselineRaw) as {
      entries: Array<{ remoteId: string; localId: string; testCase: unknown }>;
    };
    expect(baseline.entries).toEqual(
      updatedExamples.map((tc) => ({ remoteId: tc.id, localId: tc.id, testCase: tc })),
    );

    expect(await pathExists(path.join(root, '.leetx', 'state.json'))).toBe(true);
    expect(await readFile(externalSentinel, 'utf8')).toBe('OUTSIDE_UNTOUCHED');
    expect(await readdir(externalSiblingDir)).toEqual(['sentinel.txt']);
  });

  it('blocks rollback writes and removals when problemsRoot is replaced by a symlink mid-transaction', async () => {
    const outsideProblems = await mkdtemp(path.join(os.tmpdir(), 'leetx-outside-problems-'));
    tempDirs.push(outsideProblems);
    const fakeProblemDir = path.join(outsideProblems, '0001-two-sum');
    const fakeTestsDir = path.join(fakeProblemDir, 'tests');
    await mkdir(fakeTestsDir, { recursive: true });
    const fakeExamplesPath = path.join(fakeTestsDir, EXAMPLES_TEST_FILE_NAME);
    const fakeBaselinePath = path.join(fakeTestsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME);
    const fakeDescPath = path.join(fakeProblemDir, REMOTE_DESCRIPTION_FILE_NAME);
    const fakeProblemPath = path.join(fakeProblemDir, PROBLEM_FILE_NAME);
    await writeFile(fakeExamplesPath, 'OUTSIDE_EXAMPLES_SENTINEL', 'utf8');
    await writeFile(fakeBaselinePath, 'OUTSIDE_BASELINE_SENTINEL', 'utf8');
    await writeFile(fakeDescPath, 'OUTSIDE_DESC_SENTINEL', 'utf8');
    await writeFile(fakeProblemPath, 'OUTSIDE_PROBLEM_SENTINEL', 'utf8');

    // 1. Update rollback: writeState fails after swapping <ws>/problems -> symlink to outsideProblems
    const wsUpdate = await makeWorkspace();
    await wsUpdate.problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({ title: 'Initial Problem' }),
    });
    const problemsRootUpdate = path.join(wsUpdate.root, 'problems');
    const movedUpdateDir = path.join(wsUpdate.root, 'problems.backup');
    const updateStorage = new JsonStorageBackend(wsUpdate.root);
    vi.spyOn(updateStorage, 'writeState').mockImplementationOnce(async () => {
      const { rename } = await import('node:fs/promises');
      await rename(problemsRootUpdate, movedUpdateDir);
      await symlink(outsideProblems, problemsRootUpdate);
      throw new Error('Simulated writeState failure after problemsRoot symlink swap');
    });

    const updateErr = await new ProblemManager(wsUpdate.root, updateStorage)
      .hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({
          title: 'Updated Problem',
          examples: [
            { id: 'ex-1', args: [[10, 20], 30], expected: [0, 1], comparisonMode: 'exact' },
          ],
        }),
      })
      .catch((e: unknown) => e);

    expect(updateErr).toBeInstanceOf(TransactionRollbackError);
    const updateRb = updateErr as TransactionRollbackError;
    expect(updateRb.rollbackFailures.length).toBeGreaterThanOrEqual(4);
    expect(
      updateRb.rollbackFailures.every(
        (failure) => failure.error instanceof LeetxError && failure.error.code === 'UNSAFE_PATH',
      ),
    ).toBe(true);
    expect(updateRb.message).not.toContain(outsideProblems);
    expect(await readFile(fakeExamplesPath, 'utf8')).toBe('OUTSIDE_EXAMPLES_SENTINEL');
    expect(await readFile(fakeBaselinePath, 'utf8')).toBe('OUTSIDE_BASELINE_SENTINEL');
    expect(await readFile(fakeDescPath, 'utf8')).toBe('OUTSIDE_DESC_SENTINEL');
    expect(await readFile(fakeProblemPath, 'utf8')).toBe('OUTSIDE_PROBLEM_SENTINEL');

    // 2. Create rollback: writeState fails after swapping <ws>/problems -> symlink to outsideProblems
    const wsCreate = await makeWorkspace();
    const problemsRootCreate = path.join(wsCreate.root, 'problems');
    const movedCreateDir = path.join(wsCreate.root, 'problems.backup');
    const createStorage = new JsonStorageBackend(wsCreate.root);
    vi.spyOn(createStorage, 'writeState').mockImplementationOnce(async () => {
      const { rename } = await import('node:fs/promises');
      await rename(problemsRootCreate, movedCreateDir);
      await symlink(outsideProblems, problemsRootCreate);
      throw new Error('Simulated create writeState failure after problemsRoot symlink swap');
    });

    const createErr = await new ProblemManager(wsCreate.root, createStorage)
      .hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail(),
      })
      .catch((e: unknown) => e);

    expect(createErr).toBeInstanceOf(TransactionRollbackError);
    const createRb = createErr as TransactionRollbackError;
    expect(createRb.rollbackFailures).toHaveLength(1);
    expect(createRb.rollbackFailures[0]?.error).toBeInstanceOf(LeetxError);
    expect((createRb.rollbackFailures[0]?.error as LeetxError).code).toBe('UNSAFE_PATH');
    expect(createRb.message).not.toContain(outsideProblems);
    expect(await pathExists(fakeProblemDir)).toBe(true);
    expect(await readFile(fakeExamplesPath, 'utf8')).toBe('OUTSIDE_EXAMPLES_SENTINEL');
  });

  it('re-verifies liveDescriptionPath immediately before promotion rename and rolls back problem.json on symlink swap', async () => {
    const externalDir = await mkdtemp(path.join(os.tmpdir(), 'leetx-prerename-'));
    tempDirs.push(externalDir);
    const externalFile = path.join(externalDir, 'sentinel.md');
    await writeFile(externalFile, 'OUTSIDE_MD_SENTINEL', 'utf8');

    const { root, storage, problems } = await makeWorkspace();
    const initial = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({ title: 'Stable Before Rename Swap' }),
    });
    const descPath = path.join(initial.problemDir, REMOTE_DESCRIPTION_FILE_NAME);

    let renameCount = 0;
    const { rename } = await import('node:fs/promises');
    const swappedManager = new ProblemManager(root, storage, {
      renamePath: async (oldPath, newPath) => {
        renameCount += 1;
        await rename(oldPath, newPath);
        if (renameCount === 1) {
          // Swap DESCRIPTION.md to a symlink right after problem.json rename completes.
          await unlink(descPath);
          await symlink(externalFile, descPath);
        }
      },
    });

    const err = await swappedManager
      .hydrateRemoteProblem({
        provider: 'leetcode',
        externalId: '1',
        detail: makeProblemDetail({ title: 'Should Roll Back After Swap' }),
      })
      .catch((e: unknown) => e);

    expect(renameCount).toBe(1);
    expect(err).toBeInstanceOf(LeetxError);
    expect((err as LeetxError).code).toBe('UNSAFE_PATH');
    expect((await storage.readProblem(initial.problemDir)).title).toBe('Stable Before Rename Swap');
    expect(await readFile(externalFile, 'utf8')).toBe('OUTSIDE_MD_SENTINEL');
  });

  it('reads examples.json only once during updateExistingRemoteProblem and handles missing examples.json', async () => {
    const { root, storage, problems } = await makeWorkspace();
    const initial = await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({ title: 'Single Snapshot' }),
    });

    const readTestCasesSpy = vi.spyOn(storage, 'readTestCases');
    await problems.hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({
        title: 'Single Snapshot v2',
        examples: [
          { id: 'ex-1', args: [[2, 7, 11, 15], 9], expected: [0, 1], comparisonMode: 'exact' },
          { id: 'ex-2', args: [[3, 2, 4], 6], expected: [1, 2], comparisonMode: 'exact' },
        ],
      }),
    });
    expect(readTestCasesSpy).not.toHaveBeenCalled();

    // Missing examples.json is treated as an empty suite and recreated cleanly.
    const testsDir = path.join(initial.problemDir, 'tests');
    await unlink(path.join(testsDir, EXAMPLES_TEST_FILE_NAME));
    await unlink(path.join(testsDir, REMOTE_EXAMPLES_BASELINE_FILE_NAME));
    const rehydrated = await new ProblemManager(root, storage).hydrateRemoteProblem({
      provider: 'leetcode',
      externalId: '1',
      detail: makeProblemDetail({ title: 'Missing Examples Recreated' }),
    });
    expect(rehydrated.updatedFields).toContain('examples');
    const recreated = await storage.readTestCases(testsDir, 'examples');
    expect(recreated.cases).toHaveLength(1);
  });
});
