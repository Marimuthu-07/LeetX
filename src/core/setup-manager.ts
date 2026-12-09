import { createHash } from 'node:crypto';
import { readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  EXAMPLES_TEST_FILE_NAME,
  PROBLEM_FILE_NAME,
} from '../config/defaults.js';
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
  getStatePath,
  resolveProblemSubdirs,
  validateProblemSlugInput,
} from '../utils/paths.js';
import {
  ConflictError,
  SetupRollbackError,
  StaleSetupPlanError,
  type RollbackFailure,
} from './errors.js';
import type { ProblemManager } from './problem-manager.js';
import type { TestCaseManager } from './test-case-manager.js';

export interface ExistingProblemSummary {
  readonly problemDir: string;
  readonly metadata: ProblemMetadata;
  readonly existingExampleCount: number;
  readonly metadataFingerprint?: string | undefined;
  readonly examplesFingerprint?: string | undefined;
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

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? 'null' : canonicalJsonStringify(item),
    );
    return `[${items.join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries: string[] = [];
  for (const key of keys) {
    const prop = record[key];
    if (prop !== undefined) {
      entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(prop)}`);
    }
  }
  return `{${entries.join(',')}}`;
}

/**
 * Produces a deterministic SHA-256 fingerprint of validated ProblemMetadata,
 * independent of object identity, property insertion order, or explicit `undefined` fields.
 */
