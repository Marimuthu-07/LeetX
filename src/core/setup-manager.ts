import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { CURRENT_SCHEMA_VERSION } from '../config/defaults.js';
import {
  ProblemMetadataSchema,
  TestCaseSchema,
  TestSuiteFileSchema,
  type ComparisonMode,
  type ProblemMetadata,
  type TestCaseInput,
  type TestSuiteFile,
} from '../config/schema.js';
import {
  parseSetupPaste,
  type ParsedSetupProblem,
  type ParseSetupPasteInput,
} from '../providers/paste-parser.js';
import { pathExists } from '../storage/atomic-fs.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import {
  formatValidatedProblemDirName,
  getProblemsRootDir,
  resolveProblemSubdirs,
  validateProblemSlugInput,
} from '../utils/paths.js';
import { ConflictError } from './errors.js';
import type { ProblemManager } from './problem-manager.js';
import type { TestCaseManager } from './test-case-manager.js';

export interface ExistingProblemSummary {
  readonly problemDir: string;
  readonly metadata: ProblemMetadata;
  readonly existingExampleCount: number;
}

export interface SetupPlan {
  readonly parsed: ParsedSetupProblem;
  readonly existingProblem?: ExistingProblemSummary | undefined;
}

export interface ApplySetupOptions {
  readonly comparisonMode?: ComparisonMode | undefined;
  readonly confirmExistingProblem?: boolean | undefined;
  readonly confirmSignatureOverwrite?: boolean | undefined;
  readonly replaceExamples?: boolean | undefined;
  readonly confirmReplaceExamples?: boolean | undefined;
}

export interface SetupApplyResult {
  readonly created: boolean;
  readonly problemDir: string;
  readonly metadata: ProblemMetadata;
  readonly comparisonMode: ComparisonMode;
  readonly examplesAction: 'created' | 'kept' | 'replaced';
  readonly addedExamplesCount: number;
  readonly keptExistingExamplesCount: number;
  readonly filesCreated: readonly string[];
}

function getMaxExampleSequence(cases: readonly TestCaseInput[]): number {
  let maxNum = 0;
  for (const testCase of cases) {
    const match = /^ex-(\d+)$/.exec(testCase.id);
    if (match?.[1]) {
      const num = Number(match[1]);
      if (Number.isInteger(num) && num > maxNum) {
        maxNum = num;
      }
    }
  }
  return maxNum;
}

export class SetupManager {
  private readonly workspaceRoot: string;
  private readonly storage: StorageBackend;
  private readonly problemManager: ProblemManager;
  private readonly testCaseManager: TestCaseManager;

  constructor(deps: {
    readonly workspaceRoot: string;
    readonly storage: StorageBackend;
    readonly problemManager: ProblemManager;
    readonly testCaseManager: TestCaseManager;
  }) {
    this.workspaceRoot = path.resolve(deps.workspaceRoot);
    this.storage = deps.storage;
    this.problemManager = deps.problemManager;
    this.testCaseManager = deps.testCaseManager;
  }

  async previewSetup(input: ParseSetupPasteInput): Promise<SetupPlan> {
    const config = await this.storage.readConfig();
    const parsed = parseSetupPaste(input);

    const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
    const existingList = await this.storage.listProblems(problemsRoot);
    const match = existingList.find((p) => p.metadata.id === parsed.problemId);

    if (match) {
      const subdirs = resolveProblemSubdirs(match.problemDir, config.directories);
      const examples = await this.storage.readTestCases(subdirs.testsDir, 'examples');
      return {
        parsed,
        existingProblem: {
          problemDir: match.problemDir,
          metadata: match.metadata,
          existingExampleCount: examples.cases.length,
        },
      };
    }

    // Check for colliding unrecognized directories with the same padded ID prefix upfront.
    const { slug } = validateProblemSlugInput({ id: parsed.problemId, title: parsed.title });
    const dirName = formatValidatedProblemDirName(
      parsed.problemId,
      slug,
      config.problemIdPadWidth,
    );
    const paddedPrefix = `${String(parsed.problemId).padStart(config.problemIdPadWidth, '0')}-`;
    if (await pathExists(problemsRoot)) {
      const entries = await readdir(problemsRoot, { withFileTypes: true });
      const collidingEntry = entries.find(
        (entry) => entry.name === dirName || entry.name.startsWith(paddedPrefix),
      );
      if (collidingEntry) {
        throw new ConflictError(
          `Problem directory "${path.join(problemsRoot, collidingEntry.name)}" already exists on disk (possibly malformed or missing problem.json). Refusing to overwrite or reuse it.`,
        );
      }
    }

    return { parsed };
  }

