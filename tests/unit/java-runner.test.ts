import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createToolchainGate,
  withIsolatedTmpDir,
} from '../helpers/runner-test-helpers.js';
import { ApproachManager } from '../../src/core/approach-manager.js';
import { LeetxError } from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import {
  classifyJavacErrorOrigin,
  JAVA_SUPPORTED_PARAM_TYPES,
  JAVA_SUPPORTED_TYPES,
  JAVA_TYPES_FILE_NAME,
  JavaLanguageAdapter,
  prepareJavaCompileSource,
  validateJavaLongPrecision,
  validateJavaSignature,
  validateJavaSource,
} from '../../src/languages/adapters/java.js';
import { createDefaultLanguageRegistry } from '../../src/languages/registry.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { resetUnsandboxedWarningForTests } from '../../src/testing/engine.js';
import { LeetxTestRunner, stripHarnessProtocolLines } from '../../src/testing/test-runner.js';
import { resolveExecutable } from '../../src/utils/process.js';

const { itWithToolchain: itWithJavac } = await createToolchainGate(
  'real javac/java end-to-end tests',
  async () => {
    const available = Boolean(
      (await resolveExecutable('java')) && (await resolveExecutable('javac')),
    );
    return {
      available,
      skipReason: 'java and javac are not both on PATH.',
    };
  },
);
const tempDirs: string[] = [];

async function setupWorkspace(): Promise<{
  root: string;
  storage: JsonStorageBackend;
  problems: ProblemManager;
  approaches: ApproachManager;
  submissions: SubmissionManager;
  tests: TestCaseManager;
  runner: LeetxTestRunner;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-java-unit-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const registry = createDefaultLanguageRegistry();
  const workspace = new WorkspaceManager(root, storage, registry);
  const problems = new ProblemManager(root, storage);
  const approaches = new ApproachManager(storage, problems);
  const submissions = new SubmissionManager(storage, problems, approaches);
  const tests = new TestCaseManager(storage, problems);
  const runner = new LeetxTestRunner({
    storage,
    problemManager: problems,
    approachManager: approaches,
    testCaseManager: tests,
    registry,
  });

  await workspace.initWorkspace({ defaultLanguage: 'java' });
  await problems.pickProblem({ id: 1, title: 'Two Sum', difficulty: 'easy' });
  await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'java' });

  return { root, storage, problems, approaches, submissions, tests, runner };
}

