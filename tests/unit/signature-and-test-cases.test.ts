import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

afterEach(async () => {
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
});
