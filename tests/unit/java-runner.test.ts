import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApproachManager } from '../../src/core/approach-manager.js';
import { LeetxError } from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import { SubmissionManager } from '../../src/core/submission-manager.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import {
  classifyJavacErrorOrigin,
  JAVA_SUPPORTED_TYPES,
  JavaLanguageAdapter,
  validateJavaLongPrecision,
  validateJavaSignature,
  validateJavaSource,
} from '../../src/languages/adapters/java.js';
import { createDefaultLanguageRegistry } from '../../src/languages/registry.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { resetUnsandboxedWarningForTests } from '../../src/testing/engine.js';
import { LeetxTestRunner } from '../../src/testing/test-runner.js';
import { resolveExecutable } from '../../src/utils/process.js';

const hasJavaToolchain = Boolean(
  (await resolveExecutable('java')) && (await resolveExecutable('javac')),
);

if (!hasJavaToolchain) {
  console.info(
    '[leetx] Skipping real javac/java end-to-end tests: java and javac are not both on PATH.',
  );
}

const itWithJavac = hasJavaToolchain ? it : it.skip;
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
  it('validates supported types and rejects unsupported types, design problems, and keywords', () => {
    for (const type of JAVA_SUPPORTED_TYPES) {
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

    expect(() =>
      validateJavaSignature({
        kind: 'design',
        className: 'LRUCache',
        methodName: 'get',
        params: [{ name: 'key', type: 'int' }],
        returnType: 'int',
      }),
    ).toThrow(LeetxError);

    for (const badType of ['ListNode', 'TreeNode', 'char', 'Map<String,Integer>', 'void']) {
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
      expect(message).toContain('List<Integer>');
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

  it('validates Solution.java package/class rules after stripping comments and string literals', () => {
    expect(() =>
      validateJavaSource('// package fake.pkg;\n/* package also.fake; */\nclass Solution {\n  String s = "package not.real;";\n}\n'),
    ).not.toThrow();

    expect(() =>
      validateJavaSource('package com.example;\nclass Solution {}\n'),
    ).toThrow(/package/);

    expect(() =>
      validateJavaSource('class OtherName {}\n'),
    ).toThrow(/Solution/);
  });

  it('rejects unsafe long integers beyond 2^53 - 1 and classifies javac errors by file', () => {
    const sig = {
      kind: 'function' as const,
      className: 'Solution',
      methodName: 'addLong',
      params: [{ name: 'x', type: 'long' }],
      returnType: 'long',
    };
    expect(() => validateJavaLongPrecision(sig, 'ex-1', [9007199254740991], 9007199254740991)).not.toThrow();
    expect(() => validateJavaLongPrecision(sig, 'ex-1', [9007199254740992], 1)).toThrow(LeetxError);
    expect(() => validateJavaLongPrecision(sig, 'ex-1', [1], 9007199254740992)).toThrow(LeetxError);

    expect(classifyJavacErrorOrigin('/tmp/src/Solution.java:3: error: ; expected')).toBe('compile');
    expect(classifyJavacErrorOrigin('/tmp/src/LeetxHarness.java:10: error: cannot find symbol')).toBe('internal');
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

    // 5. System.exit inside user code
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
    expect(missingMethodRes.results[0]?.errorMessage).toContain('Hint: Implement Solution.avg(double x) -> double');

    // 7. Infinite loop timeout (with keepTempOnFailure preserving dir cleanly)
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
});
