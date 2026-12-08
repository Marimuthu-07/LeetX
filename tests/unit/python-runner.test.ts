import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  classifyPythonErrorOrigin,
  detectPythonRuntime,
  PYTHON_HARNESS_FILE_NAME,
  PYTHON_SUPPORTED_PARAM_TYPES,
  PYTHON_SUPPORTED_TYPES,
  PYTHON_TYPES_FILE_NAME,
  PythonLanguageAdapter,
  renderPythonHarnessSource,
  validatePythonLongPrecision,
  validatePythonSignature,
  validatePythonSource,
} from '../../src/languages/adapters/python.js';
import { createDefaultLanguageRegistry } from '../../src/languages/registry.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { resetUnsandboxedWarningForTests } from '../../src/testing/engine.js';
import { LeetxTestRunner } from '../../src/testing/test-runner.js';

const pythonRuntime = await detectPythonRuntime();
const hasPythonToolchain = pythonRuntime.available;

if (!hasPythonToolchain) {
  console.info(
    `[leetx] Skipping real python3 end-to-end tests: ${pythonRuntime.notes ?? 'Python >= 3.8 not found on PATH.'}`,
  );
}

const itWithPython = hasPythonToolchain ? it : it.skip;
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-py-unit-'));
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

  await workspace.initWorkspace({ defaultLanguage: 'python3' });
  await problems.pickProblem({ id: 1, title: 'Two Sum', difficulty: 'easy' });
  await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'python3' });

  return { root, storage, problems, approaches, submissions, tests, runner };
}

