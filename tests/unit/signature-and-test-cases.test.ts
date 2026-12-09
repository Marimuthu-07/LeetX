import { mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigValidationError,
  ConflictError,
  TestCaseNotFoundError,
} from '../../src/core/errors.js';
import { ProblemManager } from '../../src/core/problem-manager.js';
import {
  parseSignatureParams,
  validateMethodName,
  validateTypeExpression,
} from '../../src/core/signature-parser.js';
import { TestCaseManager } from '../../src/core/test-case-manager.js';
import { WorkspaceManager } from '../../src/core/workspace-manager.js';
import * as atomicFs from '../../src/storage/atomic-fs.js';
import { JsonStorageBackend } from '../../src/storage/json-storage.js';
import { resolveProblemSubdirs } from '../../src/utils/paths.js';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<{
  root: string;
  storage: JsonStorageBackend;
  problems: ProblemManager;
  tests: TestCaseManager;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'leetx-step2-'));
  tempDirs.push(root);
  const storage = new JsonStorageBackend(root);
  const workspace = new WorkspaceManager(root, storage);
  const problems = new ProblemManager(root, storage);
  const tests = new TestCaseManager(storage, problems);

  await workspace.initWorkspace({ defaultLanguage: 'java' });
  await problems.pickProblem({
    id: 1,
    title: 'Two Sum',
    difficulty: 'easy',
    tags: ['array', 'hash-table'],
    constraints: ['2 <= nums.length <= 10^4'],
  });

  return { root, storage, problems, tests };
}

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

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('signature parameter parser', () => {
  it('parses simple, empty, and nested generic parameter types at bracket depth 0', () => {
    expect(parseSignatureParams('')).toEqual([]);
    expect(parseSignatureParams('   ')).toEqual([]);
    expect(parseSignatureParams('nums:int[],target:int')).toEqual([
      { name: 'nums', type: 'int[]' },
      { name: 'target', type: 'int' },
    ]);
    expect(
      parseSignatureParams(
        'cache:Map<String,Integer>, matrix:List<List<Integer>>, pairs:List<Pair<Integer,String>>',
      ),
    ).toEqual([
      { name: 'cache', type: 'Map<String,Integer>' },
      { name: 'matrix', type: 'List<List<Integer>>' },
      { name: 'pairs', type: 'List<Pair<Integer,String>>' },
    ]);
  });

  it('rejects duplicate param names, empty names/types, and malformed brackets', () => {
    const invalidInputs = [
      'a:int,a:String',
      ':int',
      'a:',
      'nums',
      'a:int,',
      ',a:int',
      'a:int,,b:int',
      '123bad:int',
      'm:Map<String,Integer',
      'm:Map<String,Integer>>',
      'a:int]',
    ];

    for (const raw of invalidInputs) {
      expect(() => parseSignatureParams(raw)).toThrow(ConfigValidationError);
    }

    expect(() => validateMethodName('123invalid')).toThrow(ConfigValidationError);
    expect(() => validateTypeExpression('', 'return type')).toThrow(ConfigValidationError);
    expect(() => validateTypeExpression('List<Integer', 'return type')).toThrow(
      ConfigValidationError,
    );
  });
});

