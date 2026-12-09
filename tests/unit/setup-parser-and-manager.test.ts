import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApproachManager } from '../../src/core/approach-manager.js';
import { ConfigValidationError, ConflictError, LeetxError } from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SetupManager } from '../../src/core/setup-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import { parseSetupPaste } from '../../src/providers/paste-parser.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<{
  root: string;
  storage: JsonStorageBackend;
  problems: ProblemManager;
  approaches: ApproachManager;
  submissions: SubmissionManager;
  tests: TestCaseManager;
  setup: SetupManager;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-setup-unit-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage);
  const approaches = new ApproachManager(storage, problems);
  const submissions = new SubmissionManager(storage, problems, approaches);
  const tests = new TestCaseManager(storage, problems);
  const setup = new SetupManager({
    workspaceRoot: root,
    storage,
    problemManager: problems,
    testCaseManager: tests,
  });

  await workspace.initWorkspace({ defaultLanguage: 'java' });
  return { root, storage, problems, approaches, submissions, tests, setup };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const SAMPLE_GRID_PASTE = `
42. Weighted Beacon Grid
Medium
Tags: matrix, dynamic-programming

Given an m x n grid of non-negative integers, find the smallest total cost from top-left to bottom-right.

Example 1:
Input: grid = [[1,3,1],[1,5,1],[4,2,1]]
Output: 7
Explanation: Moving right, right, down, down gives cost 7.

Example 2:
Input:
grid = [
  [1, 2, 3],
  [4, 5, 6]
]
Output: 12

Constraints:
- 1 <= m, n <= 200
- 0 <= grid[i][j] <= 100

class Solution {
    public int minBeaconCost(int[][] grid) {
        
    }
}
`;