afterEach(async () => {
  resetUnsandboxedWarningForTests();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('JavaLanguageAdapter validation & error classification', () => {
  it('validates all widened supported types and includes every whitelisted type in error messages', () => {
    for (const type of JAVA_SUPPORTED_PARAM_TYPES) {
      expect(() =>
        validateJavaSignature({
          kind: 'function',
          className: 'Solution',
          methodName: 'solve',
          params: [{ name: 'x', type }],
          returnType: type,
        }),
      ).not.toThrow();
    }

    // void is valid as returnType with an array/List parameter or explicit mutable mutates parameter
    expect(
      validateJavaSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'reverse',
        params: [{ name: 's', type: 'char[]' }],
        returnType: 'void',
      }).mutatedParamIndex,
    ).toBe(0);

    expect(
      validateJavaSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'fillList',
        params: [
          { name: 'n', type: 'int' },
          { name: 'out', type: 'List<Integer>' },
        ],
        returnType: 'void',
      }).mutatedParamIndex,
    ).toBe(1);

    expect(
      validateJavaSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'deleteNode',
        params: [
          { name: 'dummy', type: 'int' },
          { name: 'head', type: 'ListNode' },
        ],
        returnType: 'void',
        mutates: 'head',
      }).mutatedParamIndex,
    ).toBe(1);

    // void with only scalars or mutates pointing at a scalar must fail
    expect(() =>
      validateJavaSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'scalarVoid',
        params: [{ name: 'n', type: 'int' }],
        returnType: 'void',
      }),
    ).toThrow(LeetxError);

    expect(() =>
      validateJavaSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'mutateScalar',
        params: [
          { name: 'n', type: 'int' },
          { name: 'nums', type: 'int[]' },
        ],
        returnType: 'void',
        mutates: 'n',
      }),
    ).toThrow(LeetxError);

    // void as parameter type must fail
    expect(() =>
      validateJavaSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'solve',
        params: [{ name: 'x', type: 'void' }],
        returnType: 'int',
      }),
    ).toThrow(LeetxError);

    expect(() =>
      validateJavaSignature({
        kind: 'design',
        className: 'LRUCache',
        methodName: 'get',
        params: [{ name: 'key', type: 'int' }],
        returnType: 'int',
      }),
    ).toThrow(LeetxError);

    for (const badType of ['Map<String,Integer>', 'Node', 'Set<Integer>', 'float']) {
      let message = '';
      try {
        validateJavaSignature({
          kind: 'function',
          className: 'Solution',
          methodName: 'solve',
          params: [{ name: 'arg', type: badType }],
          returnType: 'int',
        });
      } catch (err) {
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain(badType);
      for (const whitelisted of JAVA_SUPPORTED_TYPES) {
        expect(message).toContain(whitelisted);
      }
    }

    expect(() =>
      validateJavaSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'class',
        params: [],
        returnType: 'int',
      }),
    ).toThrow(LeetxError);
  });

  it('validates Solution.java package/class/ListNode/TreeNode rules after stripping comments and string literals', async () => {
    expect(() =>
      validateJavaSource(
        '// package fake.pkg;\n/* class ListNode {} */\nclass Solution {\n  String s = "class TreeNode {}";\n}\n',
      ),
    ).not.toThrow();

    expect(() =>
      validateJavaSource('package com.example;\nclass Solution {}\n'),
    ).toThrow(/package/);

    expect(() =>
      validateJavaSource('class OtherName {}\n'),
    ).toThrow(/Solution/);

    expect(() =>
      validateJavaSource('class ListNode { int val; }\nclass Solution {}\n'),
    ).toThrow(/ListNode/);

    expect(() =>
      validateJavaSource('class Solution {}\nclass TreeNode { int val; }\n'),
    ).toThrow(/TreeNode/);

    // Conditional LeetxTypes.java generation in generateHarness
    const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-jharness-'));
    tempDirs.push(dir);
    const adapter = new JavaLanguageAdapter();

    const noTypes = await adapter.generateHarness({
      solutionFile: path.join(dir, 'Solution.java'),
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'solve',
        params: [{ name: 'grid', type: 'char[][]' }],
        returnType: 'List<List<String>>',
      },
      testCasesPath: path.join(dir, 'cases.json'),
      workDir: dir,
    });
    expect(noTypes.extraFiles).toEqual([]);
    expect(await pathExists(path.join(dir, JAVA_TYPES_FILE_NAME))).toBe(false);

    const withTypes = await adapter.generateHarness({
      solutionFile: path.join(dir, 'Solution.java'),
      signature: {
        kind: 'function',
        className: 'Solution',
        methodName: 'merge',
        params: [
          { name: 'l1', type: 'ListNode' },
          { name: 'root', type: 'TreeNode' },
        ],
        returnType: 'ListNode',
      },
      testCasesPath: path.join(dir, 'cases.json'),
      workDir: dir,
    });
    expect(withTypes.extraFiles).toEqual([path.join(dir, JAVA_TYPES_FILE_NAME)]);
    const typesContent = await readFile(path.join(dir, JAVA_TYPES_FILE_NAME), 'utf8');
    expect(typesContent).toContain('class ListNode');
    expect(typesContent).toContain('class TreeNode');
  });

  it('rejects unsafe long integers in long and long[] and classifies javac errors by file', () => {
    const sig = {
      kind: 'function' as const,
      className: 'Solution',
      methodName: 'addLong',
      params: [{ name: 'xs', type: 'long[]' }],
      returnType: 'long',
    };
    expect(() =>
      validateJavaLongPrecision(sig, 'ex-1', [[9007199254740991]], 9007199254740991),
    ).not.toThrow();
    expect(() =>
      validateJavaLongPrecision(sig, 'ex-1', [[9007199254740992]], 1),
    ).toThrow(LeetxError);
    expect(() =>
      validateJavaLongPrecision(sig, 'ex-1', [[1]], 9007199254740992),
    ).toThrow(LeetxError);

    expect(classifyJavacErrorOrigin('/tmp/src/Solution.java:3: error: ; expected')).toBe('compile');
    expect(classifyJavacErrorOrigin('/tmp/src/LeetxHarness.java:10: error: cannot find symbol')).toBe('internal');
    expect(classifyJavacErrorOrigin('/tmp/src/LeetxTypes.java:2: error: illegal start')).toBe('internal');
  });

  it('fails clearly when signature is missing or javac is absent', async () => {
    const { root, runner, tests } = await setupWorkspace();
    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'java',
      'Solution.java',
    );
    await writeFile(solutionPath, 'class Solution { public int[] twoSum(int[] a, int t) { return a; } }\n', 'utf8');

    // No signature set -> clear error mentioning leetx signature set
    await expect(
      runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'java', onWarning: () => {} }),
    ).rejects.toThrow(/leetx signature set/);

    // Unverified language fails clearly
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

    // JavaLanguageAdapter with missing javac reports TOOLCHAIN_MISSING cleanly
    const adapterMissingJavac = new JavaLanguageAdapter({
      resolveExecutable: async (cmd) => (cmd === 'java' ? '/usr/bin/java' : null),
      runProcess: async () => ({
        found: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputLimitExceeded: false,
        stdout: '',
        stderr: 'openjdk version "25"',
        durationMs: 2,
      }),
    });
    const status = await adapterMissingJavac.detectRuntime();
    expect(status.available).toBe(false);
    expect(status.missingTools).toEqual(['javac']);
  });

  it('never leaks leetx-run-* temp dirs across validation, compile, or internal harness errors', async () => {
    expect(
      stripHarnessProtocolLines(
        '@@LEETX_deadbeef_START@@{"caseId":"ex-1"}\nuser line\n@@LEETX_deadbeef_RESULT@@{"ok":true}\n',
        'deadbeef',
      ),
    ).toBe('user line\n');
    expect(
      stripHarnessProtocolLines('@@LEETX_deadbeef_START@@{"caseId":"ex-1"}\n', 'deadbeef'),
    ).toBe('');

    await withIsolatedTmpDir(tempDirs, 'leetx-leak-iso-', async ({ assertNoLeetxRunDirs: assertNoLeakDirs }) => {
      const { root, storage, problems, approaches, tests, runner } = await setupWorkspace();
      const solutionPath = path.join(
        root,
        'problems',
        '0001-two-sum',
        'approaches',
        'hashmap',
        'java',
        'Solution.java',
      );
      await writeFile(
        solutionPath,
        'class Solution { public int solve(int x) { return x; } }\n',
        'utf8',
      );

      // 1. Missing signature
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'java', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'MISSING_SIGNATURE' });
      await assertNoLeakDirs();

      // 2. Unsupported type
      await tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'solve',
        params: 'm:Map<String,Integer>',
        returnType: 'int',
      });
      await tests.addTestCase({
        problemIdentifier: 1,
        argsJson: '[{}]',
        expectedJson: '1',
      });
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'java', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_SIGNATURE_TYPE' });
      await assertNoLeakDirs();

      // 3. Package declaration
      await tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'solve',
        params: 'x:int',
        returnType: 'int',
        overwrite: true,
      });
      await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-1' });
      await tests.addTestCase({
        problemIdentifier: 1,
        argsJson: '[1]',
        expectedJson: '1',
      });
      await writeFile(
        solutionPath,
        'package bad.pkg;\nclass Solution { public int solve(int x) { return x; } }\n',
        'utf8',
      );
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'java', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_PACKAGE_DECLARATION' });
      await assertNoLeakDirs();

      // 4. Conflicting ListNode class
      await tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'reverseList',
        params: 'head:ListNode',
        returnType: 'ListNode',
        overwrite: true,
      });
      await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-2' });
      await tests.addTestCase({
        problemIdentifier: 1,
        argsJson: '[[1,2]]',
        expectedJson: '[2,1]',
      });
      await writeFile(
        solutionPath,
        'class ListNode { int val; ListNode next; }\nclass Solution { public ListNode reverseList(ListNode h) { return h; } }\n',
        'utf8',
      );
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'java', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'CONFLICTING_LEETCODE_TYPE' });
      await assertNoLeakDirs();

      // 5. javac failure + 6. harness internal error (using mocked toolchain probes so this runs without PATH javac too)
      await writeFile(
        solutionPath,
        'class Solution { public ListNode reverseList(ListNode h) { return h; } }\n',
        'utf8',
      );

      let simulatedCompileStderr = '/tmp/src/Solution.java:1: error: ; expected';
      const fakeJavaAdapter = new JavaLanguageAdapter({
        resolveExecutable: async (cmd) => (cmd === 'java' || cmd === 'javac' ? `/usr/bin/${cmd}` : null),
        runProcess: async (cmd, args) => {
          if (args.includes('-version')) {
            return {
              found: true,
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              outputLimitExceeded: false,
              stdout: '',
              stderr: 'openjdk version "25"',
              durationMs: 1,
            };
          }
          if (cmd.endsWith('javac')) {
            return {
              found: true,
              exitCode: 1,
              signal: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              outputLimitExceeded: false,
              stdout: '',
              stderr: simulatedCompileStderr,
              durationMs: 5,
            };
          }
          throw new Error(`Unexpected execution of ${cmd}`);
        },
      });
      const fakeRegistry = createDefaultLanguageRegistry();
      fakeRegistry.registerAdapter(fakeJavaAdapter);
      const fakeRunner = new LeetxTestRunner({
        storage,
        problemManager: problems,
        approachManager: approaches,
        testCaseManager: tests,
        registry: fakeRegistry,
      });

      const compileFailRes = await fakeRunner.runTests({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
        onWarning: () => {},
      });
      expect(compileFailRes.passedCount).toBe(0);
      expect(compileFailRes.results[0]?.errorKind).toBe('compile');
      expect(compileFailRes.preservedTempDir).toBeUndefined();
      await assertNoLeakDirs();

      simulatedCompileStderr = '/tmp/src/LeetxHarness.java:42: error: cannot find symbol';
      await expect(
        fakeRunner.runTests({
          problemIdentifier: 1,
          approachName: 'hashmap',
          language: 'java',
          onWarning: () => {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_HARNESS_ERROR' });
      await assertNoLeakDirs();

      await expect(
        fakeRunner.runTests({
          problemIdentifier: 1,
          approachName: 'hashmap',
          language: 'java',
          keepTempOnFailure: true,
          onWarning: () => {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_HARNESS_ERROR' });
      await assertNoLeakDirs();
    });
  });
});

describe('Java runner end-to-end (real javac + java)', () => {
  itWithJavac('passes valid solution, captures user stdout noise, handles \\uXXXX, and persists passing state without downgrading submitted', async () => {
    const { root, storage, problems, submissions, tests, runner } = await setupWorkspace();
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'greetAndSum',
      params: 'nums:List<Integer>,label:String',
      returnType: 'List<String>',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify([[10, 20], '\u0041\nB']),
      expectedJson: JSON.stringify(['A\nB:30']),
      name: 'unicode-and-list',
    });

    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'java',
      'Solution.java',
    );
    await writeFile(
      solutionPath,
      [
        'import java.util.*;',
        'class Solution {',
        '    public List<String> greetAndSum(List<Integer> nums, String label) {',
        '        System.out.println("@@LEETX_FAKE_RESULT@@noise");',
        '        System.out.println("debug-sum");',
        '        int sum = 0;',
        '        for (int n : nums) sum += n;',
        '        return List.of(label + ":" + sum);',
        '    }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const warnings: string[] = [];
    const res = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: (m) => warnings.push(m),
    });

    expect(warnings).toHaveLength(1);
    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);
    expect(res.results[0]?.passed).toBe(true);
    expect(res.results[0]?.stdout).toContain('@@LEETX_FAKE_RESULT@@noise');
    expect(res.results[0]?.stdout).toContain('debug-sum');

    // Verify approach.json & tests/results.json persistence
    const details1 = await problems.getProblemDetails(1);
    const langState1 = details1.approaches[0]?.languages.java;
    expect(langState1?.status).toBe('passing');
    expect(langState1?.lastRunSummary?.passed).toBe(1);

    const history = await storage.readTestResults(details1.testsDir);
    expect(history).toHaveLength(1);

    // Promote -> status becomes 'submitted'; subsequent failing run must NOT downgrade 'submitted'
    await submissions.promoteApproach({ problemIdentifier: 1, approachName: 'hashmap', language: 'java' });
    await writeFile(
      solutionPath,
      [
        'import java.util.*;',
        'class Solution {',
        '    public List<String> greetAndSum(List<Integer> nums, String label) {',
        '        return List.of("wrong");',
        '    }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const failAfterSubmit = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(failAfterSubmit.passedCount).toBe(0);
    const details2 = await problems.getProblemDetails(1);
    expect(details2.approaches[0]?.languages.java?.status).toBe('submitted');
  });

  itWithJavac('handles wrong answer, unordered_array (int[][]), float_tolerance (including NaN), compile error, runtime exception, System.exit, missing method, package rejection, and timeout', async () => {
    const { root, tests, runner } = await setupWorkspace();
    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'java',
      'Solution.java',
    );

    // 1. unordered_array on int[][]
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'pairs',
      params: 'grid:int[][]',
      returnType: 'int[][]',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[[1,2],[3,4]]]',
      expectedJson: '[[3,4],[1,2]]',
      mode: 'unordered_array',
    });
    await writeFile(
      solutionPath,
      'class Solution { public int[][] pairs(int[][] grid) { return grid; } }\n',
      'utf8',
    );
    const unorderedRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(unorderedRes.passedCount).toBe(1);

    // 2. float_tolerance (pass within tolerance + NaN fails cleanly)
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'avg',
      params: 'x:double',
      returnType: 'double',
      overwrite: true,
    });
    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-1' });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[0.333333]',
      expectedJson: '0.33333',
      mode: 'float_tolerance',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[-1.0]',
      expectedJson: '0.0',
      mode: 'float_tolerance',
    });
    await writeFile(
      solutionPath,
      'class Solution { public double avg(double x) { return x < 0 ? Double.NaN : x; } }\n',
      'utf8',
    );
    const floatRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(floatRes.results[0]?.passed).toBe(true);
    expect(floatRes.results[1]?.passed).toBe(false);
    expect(floatRes.results[1]?.errorKind).toBe('assertion');

    // 3. Compile error
    await writeFile(solutionPath, 'class Solution { broken syntax }\n', 'utf8');
    const compileRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(compileRes.passedCount).toBe(0);
    expect(compileRes.results[0]?.errorKind).toBe('compile');
    expect(compileRes.results[0]?.errorMessage).toContain('Solution.java:');
    expect(compileRes.results[0]?.errorMessage).not.toContain('leetx-run-');
    expect(compileRes.results[0]?.stderr).not.toContain('leetx-run-');

    // 4. Runtime exception
    await writeFile(
      solutionPath,
      'class Solution { public double avg(double x) { throw new IllegalStateException("kaboom"); } }\n',
      'utf8',
    );
    const runtimeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(runtimeRes.results[0]?.errorKind).toBe('runtime');
    expect(runtimeRes.results[0]?.errorMessage).toContain('IllegalStateException: kaboom');

    // 5. System.exit inside user code (strips harness START/RESULT protocol lines from stdout)
    await writeFile(
      solutionPath,
      'class Solution { public double avg(double x) { System.exit(42); return x; } }\n',
      'utf8',
    );
    const sysExitRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(sysExitRes.results[0]?.errorKind).toBe('runtime');
    expect(sysExitRes.results[0]?.errorMessage).toContain('exitCode=42');
    expect(sysExitRes.results[0]?.stdout).not.toContain('@@LEETX_');

    // 6. Reflection method not found
    await writeFile(
      solutionPath,
      'class Solution { public int wrongName(int x) { return x; } }\n',
      'utf8',
    );
    const missingMethodRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(missingMethodRes.results[0]?.errorKind).toBe('runtime');
    expect(missingMethodRes.results[0]?.errorMessage).toContain('Solution.avg(double) not found');
    expect(missingMethodRes.results[0]?.errorMessage).toContain('\nHint: Implement Solution.avg(double x) -> double in Solution.java.');

    // 7. Infinite loop timeout (with keepTempOnFailure preserving dir cleanly, no protocol leakage)
    await writeFile(
      solutionPath,
      'class Solution { public double avg(double x) { while (true) {} } }\n',
      'utf8',
    );
    const timeoutRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      timeoutMs: 400,
      keepTempOnFailure: true,
      onWarning: () => {},
    });
    expect(timeoutRes.results[0]?.errorKind).toBe('timeout');
    expect(timeoutRes.results[0]?.stdout).not.toContain('@@LEETX_');
    expect(timeoutRes.preservedTempDir).toBeDefined();
    tempDirs.push(timeoutRes.preservedTempDir!);
    expect(await pathExists(timeoutRes.preservedTempDir!)).toBe(true);

    // 8. Package declaration rejected
    await writeFile(
      solutionPath,
      'package evil.pkg;\nclass Solution { public double avg(double x) { return x; } }\n',
      'utf8',
    );
    await expect(
      runner.runTests({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'java',
        onWarning: () => {},
      }),
    ).rejects.toThrow(/package/);
  }, 30000);

  itWithJavac('executes widened Java types end-to-end: void in-place, ListNode, TreeNode, and nested lists', async () => {
    const { root, tests, runner } = await setupWorkspace();
    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'java',
      'Solution.java',
    );

    // 1. void / in-place mutation on char[] with explicit mutates
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'reverseString',
      params: 's:char[]',
      returnType: 'void',
      mutates: 's',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[["h","e","l","l","o"]]',
      expectedJson: '["o","l","l","e","h"]',
    });
    await writeFile(
      solutionPath,
      [
        'class Solution {',
        '    public void reverseString(char[] s) {',
        '        for (int i = 0, j = s.length - 1; i < j; i++, j--) {',
        '            char tmp = s[i]; s[i] = s[j]; s[j] = tmp;',
        '        }',
        '    }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const voidRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(voidRes.passedCount).toBe(1);

    // 2. ListNode (reverseList)
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'reverseList',
      params: 'head:ListNode',
      returnType: 'ListNode',
      overwrite: true,
    });
    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-1' });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[1,2,3]]',
      expectedJson: '[3,2,1]',
    });
    await writeFile(
      solutionPath,
      [
        'class Solution {',
        '    public ListNode reverseList(ListNode head) {',
        '        ListNode prev = null, cur = head;',
        '        while (cur != null) {',
        '            ListNode next = cur.next; cur.next = prev; prev = cur; cur = next;',
        '        }',
        '        return prev;',
        '    }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const listNodeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(listNodeRes.passedCount).toBe(1);

    // 3. TreeNode (invertTree with null children preserved in level-order)
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'invertTree',
      params: 'root:TreeNode',
      returnType: 'TreeNode',
      overwrite: true,
    });
    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-2' });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[1,null,2,3]]',
      expectedJson: '[1,2,null,null,3]',
    });
    await writeFile(
      solutionPath,
      [
        'class Solution {',
        '    public TreeNode invertTree(TreeNode root) {',
        '        if (root == null) return null;',
        '        TreeNode left = invertTree(root.right);',
        '        TreeNode right = invertTree(root.left);',
        '        root.left = left; root.right = right;',
        '        return root;',
        '    }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const treeNodeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(treeNodeRes.passedCount).toBe(1);

    // 4. Nested List<List<Integer>> with unordered_array
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'subsets',
      params: 'nums:int[]',
      returnType: 'List<List<Integer>>',
      overwrite: true,
    });
    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-3' });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[1,2]]',
      expectedJson: '[[1,2],[],[2],[1]]',
      mode: 'unordered_array',
    });
    await writeFile(
      solutionPath,
      [
        'import java.util.*;',
        'class Solution {',
        '    public List<List<Integer>> subsets(int[] nums) {',
        '        List<List<Integer>> res = new ArrayList<>();',
        '        res.add(new ArrayList<>());',
        '        for (int n : nums) {',
        '            int sz = res.size();',
        '            for (int i = 0; i < sz; i++) {',
        '                List<Integer> copy = new ArrayList<>(res.get(i));',
        '                copy.add(n);',
        '                res.add(copy);',
        '            }',
        '        }',
        '        return res;',
        '    }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const nestedRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(nestedRes.passedCount).toBe(1);
  }, 30000);

  it('prepareJavaCompileSource preserves line numbers and optional UTF-8 BOM', () => {
    const plain = 'class Solution {\n    int x = 1;\n}\n';
    const preparedPlain = prepareJavaCompileSource(plain);
    expect(preparedPlain).toBe('import java.util.*; class Solution {\n    int x = 1;\n}\n');
    expect(preparedPlain.split('\n')).toHaveLength(plain.split('\n').length);

    const withBom = '\uFEFF// comment\nclass Solution {}\n';
    const preparedBom = prepareJavaCompileSource(withBom);
    expect(preparedBom).toBe('\uFEFFimport java.util.*; // comment\nclass Solution {}\n');
    expect(preparedBom.split('\n')).toHaveLength(withBom.split('\n').length);
  });

  itWithJavac('compiles Map/HashMap without imports in temp copy only, preserves line numbers, and supports user imports', async () => {
    const { root, tests, runner } = await setupWorkspace();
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

    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'java',
      'Solution.java',
    );

    // 1. No imports at all, using Map & HashMap
    const noImportSource = [
      '// Problem 1: Two Sum (hashmap)',
      'class Solution {',
      '    public int[] twoSum(int[] nums, int target) {',
      '        Map<Integer, Integer> seen = new HashMap<>();',
      '        for (int i = 0; i < nums.length; i++) {',
      '            int comp = target - nums[i];',
      '            if (seen.containsKey(comp)) return new int[] { seen.get(comp), i };',
      '            seen.put(nums[i], i);',
      '        }',
      '        return new int[0];',
      '    }',
      '}',
      '',
    ].join('\n');
    await writeFile(solutionPath, noImportSource, 'utf8');

    const noImportRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(noImportRes.passedCount).toBe(1);
    expect(noImportRes.totalCount).toBe(1);
    // Original file on disk must never be modified
    expect(await readFile(solutionPath, 'utf8')).toBe(noImportSource);

    // 2. User's own imports (single-type + non-util + explicit java.util.*) still work
    const userImportsSource = [
      'import java.math.BigInteger;',
      'import java.util.HashMap;',
      'import java.util.*;',
      'class Solution {',
      '    public int[] twoSum(int[] nums, int target) {',
      '        BigInteger zero = BigInteger.ZERO;',
      '        Map<Integer, Integer> seen = new HashMap<>();',
      '        seen.put(nums[0], zero.intValue());',
      '        return new int[] { seen.get(nums[0]), 1 };',
      '    }',
      '}',
      '',
    ].join('\n');
    await writeFile(solutionPath, userImportsSource, 'utf8');

    const userImportsRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(userImportsRes.passedCount).toBe(1);
    expect(await readFile(solutionPath, 'utf8')).toBe(userImportsSource);

    // 3. Compile error line number remains unchanged (line 5)
    const errorOnLine5Source = [
      '// line 1',
      'class Solution {',
      '    public int[] twoSum(int[] nums, int target) {',
      '        Map<Integer, Integer> m = new HashMap<>();',
      '        int bad = unknownSymbol;',
      '        return new int[0];',
      '    }',
      '}',
      '',
    ].join('\n');
    await writeFile(solutionPath, errorOnLine5Source, 'utf8');

    const errLineRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'java',
      onWarning: () => {},
    });
    expect(errLineRes.passedCount).toBe(0);
    expect(errLineRes.results[0]?.errorKind).toBe('compile');
    expect(errLineRes.results[0]?.errorMessage).toContain('Solution.java:5: error:');
    expect(await readFile(solutionPath, 'utf8')).toBe(errorOnLine5Source);
  }, 30000);
});