describe('TestCaseManager (signature & test cases)', () => {
  it('sets signature via StorageBackend.writeProblem without altering other problem.json fields', async () => {
    const { problems, tests } = await makeTempWorkspace();
    const before = (await problems.resolveProblem(1)).metadata;

    const result = await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSum',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
    });

    expect(result.overwritten).toBe(false);
    const after = (await problems.resolveProblem(1)).metadata;

    expect(after.id).toBe(before.id);
    expect(after.frontendId).toBe(before.frontendId);
    expect(after.slug).toBe(before.slug);
    expect(after.title).toBe(before.title);
    expect(after.difficulty).toBe(before.difficulty);
    expect(after.tags).toEqual(before.tags);
    expect(after.constraints).toEqual(before.constraints);
    expect(after.status).toBe(before.status);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.signature).toEqual({
      kind: 'function',
      className: 'Solution',
      methodName: 'twoSum',
      params: [
        { name: 'nums', type: 'int[]' },
        { name: 'target', type: 'int' },
      ],
      returnType: 'int[]',
    });

    // Overwriting existing signature without overwrite=true fails cleanly
    await expect(
      tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'other',
        params: 'a:int',
        returnType: 'int',
      }),
    ).rejects.toThrow(ConflictError);

    const updated = await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSumFast',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
      overwrite: true,
    });
    expect(updated.overwritten).toBe(true);
    expect(updated.signature.methodName).toBe('twoSumFast');

    // --mutates validation
    await expect(
      tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'twoSumFast',
        params: 'nums:int[],target:int',
        returnType: 'int[]',
        mutates: 'nums',
        overwrite: true,
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'reverse',
        params: 's:char[]',
        returnType: 'void',
        mutates: 'missing',
        overwrite: true,
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'scalarOnly',
        params: 'n:int,label:String',
        returnType: 'void',
        overwrite: true,
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'noParams',
        params: '',
        returnType: 'void',
        overwrite: true,
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.setProblemSignature({
        problemIdentifier: 1,
        methodName: 'mutateScalar',
        params: 'n:int,s:char[]',
        returnType: 'void',
        mutates: 'n',
        overwrite: true,
      }),
    ).rejects.toThrow(ConfigValidationError);

    const implicitArrayVoid = await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'reverse',
      params: 's:char[]',
      returnType: 'void',
      overwrite: true,
    });
    expect(implicitArrayVoid.signature.returnType).toBe('void');
    expect(implicitArrayVoid.signature.mutates).toBeUndefined();

    const implicitListVoid = await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'fillList',
      params: 'out:List<Integer>,n:int',
      returnType: 'void',
      overwrite: true,
    });
    expect(implicitListVoid.signature.returnType).toBe('void');

    const voidSig = await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'reverse',
      params: 's:char[]',
      returnType: 'void',
      mutates: 's',
      overwrite: true,
    });
    expect(voidSig.signature.mutates).toBe('s');
  });

  it('adds, lists, and removes test cases with monotonic non-reusable IDs', async () => {
    const { storage, problems, tests } = await makeTempWorkspace();

    // Adding before signature is set succeeds with a warning
    const preSig = await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[2,7,11,15],9]',
      expectedJson: '[0,1]',
      name: 'example-1',
    });
    expect(preSig.testCase.id).toBe('ex-1');
    expect(preSig.warning).toContain('no signature set');

    // Configure signature -> arg length mismatch is rejected
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSum',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
    });

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: '[[1,2,3]]',
        expectedJson: '[0,1]',
      }),
    ).rejects.toThrow(ConfigValidationError);

    // Invalid JSON includes offending text in error message
    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: '{broken-args',
        expectedJson: '[0,1]',
      }),
    ).rejects.toThrow(/\{broken-args/);

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: '[[1,2],3]',
        expectedJson: '{broken-expected',
      }),
    ).rejects.toThrow(/\{broken-expected/);

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: '{"not":"an-array"}',
        expectedJson: 'true',
      }),
    ).rejects.toThrow(ConfigValidationError);

    // Add second example and custom case
    const ex2 = await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[3,2,4],6]',
      expectedJson: '[1,2]',
      mode: 'unordered_array',
    });
    expect(ex2.testCase.id).toBe('ex-2');
    expect(ex2.warning).toBeUndefined();

    const cu1 = await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[3,3],6]',
      expectedJson: '[0,1]',
      suite: 'custom',
    });
    expect(cu1.testCase.id).toBe('cu-1');

    // Remove ex-2, then add another example -> must get ex-3 (never reuse ex-2)
    const removed = await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-2' });
    expect(removed.removedCase.id).toBe('ex-2');

    const ex3 = await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[1,5],6]',
      expectedJson: '[0,1]',
    });
    expect(ex3.testCase.id).toBe('ex-3');

    // Removing all cases still preserves high-water mark -> next is ex-4
    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-1' });
    await tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-3' });
    const ex4 = await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: '[[0,4],4]',
      expectedJson: '[0,1]',
    });
    expect(ex4.testCase.id).toBe('ex-4');

    // Removing nonexistent case throws TestCaseNotFoundError
    await expect(
      tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-999' }),
    ).rejects.toThrow(TestCaseNotFoundError);

    // Reject duplicate test case IDs in suite validation / storage
    const config = await storage.readConfig();
    const { problemDir } = await problems.resolveProblem(1);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const suiteFile = await storage.readTestCases(subdirs.testsDir, 'examples');
    const existingCase = suiteFile.cases[0];
    expect(existingCase).toBeDefined();
    await expect(
      storage.writeTestCases(subdirs.testsDir, 'examples', {
        ...suiteFile,
        cases: [...suiteFile.cases, { ...existingCase! }],
      }),
    ).rejects.toThrow(/Duplicate test case id/);

    const listed = await tests.listTestCases(1);
    expect(listed.examples.map((c) => c.id)).toEqual(['ex-4']);
    expect(listed.custom.map((c) => c.id)).toEqual(['cu-1']);
  });

  it('validates argument types, nested arrays/lists, integer ranges, and expected return types without writing invalid cases', async () => {
    const { storage, problems, tests } = await makeTempWorkspace();
    const config = await storage.readConfig();
    const { problemDir } = await problems.resolveProblem(1);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);

    // 1. Nested arrays & lists + 32-bit int range
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'solveNested',
      params: 'grid:int[][],groups:List<List<Integer>>,limit:int',
      returnType: 'List<String>',
    });

    const validNested = await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify([[[1, -2147483648], [2147483647]], [[1, 2], []], 42]),
      expectedJson: JSON.stringify(['ok', null]),
      suite: 'custom',
    });
    expect(validNested.testCase.id).toBe('cu-1');

    const invalidCases: Array<{ argsJson: string; expectedJson: string; desc: string }> = [
      {
        desc: 'non-array for int[][]',
        argsJson: JSON.stringify([123, [[1]], 1]),
        expectedJson: JSON.stringify(['ok']),
      },
      {
        desc: '1D array instead of 2D int[][]',
        argsJson: JSON.stringify([[1, 2], [[1]], 1]),
        expectedJson: JSON.stringify(['ok']),
      },
      {
        desc: 'float inside nested List<List<Integer>>',
        argsJson: JSON.stringify([[[1]], [[1.5]], 1]),
        expectedJson: JSON.stringify(['ok']),
      },
      {
        desc: '32-bit int overflow (> 2147483647)',
        argsJson: JSON.stringify([[[1]], [[1]], 2147483648]),
        expectedJson: JSON.stringify(['ok']),
      },
      {
        desc: '32-bit int underflow (< -2147483648)',
        argsJson: JSON.stringify([[[-2147483649]], [[1]], 1]),
        expectedJson: JSON.stringify(['ok']),
      },
      {
        desc: 'expected value wrong type for List<String>',
        argsJson: JSON.stringify([[[1]], [[1]], 1]),
        expectedJson: JSON.stringify([123]),
      },
      {
        desc: 'expected value scalar instead of array',
        argsJson: JSON.stringify([[[1]], [[1]], 1]),
        expectedJson: JSON.stringify('ok'),
      },
    ];

    for (const bad of invalidCases) {
      await expect(
        tests.addTestCase({
          problemIdentifier: 1,
          argsJson: bad.argsJson,
          expectedJson: bad.expectedJson,
          suite: 'custom',
        }),
        bad.desc,
      ).rejects.toThrow(ConfigValidationError);
    }

    // Verify invalid attempts did not write or bump lastCaseNumber
    const customSuite = await storage.readTestCases(subdirs.testsDir, 'custom');
    expect(customSuite.cases.map((c) => c.id)).toEqual(['cu-1']);
    expect(customSuite.lastCaseNumber).toBe(1);

    // 2. long safe integer range, double + special tags, char, boolean
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'checkScalars',
      params: 'big:long,ratio:double,ch:char,flag:boolean',
      returnType: 'long',
      overwrite: true,
    });

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([Number.MAX_SAFE_INTEGER, '__LEETX_NAN__', 'a', true]),
        expectedJson: JSON.stringify(-9007199254740991),
      }),
    ).resolves.toMatchObject({ suiteKind: 'examples' });

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([9007199254740992, 1.5, 'a', true]),
        expectedJson: JSON.stringify(1),
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([1, 1.5, 'ab', true]),
        expectedJson: JSON.stringify(1),
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([1, 1.5, 'a', 'true']),
        expectedJson: JSON.stringify(1),
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([1, 'not-a-number', 'a', true]),
        expectedJson: JSON.stringify(1),
      }),
    ).rejects.toThrow(ConfigValidationError);

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([1, 1.5, 'a', true]),
        expectedJson: JSON.stringify(1.25),
      }),
    ).rejects.toThrow(ConfigValidationError);

    // 3. void return checks expected against mutated parameter type
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'reverseChars',
      params: 'n:int,s:char[]',
      returnType: 'void',
      mutates: 's',
      overwrite: true,
    });

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([2, ['a', 'b']]),
        expectedJson: JSON.stringify(['b', 'a']),
      }),
    ).resolves.toMatchObject({ suiteKind: 'examples' });

    await expect(
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([2, ['a', 'b']]),
        expectedJson: JSON.stringify(['too-long']),
      }),
    ).rejects.toThrow(ConfigValidationError);
  });

  it('serializes concurrent additions to the same suite without lost cases or duplicate IDs', async () => {
    const { storage, problems, tests } = await makeTempWorkspace();
    await tests.setProblemSignature({
      problemIdentifier: 1,
      methodName: 'twoSum',
      params: 'nums:int[],target:int',
      returnType: 'int[]',
    });

    const config = await storage.readConfig();
    const { problemDir } = await problems.resolveProblem(1);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);

    const firstWriteStarted = createDeferred<void>();
    const firstWriteGate = createDeferred<void>();
    const allResolvedProblem = createDeferred<void>();
    const allEnteredLock = createDeferred<void>();
    const competingCriticalEntry = createDeferred<void>();
    const events: string[] = [];
    const observedExampleKeys: string[] = [];
    let resolvedProblemCount = 0;
    let lockEnteredCount = 0;
    let exampleReadCount = 0;
    let exampleWriteIndex = 0;

    const origResolveProblem = problems.resolveProblemOrActive.bind(problems);
    const origWithLock = atomicFs.withInProcessLock;
    const origRead = storage.readTestCases.bind(storage);
    const origWrite = storage.writeTestCases.bind(storage);

    const resolveSpy = vi
      .spyOn(problems, 'resolveProblemOrActive')
      .mockImplementation(async (identifier) => {
        const result = await origResolveProblem(identifier);
        resolvedProblemCount += 1;
        if (resolvedProblemCount === 5) {
          allResolvedProblem.resolve();
        }
        return result;
      });

    const lockSpy = vi
      .spyOn(atomicFs, 'withInProcessLock')
      .mockImplementation(async (key, fn) => {
        observedExampleKeys.push(key);
        lockEnteredCount += 1;
        if (lockEnteredCount === 5) {
          allEnteredLock.resolve();
        }
        return origWithLock(key, fn);
      });

    const readSpy = vi.spyOn(storage, 'readTestCases').mockImplementation(async (testsDir, kind) => {
      if (kind === 'examples') {
        exampleReadCount += 1;
        events.push('read-examples');
        if (exampleReadCount >= 2) {
          competingCriticalEntry.resolve();
        }
      }
      return origRead(testsDir, kind);
    });

    const writeSpy = vi
      .spyOn(storage, 'writeTestCases')
      .mockImplementation(async (testsDir, kind, suite) => {
        if (kind === 'examples') {
          exampleWriteIndex += 1;
          const idx = exampleWriteIndex;
          events.push(`write-${idx}-start`);
          if (idx === 1) {
            firstWriteStarted.resolve();
            await firstWriteGate.promise;
          } else {
            competingCriticalEntry.resolve();
          }
          await origWrite(testsDir, kind, suite);
          events.push(`write-${idx}-end`);
          return;
        }
        await origWrite(testsDir, kind, suite);
      });

    const addPromises = [1, 2, 3, 4, 5].map((n) =>
      tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([[n, n + 1], 2 * n + 1]),
        expectedJson: JSON.stringify([0, 1]),
        name: `case-${n}`,
      }),
    );

    try {
      await firstWriteStarted.promise;
      await allResolvedProblem.promise;
      await Promise.race([allEnteredLock.promise, competingCriticalEntry.promise]);

      // All 5 operations have passed pre-lock setup and reached the same lock, while only the holder entered.
      expect(lockEnteredCount).toBe(5);
      expect(new Set(observedExampleKeys)).toEqual(new Set([observedExampleKeys[0]]));
      expect(events).toEqual(['read-examples', 'write-1-start']);

      events.push('gate-release');
    } finally {
      firstWriteGate.resolve();
      await Promise.allSettled(addPromises);
      resolveSpy.mockRestore();
      lockSpy.mockRestore();
      readSpy.mockRestore();
      writeSpy.mockRestore();
    }

    const results = await Promise.all(addPromises);
    expect(results.map((r) => r.testCase.id).sort()).toEqual([
      'ex-1',
      'ex-2',
      'ex-3',
      'ex-4',
      'ex-5',
    ]);

    const examplesSuite = await origRead(subdirs.testsDir, 'examples');
    expect(examplesSuite.lastCaseNumber).toBe(5);
    expect(examplesSuite.cases.map((c) => c.id)).toEqual(['ex-1', 'ex-2', 'ex-3', 'ex-4', 'ex-5']);
    expect(examplesSuite.cases.map((c) => c.name).sort()).toEqual([
      'case-1',
      'case-2',
      'case-3',
      'case-4',
      'case-5',
    ]);

    // Each subsequent read-modify-write begins only after the previous write finishes.
    expect(events).toEqual([
      'read-examples',
      'write-1-start',
      'gate-release',
      'write-1-end',
      'read-examples',
      'write-2-start',
      'write-2-end',
      'read-examples',
      'write-3-start',
      'write-3-end',
      'read-examples',
      'write-4-start',
      'write-4-end',
      'read-examples',
      'write-5-start',
      'write-5-end',
    ]);

    // Concurrent additions to custom suite (starting before custom.json exists) also serialize cleanly.
    const observedCustomKeys: string[] = [];
    const customLockSpy = vi
      .spyOn(atomicFs, 'withInProcessLock')
      .mockImplementation(async (key, fn) => {
        observedCustomKeys.push(key);
        return origWithLock(key, fn);
      });
    let customResults: Awaited<ReturnType<typeof tests.addTestCase>>[];
    try {
      customResults = await Promise.all(
        [10, 20, 30].map((n) =>
          tests.addTestCase({
            problemIdentifier: 1,
            argsJson: JSON.stringify([[n, n + 1], 2 * n + 1]),
            expectedJson: JSON.stringify([0, 1]),
            suite: 'custom',
          }),
        ),
      );
    } finally {
      customLockSpy.mockRestore();
    }
    expect(observedCustomKeys).toHaveLength(3);
    expect(new Set(observedCustomKeys)).toEqual(new Set([observedCustomKeys[0]]));
    expect(observedCustomKeys[0]).not.toBe(observedExampleKeys[0]);
    expect(customResults.map((r) => r.testCase.id).sort()).toEqual(['cu-1', 'cu-2', 'cu-3']);

    const customSuite = await origRead(subdirs.testsDir, 'custom');
    expect(customSuite.lastCaseNumber).toBe(3);
    expect(customSuite.cases.map((c) => c.id)).toEqual(['cu-1', 'cu-2', 'cu-3']);
  });

  it('serializes concurrent removals from the same suite and preserves monotonic IDs', async () => {
    const { storage, problems, tests } = await makeTempWorkspace();
    const config = await storage.readConfig();
    const { problemDir } = await problems.resolveProblem(1);
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);

    for (let i = 1; i <= 4; i += 1) {
      await tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([[i, i + 1], 2 * i + 1]),
        expectedJson: JSON.stringify([0, 1]),
      });
    }

    const firstWriteStarted = createDeferred<void>();
    const firstWriteGate = createDeferred<void>();
    const allFindsCompleted = createDeferred<void>();
    const allEnteredLock = createDeferred<void>();
    const competingCriticalEntry = createDeferred<void>();
    const writeEvents: string[] = [];
    const observedRemoveKeys: string[] = [];
    let findCompletedCount = 0;
    let lockEnteredCount = 0;
    let totalReadCount = 0;
    let writeCount = 0;

    const origFind = tests.findTestCaseLocation.bind(tests);
    const origWithLock = atomicFs.withInProcessLock;
    const origRead = storage.readTestCases.bind(storage);
    const origWrite = storage.writeTestCases.bind(storage);

    const findSpy = vi
      .spyOn(tests, 'findTestCaseLocation')
      .mockImplementation(async (problemIdentifier, caseId, suite) => {
        const located = await origFind(problemIdentifier, caseId, suite);
        findCompletedCount += 1;
        if (findCompletedCount === 3) {
          allFindsCompleted.resolve();
        }
        return located;
      });

    const lockSpy = vi
      .spyOn(atomicFs, 'withInProcessLock')
      .mockImplementation(async (key, fn) => {
        observedRemoveKeys.push(key);
        lockEnteredCount += 1;
        if (lockEnteredCount === 3) {
          allEnteredLock.resolve();
        }
        return origWithLock(key, fn);
      });

    const readSpy = vi
      .spyOn(storage, 'readTestCases')
      .mockImplementation(async (testsDir, kind) => {
        totalReadCount += 1;
        // At most 3 pre-lock reads from findTestCaseLocation + 1 locked read by the holder.
        if (totalReadCount >= 5) {
          competingCriticalEntry.resolve();
        }
        return origRead(testsDir, kind);
      });

    const writeSpy = vi
      .spyOn(storage, 'writeTestCases')
      .mockImplementation(async (testsDir, kind, suite) => {
        writeCount += 1;
        const idx = writeCount;
        writeEvents.push(`write-${idx}-start`);
        if (idx === 1) {
          firstWriteStarted.resolve();
          await firstWriteGate.promise;
        } else {
          competingCriticalEntry.resolve();
        }
        await origWrite(testsDir, kind, suite);
        writeEvents.push(`write-${idx}-end`);
      });

    const removePromises = [
      tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-1', suite: 'examples' }),
      tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-2' }),
      tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-3', suite: 'examples' }),
    ];

    try {
      await firstWriteStarted.promise;
      await allFindsCompleted.promise;
      await Promise.race([allEnteredLock.promise, competingCriticalEntry.promise]);

      // All 3 removals finished findTestCaseLocation and reached the same lock; only the holder entered.
      expect(lockEnteredCount).toBe(3);
      expect(new Set(observedRemoveKeys)).toEqual(new Set([observedRemoveKeys[0]]));
      expect(totalReadCount).toBe(4);
      expect(writeEvents).toEqual(['write-1-start']);

      writeEvents.push('gate-release');
    } finally {
      firstWriteGate.resolve();
      await Promise.allSettled(removePromises);
      findSpy.mockRestore();
      lockSpy.mockRestore();
      readSpy.mockRestore();
      writeSpy.mockRestore();
    }

    const removed = await Promise.all(removePromises);
    expect(removed.map((r) => r.removedCase.id).sort()).toEqual(['ex-1', 'ex-2', 'ex-3']);
    expect(writeEvents).toEqual([
      'write-1-start',
      'gate-release',
      'write-1-end',
      'write-2-start',
      'write-2-end',
      'write-3-start',
      'write-3-end',
    ]);

    const afterRemovals = await storage.readTestCases(subdirs.testsDir, 'examples');
    expect(afterRemovals.cases.map((c) => c.id)).toEqual(['ex-4']);
    expect(afterRemovals.lastCaseNumber).toBe(4);

    // Concurrent removals targeting the same case ID allow one to succeed and fail the other cleanly.
    const sameCaseAttempts = await Promise.allSettled([
      tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-4' }),
      tests.removeTestCase({ problemIdentifier: 1, caseId: 'ex-4' }),
    ]);
    const fulfilled = sameCaseAttempts.filter((r) => r.status === 'fulfilled');
    const rejected = sameCaseAttempts.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(TestCaseNotFoundError);

    // Monotonic high-water mark remains intact after concurrent removals.
    const nextAdded = await tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify([[10, 20], 30]),
      expectedJson: JSON.stringify([0, 1]),
    });
    expect(nextAdded.testCase.id).toBe('ex-5');

    const finalSuite = await storage.readTestCases(subdirs.testsDir, 'examples');
    expect(finalSuite.cases.map((c) => c.id)).toEqual(['ex-5']);
    expect(finalSuite.lastCaseNumber).toBe(5);
  });

  it('does not block independent suites or separate workspaces and shares locks across symlinked paths', async () => {
    const ws1 = await makeTempWorkspace();
    const ws2 = await makeTempWorkspace();

    const examplesWriteStarted = createDeferred<void>();
    const examplesWriteGate = createDeferred<void>();
    const phaseAKeys: string[] = [];
    const origWriteWs1 = ws1.storage.writeTestCases.bind(ws1.storage);
    const origWithLock = atomicFs.withInProcessLock;

    const ws1WriteSpy = vi
      .spyOn(ws1.storage, 'writeTestCases')
      .mockImplementation(async (testsDir, kind, suite) => {
        if (kind === 'examples') {
          examplesWriteStarted.resolve();
          await examplesWriteGate.promise;
        }
        await origWriteWs1(testsDir, kind, suite);
      });

    const phaseALockSpy = vi
      .spyOn(atomicFs, 'withInProcessLock')
      .mockImplementation(async (key, fn) => {
        phaseAKeys.push(key);
        return origWithLock(key, fn);
      });

    // Hold the ws1 examples lock mid-write.
    const ws1ExamplesPromise = ws1.tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify([[1, 2], 3]),
      expectedJson: JSON.stringify([0, 1]),
      suite: 'examples',
    });

    let ws1CustomResult: Awaited<ReturnType<typeof ws1.tests.addTestCase>>;
    let ws2ExamplesResult: Awaited<ReturnType<typeof ws2.tests.addTestCase>>;
    try {
      await examplesWriteStarted.promise;

      // While ws1 examples is blocked, ws1 custom and ws2 examples must complete without waiting.
      ws1CustomResult = await ws1.tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([[3, 4], 7]),
        expectedJson: JSON.stringify([0, 1]),
        suite: 'custom',
      });
      expect(ws1CustomResult.testCase.id).toBe('cu-1');

      ws2ExamplesResult = await ws2.tests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([[5, 6], 11]),
        expectedJson: JSON.stringify([0, 1]),
        suite: 'examples',
      });
      expect(ws2ExamplesResult.testCase.id).toBe('ex-1');
    } finally {
      examplesWriteGate.resolve();
      await Promise.allSettled([ws1ExamplesPromise]);
      ws1WriteSpy.mockRestore();
      phaseALockSpy.mockRestore();
    }

    const ws1ExamplesResult = await ws1ExamplesPromise;
    expect(ws1ExamplesResult.testCase.id).toBe('ex-1');

    expect(phaseAKeys).toHaveLength(3);
    const [ws1ExamplesKey, ws1CustomKey, ws2ExamplesKey] = phaseAKeys as [string, string, string];
    expect(ws1ExamplesKey).not.toBe(ws1CustomKey);
    expect(ws1ExamplesKey).not.toBe(ws2ExamplesKey);
    expect(ws1CustomKey).not.toBe(ws2ExamplesKey);

    // A second manager pointing at the same workspace through a symlink shares the same suite lock
    // and enforces mutual exclusion across direct and symlinked operations.
    const symlinkParent = await mkdtemp(path.join(os.tmpdir(), 'leetx-symlink-'));
    tempDirs.push(symlinkParent);
    const symlinkRoot = path.join(symlinkParent, 'ws1-link');
    await symlink(ws1.root, symlinkRoot);

    const symlinkStorage = new JsonStorageBackend(symlinkRoot);
    const symlinkProblems = new ProblemManager(symlinkRoot, symlinkStorage);
    const symlinkTests = new TestCaseManager(symlinkStorage, symlinkProblems);

    const directWriteStarted = createDeferred<void>();
    const directWriteGate = createDeferred<void>();
    const symlinkResolvedProblem = createDeferred<void>();
    const symlinkEnteredLock = createDeferred<void>();
    const symlinkCriticalEntry = createDeferred<void>();
    const phaseBKeys: string[] = [];
    let symlinkReadCount = 0;
    let symlinkWriteCount = 0;

    const origSymlinkResolveProblem = symlinkProblems.resolveProblemOrActive.bind(symlinkProblems);
    const origSymlinkRead = symlinkStorage.readTestCases.bind(symlinkStorage);
    const origSymlinkWrite = symlinkStorage.writeTestCases.bind(symlinkStorage);

    const directWriteSpy = vi
      .spyOn(ws1.storage, 'writeTestCases')
      .mockImplementation(async (testsDir, kind, suite) => {
        if (kind === 'custom') {
          directWriteStarted.resolve();
          await directWriteGate.promise;
        }
        await origWriteWs1(testsDir, kind, suite);
      });

    const symlinkResolveSpy = vi
      .spyOn(symlinkProblems, 'resolveProblemOrActive')
      .mockImplementation(async (identifier) => {
        const result = await origSymlinkResolveProblem(identifier);
        symlinkResolvedProblem.resolve();
        return result;
      });

    const phaseBLockSpy = vi
      .spyOn(atomicFs, 'withInProcessLock')
      .mockImplementation(async (key, fn) => {
        phaseBKeys.push(key);
        if (phaseBKeys.length === 2) {
          symlinkEnteredLock.resolve();
        }
        return origWithLock(key, fn);
      });

    const symlinkReadSpy = vi
      .spyOn(symlinkStorage, 'readTestCases')
      .mockImplementation(async (testsDir, kind) => {
        symlinkReadCount += 1;
        symlinkCriticalEntry.resolve();
        return origSymlinkRead(testsDir, kind);
      });

    const symlinkWriteSpy = vi
      .spyOn(symlinkStorage, 'writeTestCases')
      .mockImplementation(async (testsDir, kind, suite) => {
        symlinkWriteCount += 1;
        symlinkCriticalEntry.resolve();
        await origSymlinkWrite(testsDir, kind, suite);
      });

    const directPromise = ws1.tests.addTestCase({
      problemIdentifier: 1,
      argsJson: JSON.stringify([[7, 8], 15]),
      expectedJson: JSON.stringify([0, 1]),
      suite: 'custom',
    });
    let symlinkPromise: ReturnType<typeof symlinkTests.addTestCase> | undefined;

    try {
      await directWriteStarted.promise;

      symlinkPromise = symlinkTests.addTestCase({
        problemIdentifier: 1,
        argsJson: JSON.stringify([[9, 10], 19]),
        expectedJson: JSON.stringify([0, 1]),
        suite: 'custom',
      });

      await symlinkResolvedProblem.promise;
      await Promise.race([symlinkEnteredLock.promise, symlinkCriticalEntry.promise]);

      // Symlink manager reached the lock with the exact same key and could not read or write while blocked.
      expect(phaseBKeys).toHaveLength(2);
      expect(phaseBKeys[1]).toBe(phaseBKeys[0]);
      expect(phaseBKeys[0]).toBe(ws1CustomKey);
      expect(symlinkReadCount).toBe(0);
      expect(symlinkWriteCount).toBe(0);
    } finally {
      directWriteGate.resolve();
      await Promise.allSettled(
        symlinkPromise ? [directPromise, symlinkPromise] : [directPromise],
      );
      directWriteSpy.mockRestore();
      symlinkResolveSpy.mockRestore();
      phaseBLockSpy.mockRestore();
      symlinkReadSpy.mockRestore();
      symlinkWriteSpy.mockRestore();
    }

    const [directNext, symlinkNext] = await Promise.all([directPromise, symlinkPromise]);
    expect(directNext.testCase.id).toBe('cu-2');
    expect(symlinkNext.testCase.id).toBe('cu-3');
    expect(symlinkReadCount).toBe(1);
    expect(symlinkWriteCount).toBe(1);

    const listedCustom = await ws1.tests.listTestCases(1, 'custom');
    expect(listedCustom.custom.map((c) => c.id)).toEqual(['cu-1', 'cu-2', 'cu-3']);
  });
});
