import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  CUSTOM_TEST_FILE_NAME,
  EXAMPLES_TEST_FILE_NAME,
} from '../config/defaults.js';
import {
  ComparisonModeSchema,
  ProblemMetadataSchema,
  ProblemSignatureSchema,
  TestCaseSchema,
  TestSuiteFileSchema,
  type ComparisonMode,
  type ProblemMetadata,
  type ProblemSignature,
  type TestCaseInput,
} from '../config/schema.js';
import { resolveRealLockKey, withInProcessLock } from '../storage/atomic-fs.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import { resolveProblemSubdirs } from '../utils/paths.js';
import {
  ConfigValidationError,
  ConflictError,
  TestCaseNotFoundError,
} from './errors.js';
import type { ProblemManager } from './problem-manager.js';
import {
  isMutableSignatureType,
  parseSignatureParams,
  validateMethodName,
  validateSignatureMutates,
  validateTypeExpression,
  validateValueForSignatureType,
} from './signature-parser.js';

export type TestSuiteKind = 'examples' | 'custom';

export interface SetSignatureInput {
  readonly problemIdentifier?: number | string | undefined;
  readonly kind?: 'function' | 'design' | undefined;
  readonly className?: string | undefined;
  readonly methodName: string;
  readonly params: string;
  readonly returnType: string;
  readonly mutates?: string | undefined;
  readonly overwrite?: boolean | undefined;
}

export interface SetSignatureResult {
  readonly problem: ProblemMetadata;
  readonly signature: ProblemSignature;
  readonly overwritten: boolean;
}

export interface AddTestCaseInput {
  readonly problemIdentifier?: number | string | undefined;
  readonly argsJson: string;
  readonly expectedJson: string;
  readonly name?: string | undefined;
  readonly suite?: TestSuiteKind | undefined;
  readonly mode?: ComparisonMode | undefined;
}

export interface AddTestCaseResult {
  readonly problem: ProblemMetadata;
  readonly suiteKind: TestSuiteKind;
  readonly testCase: TestCaseInput;
  readonly warning?: string | undefined;
}

export interface ListTestCasesResult {
  readonly problem: ProblemMetadata;
  readonly examples: readonly TestCaseInput[];
  readonly custom: readonly TestCaseInput[];
}

export interface RemoveTestCaseResult {
  readonly problem: ProblemMetadata;
  readonly suiteKind: TestSuiteKind;
  readonly removedCase: TestCaseInput;
}

const SUITE_PREFIX: Record<TestSuiteKind, string> = {
  examples: 'ex',
  custom: 'cu',
};

const SUITE_FILE_NAME: Record<TestSuiteKind, string> = {
  examples: EXAMPLES_TEST_FILE_NAME,
  custom: CUSTOM_TEST_FILE_NAME,
};

function parseJsonWithContext(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigValidationError(
      `Invalid JSON for ${label}: ${detail}. Received: ${raw}`,
      error,
    );
  }
}

function getMaxSequenceNumber(cases: readonly TestCaseInput[], prefix: string): number {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  let maxNum = 0;
  for (const testCase of cases) {
    const match = pattern.exec(testCase.id);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed > maxNum) {
        maxNum = parsed;
      }
    }
  }
  return maxNum;
}

export class TestCaseManager {
  private readonly storage: StorageBackend;
  private readonly problemManager: ProblemManager;

  constructor(storage: StorageBackend, problemManager: ProblemManager) {
    this.storage = storage;
    this.problemManager = problemManager;
  }

  private async resolveSuiteLockKey(testsDir: string, suiteKind: TestSuiteKind): Promise<string> {
    const realTestsDir = await resolveRealLockKey(testsDir);
    const suiteFilePath = await resolveRealLockKey(
      path.join(realTestsDir, SUITE_FILE_NAME[suiteKind]),
    );
    return `test-suite:${suiteFilePath}`;
  }