export function computeProblemMetadataFingerprint(metadata: ProblemMetadata): string {
  const normalized = ProblemMetadataSchema.parse(metadata);
  const canonical = canonicalJsonStringify(normalized);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Produces a deterministic SHA-256 fingerprint of a validated TestSuiteFile,
 * independent of object key insertion order or omitted vs `undefined` optional fields,
 * while keeping test-case array ordering significant.
 */
export function computeExamplesFingerprint(suite: TestSuiteFile): string {
  const normalized = TestSuiteFileSchema.parse(suite);
  const canonical = canonicalJsonStringify(normalized);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// Per-workspace in-process mutex map (protects concurrent async operations within one Node.js process;
// does not serialize across separate OS processes, where stale-plan checks detect external writes).
const workspaceLocks = new Map<string, Promise<void>>();

async function resolveWorkspaceLockKey(workspaceRoot: string): Promise<string> {
  const resolved = path.resolve(workspaceRoot);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function withWorkspaceLock<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = await resolveWorkspaceLockKey(workspaceRoot);
  const previous = workspaceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  workspaceLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (workspaceLocks.get(key) === tail) {
      workspaceLocks.delete(key);
    }
  }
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
  private readonly removeDir: (dirPath: string) => Promise<void>;

  constructor(deps: {
    readonly workspaceRoot: string;
    readonly storage: StorageBackend;
    readonly problemManager: ProblemManager;
    readonly testCaseManager: TestCaseManager;
    readonly removeDir?: ((dirPath: string) => Promise<void>) | undefined;
  }) {
    this.workspaceRoot = path.resolve(deps.workspaceRoot);
    this.storage = deps.storage;
    this.problemManager = deps.problemManager;
    this.testCaseManager = deps.testCaseManager;
    this.removeDir = deps.removeDir ?? ((dirPath) => rm(dirPath, { recursive: true, force: true }));
  }

  async previewSetup(input: ParseSetupPasteInput): Promise<SetupPlan> {
    return withWorkspaceLock(this.workspaceRoot, async () => {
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
            metadataFingerprint: computeProblemMetadataFingerprint(match.metadata),
            examplesFingerprint: computeExamplesFingerprint(examples),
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
    });
  }

  async applySetup(plan: SetupPlan, options: ApplySetupOptions = {}): Promise<SetupApplyResult> {
    return withWorkspaceLock(this.workspaceRoot, async () => {
      const config = await this.storage.readConfig();
      const finalMode = options.comparisonMode ?? plan.parsed.comparisonMode;

      if (plan.existingProblem) {
        const existing = plan.existingProblem;
        if (!options.confirmExistingProblem) {
          throw new ConflictError(
            `Problem #${existing.metadata.id} already exists at "${existing.problemDir}". Explicit confirmation is required to update it.`,
          );
        }

        const metadataPath = path.join(existing.problemDir, PROBLEM_FILE_NAME);
        if (!(await pathExists(metadataPath))) {
          throw new StaleSetupPlanError(
            `Setup plan for problem #${existing.metadata.id} is stale: problem metadata at "${metadataPath}" no longer exists. Run "leetx setup ${existing.metadata.id}" again to preview.`,
          );
        }

        const currentProblem = await this.storage.readProblem(existing.problemDir);
        const expectedFingerprint =
          existing.metadataFingerprint ?? computeProblemMetadataFingerprint(existing.metadata);
        const currentFingerprint = computeProblemMetadataFingerprint(currentProblem);
        if (currentFingerprint !== expectedFingerprint) {
          throw new StaleSetupPlanError(
            `Setup plan for problem #${existing.metadata.id} is stale because problem metadata changed after preview. Preview the setup again before applying.`,
          );
        }

        const subdirs = resolveProblemSubdirs(existing.problemDir, config.directories);
        const prevExamples = await this.storage.readTestCases(subdirs.testsDir, 'examples');
        if (!existing.examplesFingerprint) {
          throw new StaleSetupPlanError(
            `Setup plan for problem #${currentProblem.id} is stale or incomplete: missing example-content fingerprint. Preview the setup again before applying.`,
          );
        }
        if (prevExamples.cases.length !== existing.existingExampleCount) {
          throw new StaleSetupPlanError(
            `Setup plan for problem #${currentProblem.id} is stale because example test cases changed after preview (expected ${existing.existingExampleCount}, found ${prevExamples.cases.length}). Preview the setup again before applying.`,
          );
        }
        const currentExamplesFingerprint = computeExamplesFingerprint(prevExamples);
        if (currentExamplesFingerprint !== existing.examplesFingerprint) {
          throw new StaleSetupPlanError(
            `Setup plan for problem #${currentProblem.id} is stale because example test case contents changed after preview. Preview the setup again before applying.`,
          );
        }

        if (currentProblem.signature !== undefined && !options.confirmSignatureOverwrite) {
          throw new ConflictError(
            `Problem #${currentProblem.id} already has signature "${currentProblem.signature.methodName}". Explicit confirmation is required to overwrite it.`,
          );
        }

        if (
          options.replaceExamples &&
          prevExamples.cases.length > 0 &&
          !options.confirmReplaceExamples
        ) {
          throw new ConflictError(
            `Problem #${currentProblem.id} already has ${prevExamples.cases.length} example test case(s). Explicit confirmation is required with --replace-examples.`,
          );
        }

        const prevProblem = currentProblem;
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

        let wroteProblem = false;
        let wroteExamples = false;
        let wroteState = false;

        try {
          wroteProblem = true;
          await this.storage.writeProblem(existing.problemDir, updatedProblem);
          if (nextSuite) {
            wroteExamples = true;
            await this.storage.writeTestCases(subdirs.testsDir, 'examples', nextSuite);
          }
          wroteState = true;
          await this.storage.writeState({
            ...prevState,
            activeProblemId: updatedProblem.id,
            activeApproach: updatedProblem.activeApproach,
            updatedAt: now,
          });
        } catch (error) {
          const rollbackFailures: RollbackFailure[] = [];

          if (wroteState) {
            try {
              await this.storage.writeState(prevState);
            } catch (rollbackError) {
              rollbackFailures.push({
                step: 'restore workspace state',
                resource: getStatePath(this.workspaceRoot),
                error: rollbackError,
              });
            }
          }

          if (wroteExamples && nextSuite) {
            try {
              await this.storage.writeTestCases(subdirs.testsDir, 'examples', prevExamples);
            } catch (rollbackError) {
              rollbackFailures.push({
                step: 'restore example test cases',
                resource: path.join(subdirs.testsDir, EXAMPLES_TEST_FILE_NAME),
                error: rollbackError,
              });
            }
          }

          if (wroteProblem) {
            try {
              await this.storage.writeProblem(existing.problemDir, prevProblem);
            } catch (rollbackError) {
              rollbackFailures.push({
                step: 'restore problem metadata',
                resource: path.join(existing.problemDir, PROBLEM_FILE_NAME),
                error: rollbackError,
              });
            }
          }

          if (rollbackFailures.length > 0) {
            throw new SetupRollbackError({
              originalError: error,
              rollbackFailures,
            });
          }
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

      const problemsRoot = getProblemsRootDir(this.workspaceRoot, config);
      const currentProblems = await this.storage.listProblems(problemsRoot);
      const existingNow = currentProblems.find((p) => p.metadata.id === plan.parsed.problemId);
      if (existingNow) {
        throw new StaleSetupPlanError(
          `Setup plan for problem #${plan.parsed.problemId} is stale because problem #${plan.parsed.problemId} now exists at "${existingNow.problemDir}". Preview the setup again before applying.`,
        );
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

      if (!picked.created) {
        const staleError = new StaleSetupPlanError(
          `Setup plan for problem #${plan.parsed.problemId} is stale because problem #${plan.parsed.problemId} now exists at "${picked.problemDir}". Preview the setup again before applying.`,
        );
        try {
          await this.storage.writeState(prevState);
        } catch (rollbackError) {
          throw new SetupRollbackError({
            originalError: staleError,
            rollbackFailures: [
              {
                step: 'restore workspace state',
                resource: getStatePath(this.workspaceRoot),
                error: rollbackError,
              },
            ],
          });
        }
        throw staleError;
      }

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
        const rollbackFailures: RollbackFailure[] = [];

        try {
          await this.storage.writeState(prevState);
        } catch (rollbackError) {
          rollbackFailures.push({
            step: 'restore workspace state',
            resource: getStatePath(this.workspaceRoot),
            error: rollbackError,
          });
        }

        try {
          await this.removeDir(picked.problemDir);
        } catch (rollbackError) {
          rollbackFailures.push({
            step: 'remove created problem directory',
            resource: picked.problemDir,
            error: rollbackError,
          });
        }

        if (rollbackFailures.length > 0) {
          throw new SetupRollbackError({
            originalError: error,
            rollbackFailures,
          });
        }
        throw error;
      }
    });
  }
}