  async applySetup(plan: SetupPlan, options: ApplySetupOptions = {}): Promise<SetupApplyResult> {
    const config = await this.storage.readConfig();
    const finalMode = options.comparisonMode ?? plan.parsed.comparisonMode;

    if (plan.existingProblem) {
      const existing = plan.existingProblem;
      if (!options.confirmExistingProblem) {
        throw new ConflictError(
          `Problem #${existing.metadata.id} already exists at "${existing.problemDir}". Explicit confirmation is required to update it.`,
        );
      }
      if (existing.metadata.signature !== undefined && !options.confirmSignatureOverwrite) {
        throw new ConflictError(
          `Problem #${existing.metadata.id} already has signature "${existing.metadata.signature.methodName}". Explicit confirmation is required to overwrite it.`,
        );
      }
      if (
        options.replaceExamples &&
        existing.existingExampleCount > 0 &&
        !options.confirmReplaceExamples
      ) {
        throw new ConflictError(
          `Problem #${existing.metadata.id} already has ${existing.existingExampleCount} example test case(s). Explicit confirmation is required with --replace-examples.`,
        );
      }

      const subdirs = resolveProblemSubdirs(existing.problemDir, config.directories);
      const prevProblem = existing.metadata;
      const prevExamples = await this.storage.readTestCases(subdirs.testsDir, 'examples');
      const prevState = await this.storage.readState();
      const now = new Date().toISOString();

      const updatedProblem = ProblemMetadataSchema.parse({
        ...prevProblem,
        title: plan.parsed.title,
        difficulty: plan.parsed.difficulty,
        tags: plan.parsed.tags.length > 0 ? [...plan.parsed.tags] : prevProblem.tags,
        constraints:
          plan.parsed.constraints.length > 0
            ? [...plan.parsed.constraints]
            : prevProblem.constraints,
        signature: plan.parsed.signature,
        updatedAt: now,
      });

      const shouldWriteExamples =
        prevExamples.cases.length === 0 || Boolean(options.replaceExamples);
      const examplesAction: 'created' | 'kept' | 'replaced' =
        prevExamples.cases.length === 0
          ? 'created'
          : options.replaceExamples
            ? 'replaced'
            : 'kept';

      let nextSuite: TestSuiteFile | undefined;
      if (shouldWriteExamples) {
        const highWaterMark = Math.max(
          prevExamples.lastCaseNumber ?? 0,
          getMaxExampleSequence(prevExamples.cases),
        );
        const builtCases = plan.parsed.examples.map((ex, idx) =>
          TestCaseSchema.parse({
            id: `ex-${highWaterMark + idx + 1}`,
            name: ex.name,
            args: [...ex.args],
            expected: ex.expected,
            comparisonMode: finalMode,
          }),
        );
        nextSuite = TestSuiteFileSchema.parse({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          lastCaseNumber: highWaterMark + builtCases.length,
          cases: builtCases,
        });
      }

      try {
        await this.storage.writeProblem(existing.problemDir, updatedProblem);
        if (nextSuite) {
          await this.storage.writeTestCases(subdirs.testsDir, 'examples', nextSuite);
        }
        await this.storage.writeState({
          ...prevState,
          activeProblemId: updatedProblem.id,
          activeApproach: updatedProblem.activeApproach,
          updatedAt: now,
        });
      } catch (error) {
        await this.storage.writeState(prevState).catch(() => {});
        if (nextSuite) {
          await this.storage.writeTestCases(subdirs.testsDir, 'examples', prevExamples).catch(() => {});
        }
        await this.storage.writeProblem(existing.problemDir, prevProblem).catch(() => {});
        throw error;
      }

      return {
        created: false,
        problemDir: existing.problemDir,
        metadata: updatedProblem,
        comparisonMode: finalMode,
        examplesAction,
        addedExamplesCount: nextSuite ? nextSuite.cases.length : 0,
        keptExistingExamplesCount: nextSuite ? 0 : prevExamples.cases.length,
        filesCreated: [],
      };
    }

    const prevState = await this.storage.readState();
    const picked = await this.problemManager.pickProblem({
      id: plan.parsed.problemId,
      title: plan.parsed.title,
      difficulty: plan.parsed.difficulty,
      tags: plan.parsed.tags,
      constraints: plan.parsed.constraints,
      description: plan.parsed.description || undefined,
    });

    try {
      const sigParams = plan.parsed.signature.params
        .map((p) => `${p.name}:${p.type}`)
        .join(',');
      const sigResult = await this.testCaseManager.setProblemSignature({
        problemIdentifier: picked.metadata.id,
        kind: 'function',
        className: 'Solution',
        methodName: plan.parsed.signature.methodName,
        params: sigParams,
        returnType: plan.parsed.signature.returnType,
        mutates: plan.parsed.signature.mutates,
        overwrite: false,
      });

      for (const ex of plan.parsed.examples) {
        await this.testCaseManager.addTestCase({
          problemIdentifier: picked.metadata.id,
          argsJson: JSON.stringify(ex.args),
          expectedJson: JSON.stringify(ex.expected),
          name: ex.name,
          suite: 'examples',
          mode: finalMode,
        });
      }

      return {
        created: true,
        problemDir: picked.problemDir,
        metadata: sigResult.problem,
        comparisonMode: finalMode,
        examplesAction: 'created',
        addedExamplesCount: plan.parsed.examples.length,
        keptExistingExamplesCount: 0,
        filesCreated: picked.filesCreated,
      };
    } catch (error) {
      await this.storage.writeState(prevState).catch(() => {});
      await rm(picked.problemDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
}
