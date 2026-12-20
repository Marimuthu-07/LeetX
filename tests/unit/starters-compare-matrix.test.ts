import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApproachManager } from '../../src/core/approach-manager.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import {
  renderStarterTemplateWithInfo,
  resolveLanguageDescriptor,
} from '../../src/languages/catalog.js';
import type { LanguageAdapter } from '../../src/languages/language.interface.js';
import { LanguageRegistry } from '../../src/languages/registry.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { ExecutionEngine } from '../../src/testing/engine.js';
import { LeetxTestRunner } from '../../src/testing/test-runner.js';

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<{
  root: string;
  storage: JsonStorageBackend;
  problems: ProblemManager;
  approaches: ApproachManager;
  submissions: SubmissionManager;
  tests: TestCaseManager;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-step7-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage);
  const approaches = new ApproachManager(storage, problems);
  const submissions = new SubmissionManager(storage, problems, approaches);
  const tests = new TestCaseManager(storage, problems);

  await workspace.initWorkspace({ defaultLanguage: 'java' });
  await problems.pickProblem({ id: 1, title: 'Two Sum', difficulty: 'easy' });

  return { root, storage, problems, approaches, submissions, tests };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('signature-aware starter generation', () => {
  it('generates signature-aware Java and non-Java starters, falls back on unsupported Java types, and never overwrites', async () => {
    const javaDesc = resolveLanguageDescriptor('java')!;
    const pyDesc = resolveLanguageDescriptor('python3')!;
    const cppDesc = resolveLanguageDescriptor('cpp')!;

    // 1. Without signature -> generic stub with neutral TODO
    const genericJava = renderStarterTemplateWithInfo(javaDesc, {
      problemId: 1,
      problemTitle: 'Two Sum',
      approachName: 'hashmap',
    });
    expect(genericJava.fallbackNote).toBeUndefined();
    expect(genericJava.code).toContain('// TODO: Implement solution method');
    expect(genericJava.code).not.toContain('Implement solve');

    // 2. With whitelisted Java signature (including List import)
    const sigJava = renderStarterTemplateWithInfo(javaDesc, {
      problemId: 1,
      problemTitle: 'Two Sum',
      approachName: 'hashmap',
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'findPairs',
        params: [
          { name: 'nums', type: 'List<Integer>' },
          { name: 'target', type: 'int' },
        ],
        returnType: 'int[]',
      },
    });
    expect(sigJava.fallbackNote).toBeUndefined();
    expect(sigJava.code).toContain('import java.util.*;');
    expect(sigJava.code).toContain('public int[] findPairs(List<Integer> nums, int target)');

    // 3. Signature-aware Python starter includes type hints and typing import
    const sigPy = renderStarterTemplateWithInfo(pyDesc, {
      problemId: 1,
      problemTitle: 'Two Sum',
      approachName: 'hashmap',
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
    });
    expect(sigPy.fallbackNote).toBeUndefined();
    expect(sigPy.code).toContain('from typing import List, Optional');
    expect(sigPy.code).toContain('def twoSum(self, nums: List[int], target: int) -> List[int]:');

    const voidPy = renderStarterTemplateWithInfo(pyDesc, {
      problemId: 344,
      problemTitle: 'Reverse String',
      approachName: 'two-pointers',
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'reverseString',
        params: [{ name: 's', type: 'char[]' }],
        returnType: 'void',
        mutates: 's',
      },
    });
    expect(voidPy.fallbackNote).toBeUndefined();
    expect(voidPy.code).toContain('def reverseString(self, s: List[str]) -> None:');
    expect(voidPy.code).toContain('# TODO: Modify input in-place');

    const fallbackPy = renderStarterTemplateWithInfo(pyDesc, {
      problemId: 2,
      problemTitle: 'Clone Graph',
      approachName: 'dfs',
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'cloneMap',
        params: [{ name: 'graph', type: 'Map<String,Integer>' }],
        returnType: 'Map<String,Integer>',
      },
    });
    expect(fallbackPy.code).toContain('def cloneMap(self, graph):');
    expect(fallbackPy.fallbackNote).toContain('Map<String,Integer>');

    // 3b. Signature-aware C++ starter includes headers, namespace, LeetCode refs, void in-place & fallback
    const sigCpp = renderStarterTemplateWithInfo(cppDesc, {
      problemId: 1,
      problemTitle: 'Two Sum',
      approachName: 'hashmap',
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
    });
    expect(sigCpp.fallbackNote).toBeUndefined();
    expect(sigCpp.code).toContain('#include <vector>');
    expect(sigCpp.code).toContain('#include <string>');
    expect(sigCpp.code).toContain('using namespace std;');
    expect(sigCpp.code).toContain('vector<int> twoSum(vector<int>& nums, int target)');

    const voidCpp = renderStarterTemplateWithInfo(cppDesc, {
      problemId: 344,
      problemTitle: 'Reverse String',
      approachName: 'two-pointers',
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'reverseString',
        params: [{ name: 's', type: 'char[]' }],
        returnType: 'void',
        mutates: 's',
      },
    });
    expect(voidCpp.fallbackNote).toBeUndefined();
    expect(voidCpp.code).toContain('void reverseString(vector<char>& s)');
    expect(voidCpp.code).toContain('// TODO: Modify input in-place');

    const fallbackCpp = renderStarterTemplateWithInfo(cppDesc, {
      problemId: 2,
      problemTitle: 'Clone Graph',
      approachName: 'dfs',
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'cloneMap',
        params: [{ name: 'graph', type: 'Map<String,Integer>' }],
        returnType: 'Map<String,Integer>',
      },
    });
    expect(fallbackCpp.code).toContain('// TODO: Implement cloneMap(graph)');
    expect(fallbackCpp.fallbackNote).toContain('Map<String,Integer>');

    // 4. Unsupported Java type (e.g. Map<String,Integer>) falls back cleanly with a note
    const fallbackJava = renderStarterTemplateWithInfo(javaDesc, {
      problemId: 2,
      problemTitle: 'Clone Graph',
      approachName: 'dfs',
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'cloneMap',
        params: [{ name: 'graph', type: 'Map<String,Integer>' }],
        returnType: 'Map<String,Integer>',
      },
    });
    expect(fallbackJava.code).toContain('// TODO: Implement cloneMap');
    expect(fallbackJava.fallbackNote).toContain('Map<String,Integer>');

    // 4b. Widened ListNode type now generates a full signature-aware Java starter
    const listNodeJava = renderStarterTemplateWithInfo(javaDesc, {
      problemId: 2,
      problemTitle: 'Add Two Numbers',
      approachName: 'iterative',
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'addTwoNumbers',
        params: [
          { name: 'l1', type: 'ListNode' },
          { name: 'l2', type: 'ListNode' },
        ],
        returnType: 'ListNode',
      },
    });
    expect(listNodeJava.fallbackNote).toBeUndefined();
    expect(listNodeJava.code).toContain('public ListNode addTwoNumbers(ListNode l1, ListNode l2)');

    // 5. Integration with ApproachManager: pre-signature neutral TODO, never overwrite on signature set, post-signature method & types
    const { approaches, tests } = await makeWorkspace();
    const first = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute-force',
      language: 'java',
    });
    const preSigContent = await readFile(first.solutionFilePath, 'utf8');
    expect(preSigContent).toContain('// TODO: Implement solution method');
    expect(preSigContent).not.toContain('Implement solve');

    const customStub = 'class Solution {\n    // existing user stub\n}\n';
    await writeFile(first.solutionFilePath, customStub, 'utf8');

    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSum',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
    });
    // Setting the signature must never rewrite an existing solution file
    expect(await readFile(first.solutionFilePath, 'utf8')).toBe(customStub);

    const resolved = await approaches.resolveSolutionFile({
      problemIdentifier: 1,
      approachName: 'brute-force',
      language: 'java',
      createLanguageIfMissing: true,
    });
    expect(resolved.created).toBe(false);
    expect(await readFile(first.solutionFilePath, 'utf8')).toBe(customStub);

    // New approach created AFTER signature gets signature-aware starter with method name & types
    const second = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
    });
    expect(await readFile(second.solutionFilePath, 'utf8')).toContain(
      'public int[] twoSum(int[] nums, int target)',
    );
  });
});