describe('parseSetupPaste (offline Java paste parser)', () => {
  it('parses title, difficulty, tags, constraints, Java signature, and multiline examples', () => {
    const parsed = parseSetupPaste({
      problemId: 42,
      rawText: SAMPLE_GRID_PASTE,
    });

    expect(parsed.problemId).toBe(42);
    expect(parsed.title).toBe('Weighted Beacon Grid');
    expect(parsed.difficulty).toBe('medium');
    expect(parsed.tags).toEqual(['matrix', 'dynamic-programming']);
    expect(parsed.constraints).toEqual(['1 <= m, n <= 200', '0 <= grid[i][j] <= 100']);
    expect(parsed.signature).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'minBeaconCost',
      params: [{ name: 'grid', type: 'int[][]' }],
      returnType: 'int',
    });
    expect(parsed.examples).toEqual([
      { index: 1, name: 'example-1', args: [[[1, 3, 1], [1, 5, 1], [4, 2, 1]]], expected: 7 },
      { index: 2, name: 'example-2', args: [[[1, 2, 3], [4, 5, 6]]], expected: 12 },
    ]);
    expect(parsed.suggestsUnorderedArray).toBe(false);
    expect(parsed.comparisonMode).toBe('exact');
  });

  it('handles ListNode/TreeNode definition comments, single-quoted chars, void --mutates, and any-order hint', () => {
    const listPaste = `
77. Splice Chain
Easy

Merge two integer chains into a single sorted chain.

Example 1:
Input: a = [1, 3], b = [2, 4]
Output: [1, 2, 3, 4]

/**
 * Definition for singly-linked list.
 * public class ListNode {
 *     int val;
 *     ListNode next;
 * }
 */
class Solution {
    public ListNode spliceChains(ListNode a, ListNode b) {
        return null;
    }
}
`;
    const listParsed = parseSetupPaste({ problemId: 77, rawText: listPaste });
    expect(listParsed.signature.returnType).toBe('ListNode');
    expect(listParsed.examples[0]).toEqual({
      index: 1,
      name: 'example-1',
      args: [[1, 3], [2, 4]],
      expected: [1, 2, 3, 4],
    });

    const voidPaste = `
88. Swap Buffer Ends
Easy

Swap characters in-place using the first buffer. Return nothing.

Example 1:
Input: buf = ['a', 'b', 'c'], count = 3
Output: ['c', 'b', 'a']

class Solution {
    public void swapEnds(char[] buf, int count) {
    }
}
`;
    const voidParsed = parseSetupPaste({ problemId: 88, rawText: voidPaste });
    expect(voidParsed.signature.returnType).toBe('void');
    expect(voidParsed.signature.mutates).toBe('buf');
    expect(voidParsed.examples[0]?.args).toEqual([['a', 'b', 'c'], 3]);
    expect(voidParsed.examples[0]?.expected).toEqual(['c', 'b', 'a']);

    const multiMutableVoidPaste = `
89. Copy Mask
Medium

Modify target buffer in-place.

Example 1:
Input: src = [1, 2], dst = [0, 0]
Output: [1, 2]

class Solution {
    public void copyMask(int[] src, int[] dst) {
    }
}
`;
    expect(() => parseSetupPaste({ problemId: 89, rawText: multiMutableVoidPaste })).toThrow(
      /--mutates/,
    );
    const resolvedVoid = parseSetupPaste({
      problemId: 89,
      rawText: multiMutableVoidPaste,
      mutates: 'dst',
    });
    expect(resolvedVoid.signature.mutates).toBe('dst');

    const anyOrderPaste = `
90. Matching Tags
Easy

Return all matching index pairs in any order.

Example 1:
Input: nums = [4, 1, 7], target = 8
Output: [1, 2]

class Solution {
    public int[] matchPair(int[] nums, int target) {
    }
}
`;
    const anyOrderParsed = parseSetupPaste({ problemId: 90, rawText: anyOrderPaste });
    expect(anyOrderParsed.suggestsUnorderedArray).toBe(true);
    // Never switches automatically without confirmation / explicit --mode
    expect(anyOrderParsed.comparisonMode).toBe('exact');
  });

  it('rejects missing fields, missing outputs, mismatched IDs, design problems, and unsupported types cleanly', () => {
    expect(() => parseSetupPaste({ problemId: 1, rawText: '   \n' })).toThrow(ConfigValidationError);

    expect(() =>
      parseSetupPaste({
        problemId: 99,
        rawText: SAMPLE_GRID_PASTE,
      }),
    ).toThrow(/#42.*#99/);

    expect(() =>
      parseSetupPaste({
        problemId: 10,
        rawText: 'Easy\nExample 1:\nInput: x = 1\nOutput: 1\nclass Solution { public int f(int x) {} }',
      }),
    ).toThrow(/title/i);

    expect(() =>
      parseSetupPaste({
        problemId: 10,
        rawText: '10. Missing Diff\nExample 1:\nInput: x = 1\nOutput: 1\nclass Solution { public int f(int x) {} }',
      }),
    ).toThrow(/difficulty/i);

    expect(() =>
      parseSetupPaste({
        problemId: 10,
        rawText: '10. Missing Stub\nEasy\nExample 1:\nInput: x = 1\nOutput: 1\n',
      }),
    ).toThrow(/class Solution/);

    expect(() =>
      parseSetupPaste({
        problemId: 10,
        rawText:
          '10. Missing Output\nEasy\nExample 1:\nInput: x = 1\nExplanation: nope\nclass Solution { public int f(int x) {} }',
      }),
    ).toThrow(/without Output/i);

    expect(() =>
      parseSetupPaste({
        problemId: 10,
        rawText:
          '10. Empty Output\nEasy\nExample 1:\nInput: x = 1\nOutput:\nclass Solution { public int f(int x) {} }',
      }),
    ).toThrow(/empty Output/i);

    // Design problem rejected clearly
    expect(() =>
      parseSetupPaste({
        problemId: 146,
        rawText: `
146. Ring Store
Medium
Example 1:
Input: x = 1
Output: 1
class RingStore {
    public RingStore(int cap) {}
    public int fetch(int key) { return -1; }
}
`,
      }),
    ).toThrow(LeetxError);

    // Unsupported type rejected clearly
    expect(() =>
      parseSetupPaste({
        problemId: 133,
        rawText: `
133. Graph Clone
Medium
Example 1:
Input: adj = [[2]]
Output: [[2]]
class Solution {
    public Node clone(Node node) { return node; }
}
`,
      }),
    ).toThrow(/UNSUPPORTED|Unsupported/i);
  });
});