afterEach(async () => {
  resetUnsandboxedWarningForTests();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('PythonLanguageAdapter validation, harness generation & error classification', () => {
  it('validates all whitelisted types, void/mutates, Python keywords, and whitelist completeness', () => {
    for (const type of PYTHON_SUPPORTED_PARAM_TYPES) {
      expect(() =>
        validatePythonSignature({
          kind: 'function',
          className: 'Solution',
          methodName: 'solve',
          params: [{ name: 'x', type }],
          returnType: type,
        }),
      ).not.toThrow();
    }

    expect(
      validatePythonSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'reverse',
        params: [{ name: 's', type: 'char[]' }],
        returnType: 'void',
      }).mutatedParamIndex,
    ).toBe(0);

    expect(
      validatePythonSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'fill',
        params: [{ name: 'out', type: 'List<Integer>' }],
        returnType: 'void',
      }).mutatedParamIndex,
    ).toBe(0);

    // Reject void with only scalars, mutates on scalar, void param, design kind, and Python keywords
    expect(() =>
      validatePythonSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'scalarOnly',
        params: [{ name: 'n', type: 'int' }],
        returnType: 'void',
      }),
    ).toThrow(LeetxError);

    expect(() =>
      validatePythonSignature({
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

    expect(() =>
      validatePythonSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'solve',
        params: [{ name: 'x', type: 'void' }],
        returnType: 'int',
      }),
    ).toThrow(LeetxError);

    expect(() =>
      validatePythonSignature({
        kind: 'design',
        className: 'LRUCache',
        methodName: 'get',
        params: [{ name: 'key', type: 'int' }],
        returnType: 'int',
      }),
    ).toThrow(LeetxError);

    for (const kw of ['def', 'class', 'None', 'lambda']) {
      expect(() =>
        validatePythonSignature({
          kind: 'function',
          className: 'Solution',
          methodName: kw,
          params: [{ name: 'x', type: 'int' }],
          returnType: 'int',
        }),
      ).toThrow(LeetxError);

      expect(() =>
        validatePythonSignature({
          kind: 'function',
          className: 'Solution',
          methodName: 'solve',
          params: [{ name: kw, type: 'int' }],
          returnType: 'int',
        }),
      ).toThrow(LeetxError);
    }

    for (const badType of ['Map<String,Integer>', 'Node', 'Set<Integer>', 'float']) {
      let message = '';
      try {
        validatePythonSignature({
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
      for (const whitelisted of PYTHON_SUPPORTED_TYPES) {
        expect(message).toContain(whitelisted);
      }
    }
  });

  it('validates Python source rules, long precision, harness generation, and error origin classification', async () => {
    expect(() =>
      validatePythonSource(
        '# class ListNode:\n"""class TreeNode: pass"""\nclass Solution:\n    s = "class ListNode:"\n    def solve(self, x):\n        return x\n',
      ),
    ).not.toThrow();

    expect(() => validatePythonSource('def solve(x):\n    return x\n')).toThrow(/Solution/);
    expect(() =>
      validatePythonSource('class ListNode:\n    pass\nclass Solution:\n    pass\n'),
    ).toThrow(/ListNode/);
    expect(() =>
      validatePythonSource('class Solution:\n    pass\nclass TreeNode:\n    pass\n'),
    ).toThrow(/TreeNode/);

    const longSig = {
      kind: 'function' as const,
      className: 'Solution',
      methodName: 'addLong',
      params: [{ name: 'xs', type: 'long[]' }],
      returnType: 'long',
    };
    expect(() =>
      validatePythonLongPrecision(longSig, 'ex-1', [[9007199254740991]], 9007199254740991),
    ).not.toThrow();
    expect(() =>
      validatePythonLongPrecision(longSig, 'ex-1', [[9007199254740992]], 1),
    ).toThrow(LeetxError);
    expect(() =>
      validatePythonLongPrecision(longSig, 'ex-1', [[1]], 9007199254740992),
    ).toThrow(LeetxError);

    expect(() => renderPythonHarnessSource(longSig, '../escape.py')).toThrow(LeetxError);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-pyharness-'));
    tempDirs.push(dir);
    const adapter = new PythonLanguageAdapter();

    const noTypes = await adapter.generateHarness({
      solutionFile: path.join(dir, 'solution.py'),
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
    expect(noTypes.entryFile).toBe(path.join(dir, PYTHON_HARNESS_FILE_NAME));
    expect(noTypes.extraFiles).toEqual([]);
    expect(await pathExists(path.join(dir, PYTHON_TYPES_FILE_NAME))).toBe(false);

    const withTypes = await adapter.generateHarness({
      solutionFile: path.join(dir, 'solution.py'),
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
    expect(withTypes.extraFiles).toEqual([path.join(dir, PYTHON_TYPES_FILE_NAME)]);
    const typesContent = await readFile(path.join(dir, PYTHON_TYPES_FILE_NAME), 'utf8');
    expect(typesContent).toContain('class ListNode:');
    expect(typesContent).toContain('class TreeNode:');

    expect(
      classifyPythonErrorOrigin('Traceback:\n  File "/tmp/src/solution.py", line 2\nSyntaxError'),
    ).toBe('runtime');
    expect(
      classifyPythonErrorOrigin('File "/tmp/src/leetx_harness.py", line 10\nNameError'),
    ).toBe('internal');
    expect(
      classifyPythonErrorOrigin('File "/tmp/src/leetx_types.py", line 2\nSyntaxError'),
    ).toBe('internal');
  });

  it('never leaks leetx-run-* temp dirs across Python error paths', async () => {
    const isolatedTmp = await mkdtemp(path.join(os.tmpdir(), 'leetx-py-leak-iso-'));
    tempDirs.push(isolatedTmp);
    const prevTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = isolatedTmp;

    const assertNoLeakDirs = async () => {
      const entries = await readdir(os.tmpdir());
      expect(entries.filter((name) => name.startsWith('leetx-run-'))).toEqual([]);
    };

    try {
      const { root, storage, problems, approaches, tests, runner } = await setupWorkspace();
      const solutionPath = path.join(
        root,
        'problems',
        '0001-two-sum',
        'approaches',
        'hashmap',
        'python3',
        'solution.py',
      );
      await writeFile(solutionPath, 'class Solution:\n    def solve(self, x):\n        return x\n', 'utf8');

      // 1. Missing signature
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'python3', onWarning: () => {} }),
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
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'python3', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_SIGNATURE_TYPE' });
      await assertNoLeakDirs();

      // 3. Conflicting ListNode class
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
        argsJson: '[[1,2]]',
        expectedJson: '[2,1]',
      });
      await writeFile(
        solutionPath,
        'class ListNode:\n    pass\nclass Solution:\n    def reverseList(self, h):\n        return h\n',
        'utf8',
      );
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'python3', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'CONFLICTING_LEETCODE_TYPE' });
      await assertNoLeakDirs();

      // 4. Syntax error in user file + 5. Harness internal error (via mocked probeDeps so it runs without python3)
      await writeFile(
        solutionPath,
        'class Solution:\n    def reverseList(self, h):\n        return (\n',
        'utf8',
      );

      let simulateInternalHarnessErr = false;
      const fakePythonAdapter = new PythonLanguageAdapter({
        resolveExecutable: async (cmd) => (cmd === 'python3' ? '/usr/bin/python3' : null),
        runProcess: async () => ({
          found: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          outputLimitExceeded: false,
          stdout: 'Python 3.12.0\n',
          stderr: '',
          durationMs: 1,
        }),
      });
      const fakeRegistry = createDefaultLanguageRegistry();
      fakeRegistry.registerAdapter(fakePythonAdapter);
      const fakeRunner = new LeetxTestRunner({
        storage,
        problemManager: problems,
        approachManager: approaches,
        testCaseManager: tests,
        registry: fakeRegistry,
        engine: {
          runInTempWorkspace: async (
            options: { sourceFilePath: string; entryFileName?: string; keepTempOnFailure?: boolean; onWarning?: (m: string) => void },
            callback: Parameters<typeof runner['engine']['runInTempWorkspace']>[1],
          ) => {
            const { ExecutionEngine } = await import('../../src/testing/engine.js');
            const realEngine = new ExecutionEngine();
            return realEngine.runInTempWorkspace(options, async (ws) => {
              const patchedWs = {
                ...ws,
                exec: async (_cmd: string, args: readonly string[], execOpts?: { onStdoutLine?: (l: string) => void }) => {
                  const nonce = args[args.length - 2]!;
                  if (simulateInternalHarnessErr) {
                    return {
                      found: true,
                      exitCode: 1,
                      signal: null,
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      outputLimitExceeded: false,
                      stdout: '',
                      stderr: 'File "/tmp/src/leetx_harness.py", line 5\nSyntaxError: invalid syntax',
                      durationMs: 2,
                    };
                  }
                  const payload = {
                    caseId: 'ex-2',
                    ok: false,
                    durationMs: 1,
                    userStdout: '',
                    errorKind: 'compile',
                    errorMessage: 'SyntaxError: "(" was never closed (line 3)',
                  };
                  execOpts?.onStdoutLine?.(`@@LEETX_${nonce}_RESULT@@${JSON.stringify(payload)}`);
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
                    durationMs: 2,
                  };
                },
              };
              return callback(patchedWs);
            });
          },
        } as unknown as LeetxTestRunner['engine'],
      });

      const syntaxRes = await fakeRunner.runTests({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'python3',
        onWarning: () => {},
      });
      expect(syntaxRes.passedCount).toBe(0);
      expect(syntaxRes.results[0]?.errorKind).toBe('compile');
      expect(syntaxRes.preservedTempDir).toBeUndefined();
      await assertNoLeakDirs();

      simulateInternalHarnessErr = true;
      await expect(
        fakeRunner.runTests({
          problemIdentifier: 1,
          approachName: 'hashmap',
          language: 'python3',
          onWarning: () => {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_HARNESS_ERROR' });
      await assertNoLeakDirs();

      await expect(
        fakeRunner.runTests({
          problemIdentifier: 1,
          approachName: 'hashmap',
          language: 'python3',
          keepTempOnFailure: true,
          onWarning: () => {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_HARNESS_ERROR' });
      await assertNoLeakDirs();
    } finally {
      if (prevTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = prevTmpdir;
      }
    }
  });
});

describe('Python 3 runner end-to-end (real python3)', () => {
  itWithPython('passes valid solution, captures user print noise, handles NaN/unordered_array, and preserves submitted status', async () => {
    const { root, storage, submissions, tests, runner } = await setupWorkspace();
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'solveGrid',
      params: 'nums:int[],scale:double',
      returnType: 'List<List<Integer>>',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify([[1, 2], '__LEETX_NAN__']),
      expectedJson: JSON.stringify([[2], [1]]),
      mode: 'unordered_array',
      name: 'nan-and-unordered',
    });

    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'python3',
      'solution.py',
    );
    await writeFile(
      solutionPath,
      [
        'import math',
        'class Solution:',
        '    def solveGrid(self, nums, scale):',
        '        print("debug:", nums, math.isnan(scale))',
        '        return [[nums[0]], [nums[1]]]',
        '',
      ].join('\n'),
      'utf8',
    );

    const res = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });

    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);
    expect(res.compileDurationMs).toBeUndefined();
    expect(res.results[0]?.passed).toBe(true);
    expect(res.results[0]?.stdout).toContain('debug: [1, 2] True');

    // Never downgrade submitted -> passing
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
    });
    await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    const afterApproach = await storage.readApproach(approachDir);
    expect(afterApproach.languages.python3?.status).toBe('submitted');
  }, 20000);

  itWithPython('handles wrong answer, syntax error, runtime exception, sys.exit, missing method hint, and infinite-loop timeout', async () => {
    const { root, tests, runner } = await setupWorkspace();
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'avg',
      params: 'x:double',
      returnType: 'double',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify(['__LEETX_NAN__']),
      expectedJson: JSON.stringify('__LEETX_NAN__'),
      mode: 'float_tolerance',
    });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify([4]),
      expectedJson: JSON.stringify(2),
      mode: 'float_tolerance',
    });

    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'python3',
      'solution.py',
    );

    // 1. Wrong answer
    await writeFile(
      solutionPath,
      'class Solution:\n    def avg(self, x):\n        return 999.0\n',
      'utf8',
    );
    const wrongRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(wrongRes.passedCount).toBe(0);
    expect(wrongRes.results[0]?.errorKind).toBe('assertion');

    // 2. Syntax error
    await writeFile(
      solutionPath,
      'class Solution:\n    def avg(self, x):\n        return (\n',
      'utf8',
    );
    const syntaxRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(syntaxRes.passedCount).toBe(0);
    expect(syntaxRes.results[0]?.errorKind).toBe('compile');
    expect(syntaxRes.results[0]?.errorMessage).toContain('SyntaxError');

    // 3. Runtime exception
    await writeFile(
      solutionPath,
      'class Solution:\n    def avg(self, x):\n        raise ValueError("bad input")\n',
      'utf8',
    );
    const runtimeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(runtimeRes.results[0]?.errorKind).toBe('runtime');
    expect(runtimeRes.results[0]?.errorMessage).toContain('ValueError: bad input');

    // 4. sys.exit(42)
    await writeFile(
      solutionPath,
      'import sys\nclass Solution:\n    def avg(self, x):\n        sys.exit(42)\n',
      'utf8',
    );
    const exitRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(exitRes.results[0]?.errorKind).toBe('runtime');
    expect(exitRes.results[0]?.errorMessage).toContain('exitCode=42');

    // 5. Missing method with implement hint
    await writeFile(
      solutionPath,
      'class Solution:\n    def wrong(self, x):\n        return x\n',
      'utf8',
    );
    const missingMethodRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(missingMethodRes.results[0]?.errorKind).toBe('runtime');
    expect(missingMethodRes.results[0]?.errorMessage).toContain('Solution.avg(double) not found');
    expect(missingMethodRes.results[0]?.errorMessage).toContain(
      'Hint: Implement Solution.avg(double x) -> double in solution.py',
    );

    // 6. Infinite-loop timeout (and keepTempOnFailure)
    await writeFile(
      solutionPath,
      'class Solution:\n    def avg(self, x):\n        while True:\n            pass\n',
      'utf8',
    );
    const timeoutRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      timeoutMs: 350,
      keepTempOnFailure: true,
      onWarning: () => {},
    });
    expect(timeoutRes.results[0]?.errorKind).toBe('timeout');
    expect(timeoutRes.preservedTempDir).toBeDefined();
    tempDirs.push(timeoutRes.preservedTempDir!);
    expect(await pathExists(timeoutRes.preservedTempDir!)).toBe(true);
  }, 20000);

  itWithPython('executes void in-place, ListNode (with cycle guard), and TreeNode (with malformed array guard)', async () => {
    const { root, tests, runner } = await setupWorkspace();
    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'python3',
      'solution.py',
    );

    // 1. void in-place reverseString(char[])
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
        'class Solution:',
        '    def reverseString(self, s):',
        '        s.reverse()',
        '',
      ].join('\n'),
      'utf8',
    );
    const voidRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(voidRes.passedCount).toBe(1);

    // 2. ListNode injected without explicit import + cycle rejection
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
      argsJson: '[[1,2,3,4]]',
      expectedJson: '[4,3,2,1]',
    });
    await writeFile(
      solutionPath,
      [
        'class Solution:',
        '    def reverseList(self, head):',
        '        prev, cur = None, head',
        '        while cur:',
        '            nxt = cur.next',
        '            cur.next = prev',
        '            prev = cur',
        '            cur = nxt',
        '        return prev',
        '',
      ].join('\n'),
      'utf8',
    );
    const listRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(listRes.passedCount).toBe(1);

    // Cycle in ListNode output is caught clearly
    await writeFile(
      solutionPath,
      [
        'class Solution:',
        '    def reverseList(self, head):',
        '        head.next.next = head',
        '        return head',
        '',
      ].join('\n'),
      'utf8',
    );
    const cycleRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(cycleRes.results[0]?.errorKind).toBe('runtime');
    expect(cycleRes.results[0]?.errorMessage).toContain('Cycle detected');

    // 3. TreeNode level-order + malformed tree array rejection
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
        'class Solution:',
        '    def invertTree(self, root):',
        '        if not root:',
        '            return None',
        '        root.left, root.right = self.invertTree(root.right), self.invertTree(root.left)',
        '        return root',
        '',
      ].join('\n'),
      'utf8',
    );
    const treeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(treeRes.passedCount).toBe(1);

    // Malformed tree array ([1, null, null, 2] has unreachable orphan child)
    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-3' });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[1,null,null,2]]',
      expectedJson: '[1]',
    });
    const malformedTreeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'python3',
      onWarning: () => {},
    });
    expect(malformedTreeRes.results[0]?.errorKind).toBe('runtime');
    expect(malformedTreeRes.results[0]?.errorMessage).toContain('Malformed TreeNode array');
  }, 20000);
});
