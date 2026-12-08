import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  classifyCppErrorOrigin,
  CPP_HARNESS_FILE_NAME,
  CPP_SUPPORTED_PARAM_TYPES,
  CPP_SUPPORTED_TYPES,
  CPP_TYPES_FILE_NAME,
  CppLanguageAdapter,
  detectCppRuntime,
  renderCppHarnessSource,
  validateCppLongPrecision,
  validateCppSignature,
  validateCppSource,
} from '../../src/languages/adapters/cpp.js';
import { createDefaultLanguageRegistry } from '../../src/languages/registry.js';
import { pathExists } from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { resetUnsandboxedWarningForTests } from '../../src/testing/engine.js';
import { LeetxTestRunner } from '../../src/testing/test-runner.js';
import { createToolchainGate, withIsolatedTmpDir } from '../helpers/runner-test-helpers.js';

const { itWithToolchain: itWithCpp } = await createToolchainGate(
  'real g++/clang++ C++17 end-to-end tests',
  async () => {
    const runtime = await detectCppRuntime();
    return {
      available: runtime.available,
      skipReason: runtime.notes ?? 'No C++17 compiler (g++ or clang++) found on PATH.',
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-cpp-unit-'));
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

  await workspace.initWorkspace({ defaultLanguage: 'cpp' });
  await problems.pickProblem({ id: 1, title: 'Two Sum', difficulty: 'easy' });
  await approaches.addApproach({ problemIdentifier: 1, name: 'hashmap', language: 'cpp' });

  return { root, storage, problems, approaches, submissions, tests, runner };
}

afterEach(async () => {
  resetUnsandboxedWarningForTests();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('CppLanguageAdapter validation, harness generation & C++17 probe', () => {
  it('validates all whitelisted types, void/mutates, C++ keywords, and whitelist completeness', () => {
    for (const type of CPP_SUPPORTED_PARAM_TYPES) {
      expect(() =>
        validateCppSignature({
          kind: 'function',
          className: 'Solution',
          methodName: 'solve',
          params: [{ name: 'x', type }],
          returnType: type,
        }),
      ).not.toThrow();
    }

    expect(
      validateCppSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'reverse',
        params: [{ name: 's', type: 'char[]' }],
        returnType: 'void',
      }).mutatedParamIndex,
    ).toBe(0);

    expect(() =>
      validateCppSignature({
        kind: 'function',
        className: 'Solution',
        methodName: 'scalarOnly',
        params: [{ name: 'n', type: 'int' }],
        returnType: 'void',
      }),
    ).toThrow(LeetxError);

    expect(() =>
      validateCppSignature({
        kind: 'design',
        className: 'LRUCache',
        methodName: 'get',
        params: [{ name: 'key', type: 'int' }],
        returnType: 'int',
      }),
    ).toThrow(LeetxError);

    for (const kw of ['class', 'struct', 'template', 'nullptr', 'auto', 'xor']) {
      expect(() =>
        validateCppSignature({
          kind: 'function',
          className: 'Solution',
          methodName: kw,
          params: [{ name: 'x', type: 'int' }],
          returnType: 'int',
        }),
      ).toThrow(LeetxError);

      expect(() =>
        validateCppSignature({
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
        validateCppSignature({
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
      for (const whitelisted of CPP_SUPPORTED_TYPES) {
        expect(message).toContain(whitelisted);
      }
    }
  });

  it('validates user main(), struct/class/typedef/using ListNode/TreeNode, raw strings, and error origin', async () => {
    expect(() =>
      validateCppSource(
        [
          '// int main() {}',
          '/* struct ListNode {}; */',
          'class Solution {',
          'public:',
          '    const char* s = "class TreeNode {};";',
          '    const char* raw = R"tag(int main() {} using ListNode = int;)tag";',
          '    int solve(int x) { return x; }',
          '};',
          '',
        ].join('\n'),
      ),
    ).not.toThrow();

    expect(() =>
      validateCppSource('int solve(int x) { return x; }\n'),
    ).toThrow(/Solution/);

    for (const mainSnippet of [
      'class Solution {};\nint main() { return 0; }\n',
      'class Solution {};\nint main(int argc, char** argv) { return 0; }\n',
      'class Solution {};\nsigned main() { return 0; }\n',
    ]) {
      expect(() => validateCppSource(mainSnippet)).toThrow(/main/);
    }

    for (const conflictSnippet of [
      'struct ListNode { int val; };\nclass Solution {};\n',
      'class TreeNode { int val; };\nclass Solution {};\n',
      'typedef struct { int val; } ListNode;\nclass Solution {};\n',
      'using TreeNode = int;\nclass Solution {};\n',
    ]) {
      let code = '';
      try {
        validateCppSource(conflictSnippet);
      } catch (err) {
        code = err instanceof LeetxError ? err.code : '';
      }
      expect(code).toBe('CONFLICTING_LEETCODE_TYPE');
    }

    const longSig = {
      kind: 'function' as const,
      className: 'Solution',
      methodName: 'addLong',
      params: [{ name: 'xs', type: 'long[]' }],
      returnType: 'long',
    };
    expect(() =>
      validateCppLongPrecision(longSig, 'ex-1', [[9007199254740991]], 9007199254740991),
    ).not.toThrow();
    expect(() =>
      validateCppLongPrecision(longSig, 'ex-1', [[9007199254740992]], 1),
    ).toThrow(LeetxError);

    expect(() => renderCppHarnessSource(longSig, '../escape.cpp')).toThrow(LeetxError);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-cppharness-'));
    tempDirs.push(dir);
    const adapter = new CppLanguageAdapter();

    const noTypes = await adapter.generateHarness({
      solutionFile: path.join(dir, 'solution.cpp'),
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
    expect(noTypes.entryFile).toBe(path.join(dir, CPP_HARNESS_FILE_NAME));
    expect(noTypes.extraFiles).toEqual([]);
    expect(await pathExists(path.join(dir, CPP_TYPES_FILE_NAME))).toBe(false);

    const withTypes = await adapter.generateHarness({
      solutionFile: path.join(dir, 'solution.cpp'),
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
    expect(withTypes.extraFiles).toEqual([path.join(dir, CPP_TYPES_FILE_NAME)]);
    const typesContent = await readFile(path.join(dir, CPP_TYPES_FILE_NAME), 'utf8');
    expect(typesContent).toContain('struct ListNode');
    expect(typesContent).toContain('struct TreeNode');

    expect(classifyCppErrorOrigin('src/solution.cpp:3:5: error: expected ;')).toBe('compile');
    expect(classifyCppErrorOrigin('src/leetx_harness.cpp:12:1: error: stray #')).toBe('internal');
    expect(classifyCppErrorOrigin('src/leetx_types.h:4:1: error: unknown type')).toBe('internal');

    // C++17 probe falls back from pre-C++17 g++ to C++17 clang++ cleanly
    const fallbackStatus = await detectCppRuntime({
      resolveExecutable: async (cmd) =>
        cmd === 'g++' ? '/usr/bin/g++' : cmd === 'clang++' ? '/usr/bin/clang++' : null,
      runProcess: async (bin, args) => {
        const isGxx = path.basename(bin) === 'g++';
        if (args.includes('--version')) {
          return {
            found: true,
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            outputLimitExceeded: false,
            stdout: isGxx ? 'g++ (GCC) 4.9.0\n' : 'clang version 18.0.0\n',
            stderr: '',
            durationMs: 2,
          };
        }
        return {
          found: true,
          exitCode: isGxx ? 1 : 0,
          signal: null,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          outputLimitExceeded: false,
          stdout: '',
          stderr: isGxx ? 'error: unrecognized command line option -std=c++17' : '',
          durationMs: 3,
        };
      },
    });
    expect(fallbackStatus.available).toBe(true);
    expect(fallbackStatus.compilerPath).toBe('/usr/bin/clang++');
    expect(fallbackStatus.version).toContain('clang version 18.0.0');
  });

  it('never leaks leetx-run-* temp dirs across C++ error paths', async () => {
    await withIsolatedTmpDir(tempDirs, 'leetx-cpp-leak-iso-', async ({ assertNoLeetxRunDirs }) => {
      const { root, storage, problems, approaches, tests, runner } = await setupWorkspace();
      const solutionPath = path.join(
        root,
        'problems',
        '0001-two-sum',
        'approaches',
        'hashmap',
        'cpp',
        'solution.cpp',
      );
      await writeFile(
        solutionPath,
        'class Solution { public: int solve(int x) { return x; } };\n',
        'utf8',
      );

      // 1. Missing signature
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'cpp', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'MISSING_SIGNATURE' });
      await assertNoLeetxRunDirs();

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
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'cpp', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_SIGNATURE_TYPE' });
      await assertNoLeetxRunDirs();

      // 3. User main()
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
        'class Solution { public: ListNode* reverseList(ListNode* h) { return h; } };\nint main() { return 0; }\n',
        'utf8',
      );
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'cpp', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'CONFLICTING_ENTRYPOINT' });
      await assertNoLeetxRunDirs();

      // 4. Conflicting ListNode
      await writeFile(
        solutionPath,
        'struct ListNode { int val; };\nclass Solution { public: ListNode* reverseList(ListNode* h) { return h; } };\n',
        'utf8',
      );
      await expect(
        runner.runTests({ problemIdentifier: 1, approachName: 'hashmap', language: 'cpp', onWarning: () => {} }),
      ).rejects.toMatchObject({ code: 'CONFLICTING_LEETCODE_TYPE' });
      await assertNoLeetxRunDirs();

      // 5. Compile error + 6. Harness internal error
      await writeFile(
        solutionPath,
        'class Solution { public: ListNode* reverseList(ListNode* h) { return h; } };\n',
        'utf8',
      );

      let simulatedStderr = '/tmp/src/solution.cpp:1:10: error: expected ;';
      const fakeCppAdapter = new CppLanguageAdapter({
        resolveExecutable: async (cmd) => (cmd === 'g++' ? '/usr/bin/g++' : null),
        runProcess: async (_cmd, args) => {
          if (args.includes('--version')) {
            return {
              found: true,
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              outputLimitExceeded: false,
              stdout: 'g++ (GCC) 16.2.1\n',
              stderr: '',
              durationMs: 1,
            };
          }
          if (args.includes('-std=c++17') && args.some((a) => a.endsWith('probe.cpp'))) {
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
          }
          return {
            found: true,
            exitCode: 1,
            signal: null,
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            outputLimitExceeded: false,
            stdout: '',
            stderr: simulatedStderr,
            durationMs: 4,
          };
        },
      });
      const fakeRegistry = createDefaultLanguageRegistry();
      fakeRegistry.registerAdapter(fakeCppAdapter);
      const fakeRunner = new LeetxTestRunner({
        storage,
        problemManager: problems,
        approachManager: approaches,
        testCaseManager: tests,
        registry: fakeRegistry,
      });

      const compileFail = await fakeRunner.runTests({
        problemIdentifier: 1,
        approachName: 'hashmap',
        language: 'cpp',
        onWarning: () => {},
      });
      expect(compileFail.passedCount).toBe(0);
      expect(compileFail.results[0]?.errorKind).toBe('compile');
      await assertNoLeetxRunDirs();

      simulatedStderr = '/tmp/src/leetx_harness.cpp:12:1: error: internal harness failure';
      await expect(
        fakeRunner.runTests({
          problemIdentifier: 1,
          approachName: 'hashmap',
          language: 'cpp',
          onWarning: () => {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_HARNESS_ERROR' });
      await assertNoLeetxRunDirs();

      await expect(
        fakeRunner.runTests({
          problemIdentifier: 1,
          approachName: 'hashmap',
          language: 'cpp',
          keepTempOnFailure: true,
          onWarning: () => {},
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL_HARNESS_ERROR' });
      await assertNoLeetxRunDirs();
    });
  });
});

describe('C++ runner end-to-end (real g++/clang++)', () => {
  itWithCpp('passes valid solution, captures std::cout & printf, handles NaN/unordered_array, and preserves submitted status', async () => {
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
      'cpp',
      'solution.cpp',
    );
    await writeFile(
      solutionPath,
      [
        '#include <cmath>',
        '#include <cstdio>',
        '#include <iostream>',
        '#include <vector>',
        'using namespace std;',
        'class Solution {',
        'public:',
        '    vector<vector<int>> solveGrid(vector<int>& nums, double scale) {',
        '        cout << "cout-nan=" << std::isnan(scale) << "\\n";',
        '        printf("printf-val=%d\\n", nums[0]);',
        '        return {{nums[0]}, {nums[1]}};',
        '    }',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    const res = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });

    expect(res.passedCount).toBe(1);
    expect(res.totalCount).toBe(1);
    expect(res.compileDurationMs).toBeGreaterThanOrEqual(0);
    expect(res.results[0]?.passed).toBe(true);
    expect(res.results[0]?.stdout).toContain('cout-nan=1');
    expect(res.results[0]?.stdout).toContain('printf-val=1');

    // Never downgrade submitted -> passing
    await submissions.promoteApproach({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
    });
    await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    const approachDir = path.join(root, 'problems', '0001-two-sum', 'approaches', 'hashmap');
    const afterApproach = await storage.readApproach(approachDir);
    expect(afterApproach.languages.cpp?.status).toBe('submitted');
  }, 30000);

  itWithCpp('handles wrong answer, compile error, std::exception, SIGABRT crash, missing method hint, and timeout', async () => {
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

    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'cpp',
      'solution.cpp',
    );

    // 1. Wrong answer
    await writeFile(
      solutionPath,
      'class Solution { public: double avg(double x) { return 42.0; } };\n',
      'utf8',
    );
    const wrongRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(wrongRes.passedCount).toBe(0);
    expect(wrongRes.results[0]?.errorKind).toBe('assertion');

    // 2. Compile error in solution.cpp
    await writeFile(
      solutionPath,
      'class Solution { public: double avg(double x) { return missing_sym; } };\n',
      'utf8',
    );
    const compileRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(compileRes.passedCount).toBe(0);
    expect(compileRes.results[0]?.errorKind).toBe('compile');
    expect(compileRes.results[0]?.errorMessage).toContain('solution.cpp:');
    expect(compileRes.results[0]?.errorMessage).not.toContain('leetx-run-');
    expect(compileRes.results[0]?.stderr).not.toContain('leetx-run-');

    // 3. C++ runtime exception
    await writeFile(
      solutionPath,
      '#include <stdexcept>\nclass Solution { public: double avg(double x) { throw std::runtime_error("bad input"); } };\n',
      'utf8',
    );
    const runtimeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(runtimeRes.results[0]?.errorKind).toBe('runtime');
    expect(runtimeRes.results[0]?.errorMessage).toContain('std::exception: bad input');

    // 4. SIGABRT / fatal signal without RESULT (no protocol leakage)
    await writeFile(
      solutionPath,
      '#include <cstdlib>\nclass Solution { public: double avg(double x) { std::abort(); return x; } };\n',
      'utf8',
    );
    const abortRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(abortRes.results[0]?.errorKind).toBe('runtime');
    expect(abortRes.results[0]?.errorMessage).toContain('SIGABRT');
    expect(abortRes.results[0]?.stdout).not.toContain('@@LEETX_');

    // 5. Missing method with implement hint (via C++17 SFINAE check)
    await writeFile(
      solutionPath,
      'class Solution { public: int wrongName(int x) { return x; } };\n',
      'utf8',
    );
    const missingMethodRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(missingMethodRes.results[0]?.errorKind).toBe('runtime');
    expect(missingMethodRes.results[0]?.errorMessage).toContain('Solution.avg(double) not found');
    expect(missingMethodRes.results[0]?.errorMessage).toContain(
      '\nHint: Implement Solution.avg(double x) -> double in solution.cpp',
    );

    // 6. Infinite loop timeout (keepTempOnFailure + no protocol leakage)
    await writeFile(
      solutionPath,
      'class Solution { public: double avg(double x) { while (true) {} return x; } };\n',
      'utf8',
    );
    const timeoutRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      timeoutMs: 350,
      keepTempOnFailure: true,
      onWarning: () => {},
    });
    expect(timeoutRes.results[0]?.errorKind).toBe('timeout');
    expect(timeoutRes.results[0]?.stdout).not.toContain('@@LEETX_');
    expect(timeoutRes.preservedTempDir).toBeDefined();
    tempDirs.push(timeoutRes.preservedTempDir!);
    expect(await pathExists(timeoutRes.preservedTempDir!)).toBe(true);
  }, 45000);

  itWithCpp('executes void in-place, ListNode (with cycle guard), and TreeNode (with malformed array guard)', async () => {
    const { root, tests, runner } = await setupWorkspace();
    const solutionPath = path.join(
      root,
      'problems',
      '0001-two-sum',
      'approaches',
      'hashmap',
      'cpp',
      'solution.cpp',
    );

    // 1. void in-place reverseString(vector<char>&)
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
        '#include <algorithm>',
        '#include <vector>',
        'using namespace std;',
        'class Solution {',
        'public:',
        '    void reverseString(vector<char>& s) {',
        '        reverse(s.begin(), s.end());',
        '    }',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    const voidRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(voidRes.passedCount).toBe(1);

    // 2. ListNode + cycle rejection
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
        'class Solution {',
        'public:',
        '    ListNode* reverseList(ListNode* head) {',
        '        ListNode* prev = nullptr;',
        '        ListNode* cur = head;',
        '        while (cur != nullptr) {',
        '            ListNode* nxt = cur->next;',
        '            cur->next = prev;',
        '            prev = cur;',
        '            cur = nxt;',
        '        }',
        '        return prev;',
        '    }',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    const listRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(listRes.passedCount).toBe(1);

    await writeFile(
      solutionPath,
      [
        'class Solution {',
        'public:',
        '    ListNode* reverseList(ListNode* head) {',
        '        head->next->next = head;',
        '        return head;',
        '    }',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    const cycleRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(cycleRes.results[0]?.errorKind).toBe('runtime');
    expect(cycleRes.results[0]?.errorMessage).toContain('Cycle detected');

    // 3. TreeNode + malformed array rejection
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
        'public:',
        '    TreeNode* invertTree(TreeNode* root) {',
        '        if (!root) return nullptr;',
        '        TreeNode* l = invertTree(root->right);',
        '        TreeNode* r = invertTree(root->left);',
        '        root->left = l;',
        '        root->right = r;',
        '        return root;',
        '    }',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    const treeRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(treeRes.passedCount).toBe(1);

    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-3' });
    await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[1,null,null,2]]',
      expectedJson: '[1]',
    });
    const malformedRes = await runner.runTests({
      problemIdentifier: 1,
      approachName: 'hashmap',
      language: 'cpp',
      onWarning: () => {},
    });
    expect(malformedRes.results[0]?.errorKind).toBe('runtime');
    expect(malformedRes.results[0]?.errorMessage).toContain('Malformed TreeNode array');
  }, 45000);
});