describe('SetupManager safety, existing files, and rollback', () => {
  it('sets up a new problem atomically and writes nothing when validation fails', async () => {
    const { root, storage, setup, tests } = await makeWorkspace();

    await expect(
      setup.previewSetup({
        problemId: 10,
        rawText: '10. Bad Paste\nEasy\nInput: x = 1\nclass Solution { public int f(int x) {} }',
      }),
    ).rejects.toThrow(/Output/);
    expect(await pathExists(path.join(root, 'problems', '0010-bad-paste'))).toBe(false);

    const plan = await setup.previewSetup({
      problemId: 42,
      rawText: SAMPLE_GRID_PASTE,
    });
    expect(plan.existingProblem).toBeUndefined();

    const applied = await setup.applySetup(plan);
    expect(applied.created).toBe(true);
    expect(applied.examplesAction).toBe('created');
    expect(applied.addedExamplesCount).toBe(2);
    expect(applied.metadata.title).toBe('Weighted Beacon Grid');
    expect(applied.metadata.difficulty).toBe('medium');
    expect(applied.metadata.signature?.methodName).toBe('minBeaconCost');

    const loadedCases = await tests.listTestCases(42);
    expect(loadedCases.examples).toHaveLength(2);
    expect(loadedCases.examples[0]?.args).toEqual([[[1, 3, 1], [1, 5, 1], [4, 2, 1]]]);
    expect(loadedCases.examples[0]?.expected).toBe(7);

    const state = await storage.readState();
    expect(state.activeProblemId).toBe(42);
  });

  it('preserves existing notes, README, approaches, submissions, custom tests, and examples unless --replace-examples is confirmed', async () => {
    const { root, approaches, submissions, tests, setup } = await makeWorkspace();

    // Initial setup
    const plan1 = await setup.previewSetup({ problemId: 42, rawText: SAMPLE_GRID_PASTE });
    const first = await setup.applySetup(plan1);

    // User creates notes, edits README, adds approach + solution, promotes submission, adds custom test
    const notesPath = path.join(first.problemDir, 'notes.md');
    const readmePath = path.join(first.problemDir, 'README.md');
    await writeFile(notesPath, '# My private notes\nKeep me forever.\n', 'utf8');
    await writeFile(readmePath, '# Custom README\nDo not clobber.\n', 'utf8');

    const app = await approaches.addApproach({
      problemIdentifier: 42,
      name: 'dp',
      language: 'java',
    });
    const customJava = 'class Solution { public int minBeaconCost(int[][] grid) { return 42; } }\n';
    await writeFile(app.solutionFilePath, customJava, 'utf8');
    const promoted = await submissions.promoteApproach({
      problemIdentifier: 42,
      approachName: 'dp',
      language: 'java',
    });
    await tests.addTestCase({
      problemIdentifier: 42,
      argsJson: '[[[5]]]',
      expectedJson: '5',
      suite: 'custom',
    });

    // Re-running setup on existing problem without confirmation fails without touching files
    const updatedPaste = SAMPLE_GRID_PASTE.replace('Output: 7', 'Output: 99').replace(
      'Output: 12',
      'Output: 100',
    );
    const plan2 = await setup.previewSetup({ problemId: 42, rawText: updatedPaste });
    expect(plan2.existingProblem?.existingExampleCount).toBe(2);

    await expect(
      setup.applySetup(plan2, { confirmExistingProblem: false }),
    ).rejects.toThrow(ConflictError);

    // Confirm updating metadata/signature, WITHOUT --replace-examples -> keeps original examples!
    const keptRes = await setup.applySetup(plan2, {
      confirmExistingProblem: true,
      confirmSignatureOverwrite: true,
    });
    expect(keptRes.created).toBe(false);
    expect(keptRes.examplesAction).toBe('kept');
    expect(keptRes.keptExistingExamplesCount).toBe(2);

    const casesAfterKeep = await tests.listTestCases(42);
    expect(casesAfterKeep.examples.map((c) => c.expected)).toEqual([7, 12]);
    expect(casesAfterKeep.custom).toHaveLength(1);

    // Re-preview after keptRes updated problem.json, then verify replacing examples requires explicit confirmReplaceExamples
    const plan3 = await setup.previewSetup({ problemId: 42, rawText: updatedPaste });
    await expect(
      setup.applySetup(plan3, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: false,
      }),
    ).rejects.toThrow(ConflictError);

    const replacedRes = await setup.applySetup(plan3, {
      confirmExistingProblem: true,
      confirmSignatureOverwrite: true,
      replaceExamples: true,
      confirmReplaceExamples: true,
    });
    expect(replacedRes.examplesAction).toBe('replaced');
    expect(replacedRes.addedExamplesCount).toBe(2);

    const casesAfterReplace = await tests.listTestCases(42);
    expect(casesAfterReplace.examples.map((c) => c.id)).toEqual(['ex-3', 'ex-4']);
    expect(casesAfterReplace.examples.map((c) => c.expected)).toEqual([99, 100]);
    expect(casesAfterReplace.custom).toHaveLength(1);

    // User files untouched
    expect(await readFile(notesPath, 'utf8')).toBe('# My private notes\nKeep me forever.\n');
    expect(await readFile(readmePath, 'utf8')).toBe('# Custom README\nDo not clobber.\n');
    expect(await readFile(app.solutionFilePath, 'utf8')).toBe(customJava);
    expect(await readFile(promoted.submissionFilePath, 'utf8')).toBe(customJava);
    expect(await pathExists(path.join(root, 'problems', '0042-weighted-beacon-grid'))).toBe(true);
  });

  it('rolls back cleanly on partial failure for both new and existing problems', async () => {
    const { root, storage, tests, setup } = await makeWorkspace();
    const initialState = await storage.readState();

    // 1. Partial failure during new problem creation (fail on 2nd addTestCase)
    const planNew = await setup.previewSetup({ problemId: 42, rawText: SAMPLE_GRID_PASTE });
    const spyAdd = vi.spyOn(tests, 'addTestCase').mockRejectedValueOnce(new Error('Simulated disk error'));

    await expect(setup.applySetup(planNew)).rejects.toThrow('Simulated disk error');
    spyAdd.mockRestore();

    expect(await pathExists(path.join(root, 'problems', '0042-weighted-beacon-grid'))).toBe(false);
    expect(await storage.readState()).toEqual(initialState);

    // 2. Partial failure during existing problem update (fail on writeTestCases after writeProblem)
    await setup.applySetup(planNew);
    const problemDir = path.join(root, 'problems', '0042-weighted-beacon-grid');
    const testsDir = path.join(problemDir, 'tests');
    const prevProblem = await storage.readProblem(problemDir);
    const prevExamples = await storage.readTestCases(testsDir, 'examples');
    const prevState = await storage.readState();

    const modifiedPaste = SAMPLE_GRID_PASTE.replace(
      '42. Weighted Beacon Grid',
      '42. Changed Title',
    ).replace('Output: 7', 'Output: 999');
    const planUpdate = await setup.previewSetup({ problemId: 42, rawText: modifiedPaste });

    const spyWriteTests = vi
      .spyOn(storage, 'writeTestCases')
      .mockRejectedValueOnce(new Error('Simulated examples write failure'));

    await expect(
      setup.applySetup(planUpdate, {
        confirmExistingProblem: true,
        confirmSignatureOverwrite: true,
        replaceExamples: true,
        confirmReplaceExamples: true,
      }),
    ).rejects.toThrow('Simulated examples write failure');
    spyWriteTests.mockRestore();

    expect(await storage.readProblem(problemDir)).toEqual(prevProblem);
    expect(await storage.readTestCases(testsDir, 'examples')).toEqual(prevExamples);
    expect(await storage.readState()).toEqual(prevState);

    // Also ensure unrelated colliding directory isn't touched
    await mkdir(path.join(root, 'problems', '0099-malformed'), { recursive: true });
    await expect(
      setup.previewSetup({
        problemId: 99,
        rawText: SAMPLE_GRID_PASTE.replace('42. Weighted Beacon Grid', '99. Collide'),
      }),
    ).rejects.toThrow(ConflictError);
  });
});