  async setProblemSignature(input: SetSignatureInput): Promise<SetSignatureResult> {
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblemOrActive(
      input.problemIdentifier,
    );

    const hadExisting = problem.signature !== undefined;
    if (hadExisting && input.overwrite !== true) {
      throw new ConflictError(
        `Problem #${problem.id} already has a signature (${problem.signature?.methodName}). Explicit confirmation is required to overwrite it.`,
      );
    }

    const methodName = validateMethodName(input.methodName);
    const params = parseSignatureParams(input.params);
    const returnType = validateTypeExpression(input.returnType, 'return type');
    const className = input.className?.trim() || 'Solution';

    const mutates = validateSignatureMutates(returnType, params, input.mutates);

    const signature = ProblemSignatureSchema.parse({
      kind: input.kind ?? 'function',
      className,
      methodName,
      params,
      returnType,
      mutates,
    });

    const updatedProblem = ProblemMetadataSchema.parse({
      ...problem,
      signature,
      updatedAt: new Date().toISOString(),
    });

    await this.storage.writeProblem(problemDir, updatedProblem);

    return {
      problem: updatedProblem,
      signature,
      overwritten: hadExisting,
    };
  }

  async addTestCase(input: AddTestCaseInput): Promise<AddTestCaseResult> {
    const config = await this.storage.readConfig();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblemOrActive(
      input.problemIdentifier,
    );

    const parsedArgs = parseJsonWithContext(input.argsJson, '--args');
    if (!Array.isArray(parsedArgs)) {
      throw new ConfigValidationError(
        `Invalid --args value: expected a JSON array, received: ${input.argsJson}`,
      );
    }

    const parsedExpected = parseJsonWithContext(input.expectedJson, '--expected');

    const modeCheck = ComparisonModeSchema.safeParse(input.mode ?? 'exact');
    if (!modeCheck.success) {
      throw new ConfigValidationError(
        `Invalid comparison mode "${input.mode}". Expected one of: exact, unordered_array, float_tolerance, custom_json.`,
      );
    }

    let warning: string | undefined;
    if (problem.signature) {
      const signature = problem.signature;
      if (parsedArgs.length !== signature.params.length) {
        const expectedParams = signature.params
          .map((p) => `${p.name}:${p.type}`)
          .join(', ');
        throw new ConfigValidationError(
          `Argument count mismatch for #${problem.id} ${signature.methodName}(${expectedParams}): expected ${signature.params.length} argument(s), got ${parsedArgs.length}.`,
        );
      }

      if (signature.kind === 'function') {
        for (let i = 0; i < signature.params.length; i += 1) {
          const param = signature.params[i]!;
          validateValueForSignatureType(
            parsedArgs[i],
            param.type,
            `argument "${param.name}" (${param.type})`,
          );
        }

        if (signature.returnType === 'void') {
          const mutatedParam =
            signature.mutates !== undefined
              ? signature.params.find((p) => p.name === signature.mutates)
              : signature.params.find((p) => isMutableSignatureType(p.type));
          if (mutatedParam) {
            validateValueForSignatureType(
              parsedExpected,
              mutatedParam.type,
              `expected value (mutated "${mutatedParam.name}": ${mutatedParam.type})`,
            );
          }
        } else {
          validateValueForSignatureType(
            parsedExpected,
            signature.returnType,
            `expected value (${signature.returnType})`,
          );
        }
      }
    } else {
      warning = `Problem #${problem.id} has no signature set; argument count and types were not validated. Run "leetx signature set ${problem.id} ..." to configure it.`;
    }

    const suiteKind: TestSuiteKind = input.suite ?? 'examples';
    const prefix = SUITE_PREFIX[suiteKind];
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const lockKey = await this.resolveSuiteLockKey(subdirs.testsDir, suiteKind);

    return withInProcessLock(lockKey, async () => {
      const suiteFile = await this.storage.readTestCases(subdirs.testsDir, suiteKind);

      const highWaterMark = Math.max(
        suiteFile.lastCaseNumber ?? 0,
        getMaxSequenceNumber(suiteFile.cases, prefix),
      );
      const nextNumber = highWaterMark + 1;
      const nextId = `${prefix}-${nextNumber}`;

      if (suiteFile.cases.some((c) => c.id === nextId)) {
        throw new ConflictError(`Duplicate test case ID "${nextId}" in ${suiteKind} suite.`);
      }

      const cleanName = input.name?.trim();
      const newCase = TestCaseSchema.parse({
        id: nextId,
        name: cleanName ? cleanName : undefined,
        args: parsedArgs,
        expected: parsedExpected,
        comparisonMode: modeCheck.data,
      });

      const updatedSuite = TestSuiteFileSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        lastCaseNumber: nextNumber,
        cases: [...suiteFile.cases, newCase],
      });

      await this.storage.writeTestCases(subdirs.testsDir, suiteKind, updatedSuite);

      return {
        problem,
        suiteKind,
        testCase: newCase,
        warning,
      };
    });
  }

  async listTestCases(
    problemIdentifier?: number | string,
    suiteFilter: TestSuiteKind | 'all' = 'all',
  ): Promise<ListTestCasesResult> {
    const config = await this.storage.readConfig();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblemOrActive(
      problemIdentifier,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);

    const examples =
      suiteFilter === 'custom'
        ? []
        : (await this.storage.readTestCases(subdirs.testsDir, 'examples')).cases;
    const custom =
      suiteFilter === 'examples'
        ? []
        : (await this.storage.readTestCases(subdirs.testsDir, 'custom')).cases;

    return {
      problem,
      examples,
      custom,
    };
  }

  async findTestCaseLocation(
    problemIdentifier: number | string | undefined,
    caseId: string,
    suiteHint?: TestSuiteKind,
  ): Promise<{
    readonly problemDir: string;
    readonly problem: ProblemMetadata;
    readonly suiteKind: TestSuiteKind;
    readonly testCase: TestCaseInput;
  }> {
    const config = await this.storage.readConfig();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblemOrActive(
      problemIdentifier,
    );
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const suitesToCheck: readonly TestSuiteKind[] = suiteHint
      ? [suiteHint]
      : ['examples', 'custom'];

    for (const suiteKind of suitesToCheck) {
      const suite = await this.storage.readTestCases(subdirs.testsDir, suiteKind);
      const found = suite.cases.find((c) => c.id === caseId);
      if (found) {
        return { problemDir, problem, suiteKind, testCase: found };
      }
    }

    throw new TestCaseNotFoundError(problem.id, caseId);
  }

  async removeTestCase(input: {
    readonly problemIdentifier?: number | string | undefined;
    readonly caseId: string;
    readonly suite?: TestSuiteKind | undefined;
  }): Promise<RemoveTestCaseResult> {
    const config = await this.storage.readConfig();
    const located = await this.findTestCaseLocation(
      input.problemIdentifier,
      input.caseId,
      input.suite,
    );
    const subdirs = resolveProblemSubdirs(located.problemDir, config.directories);
    const lockKey = await this.resolveSuiteLockKey(subdirs.testsDir, located.suiteKind);

    return withInProcessLock(lockKey, async () => {
      const suiteFile = await this.storage.readTestCases(subdirs.testsDir, located.suiteKind);
      const prefix = SUITE_PREFIX[located.suiteKind];

      // Preserve monotonic high-water mark so removed IDs are never reused.
      const preservedHighWater = Math.max(
        suiteFile.lastCaseNumber ?? 0,
        getMaxSequenceNumber(suiteFile.cases, prefix),
      );

      const removedCase = suiteFile.cases.find((c) => c.id === input.caseId);
      if (!removedCase) {
        throw new TestCaseNotFoundError(located.problem.id, input.caseId);
      }
      const remainingCases = suiteFile.cases.filter((c) => c.id !== input.caseId);

      const updatedSuite = TestSuiteFileSchema.parse({
        schemaVersion: CURRENT_SCHEMA_VERSION,
        lastCaseNumber: preservedHighWater,
        cases: remainingCases,
      });

      await this.storage.writeTestCases(subdirs.testsDir, located.suiteKind, updatedSuite);

      return {
        problem: located.problem,
        suiteKind: located.suiteKind,
        removedCase,
      };
    });
  }
}