describe('multi-approach test matrix & compareApproaches (fast fake runner)', () => {
  function createFakeJavaAdapter(): LanguageAdapter {
    return {
      id: 'java',
      displayName: 'Java',
      fileExtension: '.java',
      defaultEntryFile: 'Solution.java',
      leetcodeSlug: 'java',
      capabilities: {
        compiled: true,
        localExecution: true,
        leetcodeSubmission: false,
        formatter: false,
      },
      detectRuntime: async () => ({
        languageId: 'java',
        available: true,
        runtimePath: process.execPath,
        compilerPath: process.execPath,
        version: 'fake-java',
        missingTools: [],
      }),
      generateStarter: () => 'class Solution {}\n',
      generateHarness: async ({ workDir }) => {
        const entryFile = path.join(workDir, 'LeetxHarness.java');
        await writeFile(entryFile, '// fake', 'utf8');
        return { entryFile, extraFiles: [] };
      },
      compile: async () => ({
        success: true,
        artifactPath: '/tmp/fake-build',
        stdout: '',
        stderr: '',
        durationMs: 5,
      }),
      execute: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputLimitExceeded: false,
        stdout: '',
        stderr: '',
        durationMs: 1,
      }),
      classifyError: () => 'unknown',
    };
  }

  function createFakePythonAdapter(): LanguageAdapter {
    return {
      id: 'python3',
      displayName: 'Python 3',
      fileExtension: '.py',
      defaultEntryFile: 'solution.py',
      leetcodeSlug: 'python3',
      capabilities: {
        compiled: false,
        localExecution: true,
        leetcodeSubmission: false,
        formatter: false,
      },
      detectRuntime: async () => ({
        languageId: 'python3',
        available: true,
        runtimePath: process.execPath,
        version: 'Python 3.12.0',
        missingTools: [],
      }),
      generateStarter: () => 'class Solution:\n    pass\n',
      generateHarness: async ({ workDir }) => {
        const entryFile = path.join(workDir, 'leetx_harness.py');
        await writeFile(entryFile, '# fake', 'utf8');
        return { entryFile, extraFiles: [] };
      },
      buildExecutionCommand: async ({ harnessEntryFile, nonce, caseFilePath }) => ({
        command: process.execPath,
        args: ['-I', '-B', harnessEntryFile, nonce, caseFilePath],
      }),
      execute: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputLimitExceeded: false,
        stdout: '',
        stderr: '',
        durationMs: 1,
      }),
      classifyError: () => 'unknown',
    };
  }

  function createFakeCppAdapter(): LanguageAdapter {
    return {
      id: 'cpp',
      displayName: 'C++',
      fileExtension: '.cpp',
      defaultEntryFile: 'solution.cpp',
      leetcodeSlug: 'cpp',
      capabilities: {
        compiled: true,
        localExecution: true,
        leetcodeSubmission: false,
        formatter: false,
      },
      detectRuntime: async () => ({
        languageId: 'cpp',
        available: true,
        runtimePath: process.execPath,
        compilerPath: process.execPath,
        version: 'g++ 16.2',
        missingTools: [],
      }),
      generateStarter: () => 'class Solution {};\n',
      generateHarness: async ({ workDir }) => {
        const entryFile = path.join(workDir, 'leetx_harness.cpp');
        await writeFile(entryFile, '// fake', 'utf8');
        return { entryFile, extraFiles: [] };
      },
      compile: async () => ({
        success: true,
        artifactPath: '/tmp/fake-cpp-build/solution',
        stdout: '',
        stderr: '',
        durationMs: 4,
      }),
      buildExecutionCommand: async ({ buildDir, nonce, caseFilePath }) => ({
        command: path.join(buildDir, 'solution'),
        args: [nonce, caseFilePath],
      }),
      execute: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputLimitExceeded: false,
        stdout: '',
        stderr: '',
        durationMs: 1,
      }),
      classifyError: () => 'unknown',
    };
  }

  it('runs --all-approaches matrix and executes java, python3 & cpp while skipping unverified languages', async () => {
    const { storage, problems, approaches, submissions, tests } = await makeWorkspace();
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSum',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[2,7,11,15],9]',
      expectedJson: '[0,1]',
    });

    const brute = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'brute-force',
      language: 'java',
      timeComplexity: 'O(n^2)',
      spaceComplexity: 'O(1)',
    });
    const hashJava = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'java',
      timeComplexity: 'O(n)',
      spaceComplexity: 'O(n)',
      activate: true,
    });
    const hashPy = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'python3',
    });
    const hashCpp = await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'cpp',
    });
    await approaches.addApproach({
      problemIdentifier: 1,
      name: 'hashmap',
      language: 'go',
    });

    await writeFile(brute.solutionFilePath, 'class Solution { /* FAIL_MARKER */ }\n', 'utf8');
    await writeFile(hashJava.solutionFilePath, 'class Solution { /* PASS_MARKER */ }\n', 'utf8');
    await writeFile(hashPy.solutionFilePath, '# PASS_MARKER\nclass Solution:\n    pass\n', 'utf8');
    await writeFile(hashCpp.solutionFilePath, '// PASS_MARKER\nclass Solution {};\n', 'utf8');

    const registry = new LanguageRegistry({
      resolveExecutable: async () => process.execPath,
      runProcess: async () => ({
        found: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputLimitExceeded: false,
        stdout: 'ok',
        stderr: '',
        durationMs: 1,
      }),
    });
    registry.registerAdapter(createFakeJavaAdapter());
    registry.registerAdapter(createFakePythonAdapter());
    registry.registerAdapter(createFakeCppAdapter());

    // Custom ExecutionEngine whose ws.exec returns a fake RESULT record based on copied solution content
    const fakeEngine = {
      runInTempWorkspace: async (
        options: {
          sourceFilePath?: string;
          sourceCode: string;
          entryFileName?: string;
          keepTempOnFailure?: boolean;
          onWarning?: (m: string) => void;
        },
        callback: (ws: {
          tempDir: string;
          srcDir: string;
          buildDir: string;
          workDir: string;
          copiedSolutionPath: string;
          exec: (
            cmd: string,
            args: readonly string[],
            opts?: { onStdoutLine?: (line: string) => void },
          ) => Promise<{
            found: boolean;
            exitCode: number;
            signal: null;
            timedOut: boolean;
            stdoutTruncated: boolean;
            stderrTruncated: boolean;
            outputLimitExceeded: boolean;
            stdout: string;
            stderr: string;
            durationMs: number;
          }>;
        }) => Promise<{ ok: boolean; result: unknown }>,
      ) => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), 'leetx-fake-run-'));
        tempDirs.push(tempDir);
        const srcDir = path.join(tempDir, 'src');
        const buildDir = path.join(tempDir, 'build');
        const workDir = path.join(tempDir, 'work');
        const { mkdir } = await import('node:fs/promises');
        await mkdir(srcDir, { recursive: true });
        await mkdir(buildDir, { recursive: true });
        await mkdir(workDir, { recursive: true });
        const copiedSolutionPath = path.join(
          srcDir,
          options.entryFileName ??
            (options.sourceFilePath ? path.basename(options.sourceFilePath) : 'solution'),
        );
        await writeFile(copiedSolutionPath, options.sourceCode, 'utf8');
        const solText = options.sourceCode;

        const outcome = await callback({
          tempDir,
          srcDir,
          buildDir,
          workDir,
          copiedSolutionPath,
          exec: async (_cmd, args, opts) => {
            const nonce = args[args.length - 2]!;
            const isPass = solText.includes('PASS_MARKER');
            const payload = {
              caseId: 'ex-1',
              ok: true,
              durationMs: isPass ? 4 : 9,
              userStdout: '',
              actual: isPass ? [0, 1] : [0, 0],
            };
            opts?.onStdoutLine?.(`@@LEETX_${nonce}_RESULT@@${JSON.stringify(payload)}`);
            return {
              found: true,
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              outputLimitExceeded: false,
              stdout: '',
              stderr: '',
              durationMs: isPass ? 4 : 9,
            };
          },
        });
        return { ok: outcome.ok, result: outcome.result };
      },
    } as unknown as ExecutionEngine;

    const runner = new LeetxTestRunner({
      storage,
      problemManager: problems,
      approachManager: approaches,
      testCaseManager: tests,
      registry,
      engine: fakeEngine,
    });

    // 1. All approaches matrix: brute-force/java fails, hashmap java+python3+cpp pass, hashmap/go skipped
    const matrix = await runner.runMatrix({
      problemIdentifier: 1,
      allApproaches: true,
      onWarning: () => {},
    });

    expect(matrix.hasFailures).toBe(true);
    expect(matrix.entries).toHaveLength(5);
    expect(matrix.entries.find((e) => e.approachName === 'brute-force')?.status).toBe('failing');
    expect(matrix.entries.find((e) => e.approachName === 'hashmap' && e.languageId === 'java')?.status).toBe('passing');
    expect(matrix.entries.find((e) => e.approachName === 'hashmap' && e.languageId === 'python3')?.status).toBe('passing');
    expect(matrix.entries.find((e) => e.approachName === 'hashmap' && e.languageId === 'cpp')?.status).toBe('passing');
    const goEntry = matrix.entries.find((e) => e.languageId === 'go');
    expect(goEntry?.status).toBe('skipped');
    expect(goEntry?.reason).toBe('skipped: no runner');

    // 2. Single approach (--all-langs) where java/python3/cpp pass and go is skipped -> hasFailures must be false!
    const hashOnlyMatrix = await runner.runMatrix({
      problemIdentifier: 1,
      approachName: 'hashmap',
      allLangs: true,
      onWarning: () => {},
    });
    expect(hashOnlyMatrix.hasFailures).toBe(false);
    expect(hashOnlyMatrix.entries.map((e) => `${e.languageId}:${e.status}`)).toEqual([
      'cpp:passing',
      'go:skipped',
      'java:passing',
      'python3:passing',
    ]);

    // 3. Promote hashmap/java and verify read-only compareApproaches output
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
    });
    const stateBeforeCompare = await storage.readState();
    const compare = await approaches.compareApproaches(1);
    const stateAfterCompare = await storage.readState();

    expect(stateAfterCompare).toEqual(stateBeforeCompare);
    expect(compare.approaches).toHaveLength(2);

    const bruteRow = compare.approaches.find((a) => a.name === 'brute-force');
    expect(bruteRow?.complexity).toEqual({ time: 'O(n^2)', space: 'O(1)' });
    expect(bruteRow?.isSubmissionCandidate).toBe(false);
    expect(bruteRow?.languages[0]?.lastRunSummary?.passed).toBe(0);

    const hashRow = compare.approaches.find((a) => a.name === 'hashmap');
    expect(hashRow?.isActive).toBe(true);
    expect(hashRow?.isSubmissionCandidate).toBe(true);
    const hashJavaRow = hashRow?.languages.find((l) => l.languageId === 'java');
    expect(hashJavaRow?.isSubmitted).toBe(true);
    expect(hashJavaRow?.lastRunSummary?.passed).toBe(1);
  });
});
