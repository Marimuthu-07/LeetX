import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CURRENT_SCHEMA_VERSION } from '../config/defaults.js';
import {
  ApproachMetadataSchema,
  type TestCaseInput,
} from '../config/schema.js';
import type { ApproachManager } from '../core/approach-manager.js';
import {
  ApproachNotFoundError,
  ConflictError,
  LeetxError,
  UnsupportedLanguageError,
} from '../core/errors.js';
import type { ProblemManager } from '../core/problem-manager.js';
import type { TestCaseManager } from '../core/test-case-manager.js';
import {
  classifyJavacErrorOrigin,
  JAVA_HARNESS_CLASS_NAME,
  JAVA_JVM_FLAGS,
  validateJavaLongPrecision,
  validateJavaSignature,
  validateJavaSource,
} from '../languages/adapters/java.js';
import { resolveLanguageDescriptor } from '../languages/catalog.js';
import type { LanguageRegistry } from '../languages/registry.js';
import type { StorageBackend } from '../storage/storage.interface.js';
import { resolveProblemSubdirs, validateApproachName } from '../utils/paths.js';
import { resolveExecutable } from '../utils/process.js';
import { compareValues, normalizeHarnessValue } from './comparator.js';
import { ExecutionEngine } from './engine.js';
import type {
  TestCaseResult,
  TestRunOptions,
  TestRunner,
  TestSuiteResult,
} from './runner.interface.js';

export interface RunTestsRequest {
  readonly problemIdentifier?: number | string | undefined;
  readonly approachName?: string | undefined;
  readonly language?: string | undefined;
  readonly suiteKind?: 'examples' | 'custom' | 'all' | undefined;
  readonly timeoutMs?: number | undefined;
  readonly keepTempOnFailure?: boolean | undefined;
  readonly onWarning?: ((message: string) => void) | undefined;
}

export interface RunMatrixRequest {
  readonly problemIdentifier?: number | string | undefined;
  readonly approachName?: string | undefined;
  readonly language?: string | undefined;
  readonly allApproaches?: boolean | undefined;
  readonly allLangs?: boolean | undefined;
  readonly suiteKind?: 'examples' | 'custom' | 'all' | undefined;
  readonly timeoutMs?: number | undefined;
  readonly keepTempOnFailure?: boolean | undefined;
  readonly onWarning?: ((message: string) => void) | undefined;
}

export type MatrixEntryStatus = 'passing' | 'failing' | 'error' | 'skipped';

export interface TestMatrixEntry {
  readonly approachName: string;
  readonly languageId: string;
  readonly status: MatrixEntryStatus;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly durationMs: number;
  readonly reason?: string | undefined;
  readonly suiteResult?: TestSuiteResult | undefined;
}

export interface TestMatrixResult {
  readonly problemId: number;
  readonly suiteKind: 'examples' | 'custom' | 'all';
  readonly entries: readonly TestMatrixEntry[];
  readonly hasFailures: boolean;
}

interface HarnessResultPayload {
  readonly caseId: string;
  readonly ok: boolean;
  readonly durationMs?: number;
  readonly userStdout?: string;
  readonly actual?: unknown;
  readonly errorKind?: 'compile' | 'runtime';
  readonly errorMessage?: string;
}

export class LeetxTestRunner implements TestRunner {
  private readonly storage: StorageBackend;
  private readonly problemManager: ProblemManager;
  private readonly approachManager: ApproachManager;
  private readonly testCaseManager: TestCaseManager;
  private readonly registry: LanguageRegistry;
  private readonly engine: ExecutionEngine;

  constructor(deps: {
    readonly storage: StorageBackend;
    readonly problemManager: ProblemManager;
    readonly approachManager: ApproachManager;
    readonly testCaseManager: TestCaseManager;
    readonly registry: LanguageRegistry;
    readonly engine?: ExecutionEngine | undefined;
  }) {
    this.storage = deps.storage;
    this.problemManager = deps.problemManager;
    this.approachManager = deps.approachManager;
    this.testCaseManager = deps.testCaseManager;
    this.registry = deps.registry;
    this.engine = deps.engine ?? new ExecutionEngine();
  }

  async run(options: TestRunOptions): Promise<TestSuiteResult> {
    const problem = await this.storage.readProblem(options.problemDir);
    return this.runTests({
      problemIdentifier: problem.id,
      approachName: options.approachName,
      language: options.languageId,
      suiteKind: options.suiteKind,
      timeoutMs: options.timeoutMs,
      keepTempOnFailure: options.keepTempOnFailure,
    });
  }

  async runTests(request: RunTestsRequest): Promise<TestSuiteResult> {
    const config = await this.storage.readConfig();
    const resolved = await this.approachManager.resolveSolutionFile({
      problemIdentifier: request.problemIdentifier,
      approachName: request.approachName,
      language: request.language,
      createLanguageIfMissing: false,
    });

    const { problem, problemDir, approach, approachDir, language, filePath } = resolved;

    if (!problem.signature) {
      throw new LeetxError(
        'MISSING_SIGNATURE',
        `Problem #${problem.id} has no signature configured. Run "leetx signature set ${problem.id} --method <name> --params <params> --returns <type>" first.`,
      );
    }

    const adapter = this.registry.getAdapter(language.id);
    if (!adapter || !this.registry.isExecutionVerified(language.id)) {
      throw new LeetxError(
        'RUNNER_NOT_IMPLEMENTED',
        `Local execution is not implemented yet for language "${language.id}".`,
      );
    }

    const suiteKind = request.suiteKind ?? 'all';
    const loaded = await this.testCaseManager.listTestCases(problem.id, suiteKind);
    const cases: readonly TestCaseInput[] = [...loaded.examples, ...loaded.custom];

    if (cases.length === 0) {
      throw new LeetxError(
        'NO_TEST_CASES',
        `No test cases found in suite "${suiteKind}" for problem #${problem.id}. Add one with "leetx test add ${problem.id} ...".`,
      );
    }

    const signature = problem.signature;
    const entryFileName =
      approach.languages[language.id]?.entryFile ?? path.basename(filePath);

    if (adapter.validateBeforeExecution) {
      const userSource = await readFile(filePath, 'utf8');
      adapter.validateBeforeExecution({ signature, sourceCode: userSource, cases });
    } else if (language.id === 'java') {
      validateJavaSignature(signature);
      const userSource = await readFile(filePath, 'utf8');
      validateJavaSource(userSource);
      for (const testCase of cases) {
        validateJavaLongPrecision(signature, testCase.id, testCase.args, testCase.expected);
      }
    }

    const runtimeStatus = await adapter.detectRuntime();
    if (!runtimeStatus.available) {
      throw new LeetxError(
        'TOOLCHAIN_MISSING',
        `${language.displayName} toolchain not detected (missing: ${runtimeStatus.missingTools.join(', ')}).${runtimeStatus.notes ? ` ${runtimeStatus.notes}` : ''}`,
      );
    }

    const timeoutMs = request.timeoutMs ?? config.testTimeoutMs;
    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const startedAt = performance.now();

    const engineOutcome = await this.engine.runInTempWorkspace<TestSuiteResult>(
      {
        sourceFilePath: filePath,
        entryFileName,
        keepTempOnFailure: request.keepTempOnFailure,
        onWarning: request.onWarning,
        timeoutMs,
      },
      async (ws) => {
        const harness = await adapter.generateHarness({
          solutionFile: ws.copiedSolutionPath,
          signature,
          testCasesPath: path.join(ws.workDir, 'cases.json'),
          workDir: ws.srcDir,
        });

        let compileDurationMs: number | undefined;
        if (adapter.compile) {
          const compileRes = await adapter.compile(
            [ws.copiedSolutionPath, harness.entryFile, ...harness.extraFiles],
            ws.buildDir,
          );
          compileDurationMs = compileRes.durationMs;

          if (!compileRes.success) {
            const origin = adapter.classifyHarnessFailure
              ? adapter.classifyHarnessFailure(compileRes.stderr, path.basename(ws.copiedSolutionPath))
              : language.id === 'java'
                ? classifyJavacErrorOrigin(compileRes.stderr, path.basename(ws.copiedSolutionPath))
                : 'compile';
            if (origin === 'internal') {
              throw new LeetxError(
                'INTERNAL_HARNESS_ERROR',
                `Internal ${language.displayName} harness compilation error:\n${compileRes.diagnosticSummary ?? compileRes.stderr}`,
              );
            }

            const compileMsg =
              compileRes.diagnosticSummary ?? (compileRes.stderr.trim() || 'Compilation failed');
            const compileFailureResults: TestCaseResult[] = cases.map((testCase) => ({
              caseId: testCase.id,
              name: testCase.name,
              passed: false,
              expected: testCase.expected,
              stdout: compileRes.stdout,
              stderr: compileRes.stderr,
              durationMs: 0,
              errorKind: 'compile',
              errorMessage: compileMsg,
            }));

            const suiteResult: TestSuiteResult = {
              problemId: problem.id,
              approachName: approach.name,
              languageId: language.id,
              suiteKind,
              compileDurationMs,
              totalDurationMs: Math.round(performance.now() - startedAt),
              passedCount: 0,
              totalCount: cases.length,
              results: compileFailureResults,
              ranAt: new Date().toISOString(),
            };
            return { ok: false, result: suiteResult };
          }
        }

        const resolveFallbackJavaCommand = async (nonce: string, caseFilePath: string) => {
          const javaBin = runtimeStatus.runtimePath ?? (await resolveExecutable('java'));
          if (!javaBin) {
            throw new LeetxError('TOOLCHAIN_MISSING', 'java runtime executable not found on PATH.');
          }
          return {
            command: javaBin,
            args: [...JAVA_JVM_FLAGS, '-cp', ws.buildDir, JAVA_HARNESS_CLASS_NAME, nonce, caseFilePath],
          };
        };

        const caseResults: TestCaseResult[] = [];
        for (let i = 0; i < cases.length; i += 1) {
          const testCase = cases[i]!;
          const nonce = randomBytes(8).toString('hex');
          const resultPrefix = `@@LEETX_${nonce}_RESULT@@`;
          const caseFilePath = path.join(ws.workDir, `case-${i}.json`);
          await writeFile(
            caseFilePath,
            JSON.stringify({ caseId: testCase.id, args: testCase.args }),
            'utf8',
          );

          const execSpec = adapter.buildExecutionCommand
            ? await adapter.buildExecutionCommand({
                runtimeStatus,
                buildDir: ws.buildDir,
                harnessEntryFile: harness.entryFile,
                nonce,
                caseFilePath,
              })
            : await resolveFallbackJavaCommand(nonce, caseFilePath);

          let parsedResult: HarnessResultPayload | undefined;
          const proc = await ws.exec(
            execSpec.command,
            execSpec.args,
            {
              cwd: ws.workDir,
              timeoutMs,
              onStdoutLine: (line) => {
                if (line.startsWith(resultPrefix)) {
                  const jsonPart = line.slice(resultPrefix.length);
                  try {
                    parsedResult = JSON.parse(jsonPart) as HarnessResultPayload;
                  } catch {
                    // Treated below as missing/corrupt result.
                  }
                }
              },
            },
          );

          if (proc.timedOut) {
            caseResults.push({
              caseId: testCase.id,
              name: testCase.name,
              passed: false,
              expected: testCase.expected,
              stdout: proc.stdout,
              stderr: proc.stderr,
              durationMs: proc.durationMs,
              errorKind: 'timeout',
              errorMessage: `Timed out after ${timeoutMs}ms`,
            });
            continue;
          }

          if (proc.outputLimitExceeded) {
            caseResults.push({
              caseId: testCase.id,
              name: testCase.name,
              passed: false,
              expected: testCase.expected,
              stdout: proc.stdout,
              stderr: proc.stderr,
              durationMs: proc.durationMs,
              errorKind: 'runtime',
              errorMessage: 'Output limit exceeded during execution.',
            });
            continue;
          }

          if (!parsedResult) {
            if (
              adapter.classifyHarnessFailure?.(proc.stderr, path.basename(ws.copiedSolutionPath)) ===
              'internal'
            ) {
              const errDetail =
                proc.stderr.trim().slice(-800) || `exitCode=${proc.exitCode ?? 'null'}`;
              throw new LeetxError(
                'INTERNAL_HARNESS_ERROR',
                `Internal ${language.displayName} harness error:\n${errDetail}`,
              );
            }

            const stderrTail = proc.stderr.trim().slice(-400);
            caseResults.push({
              caseId: testCase.id,
              name: testCase.name,
              passed: false,
              expected: testCase.expected,
              stdout: proc.stdout,
              stderr: proc.stderr,
              durationMs: proc.durationMs,
              errorKind: 'runtime',
              errorMessage: `Process exited without emitting a test result (exitCode=${proc.exitCode ?? 'null'}, signal=${proc.signal ?? 'none'})${stderrTail ? `: ${stderrTail}` : ''}`,
            });
            continue;
          }

          const userStdout = parsedResult.userStdout ?? '';
          const caseDurationMs =
            typeof parsedResult.durationMs === 'number'
              ? Math.round(parsedResult.durationMs * 1000) / 1000
              : proc.durationMs;

          if (!parsedResult.ok) {
            const rawErrMsg = parsedResult.errorMessage ?? 'Runtime error';
            const missingMethodHint = rawErrMsg.includes('not found')
              ? ` Hint: Implement ${signature.className ?? 'Solution'}.${signature.methodName}(${signature.params.map((p) => `${p.type} ${p.name}`).join(', ')}) -> ${signature.returnType} in ${entryFileName}.`
              : '';
            caseResults.push({
              caseId: testCase.id,
              name: testCase.name,
              passed: false,
              expected: testCase.expected,
              stdout: userStdout,
              stderr: proc.stderr,
              durationMs: caseDurationMs,
              errorKind: parsedResult.errorKind ?? 'runtime',
              errorMessage: `${rawErrMsg}${missingMethodHint}`,
            });
            continue;
          }

          const normalizedActual = normalizeHarnessValue(parsedResult.actual);
          const passed = compareValues(
            testCase.expected,
            normalizedActual,
            testCase.comparisonMode,
          );

          caseResults.push({
            caseId: testCase.id,
            name: testCase.name,
            passed,
            expected: testCase.expected,
            actual: normalizedActual,
            stdout: userStdout,
            stderr: proc.stderr,
            durationMs: caseDurationMs,
            errorKind: passed ? undefined : 'assertion',
            errorMessage: passed
              ? undefined
              : `Expected ${JSON.stringify(testCase.expected)}, got ${JSON.stringify(normalizedActual)}`,
          });
        }

        const passedCount = caseResults.filter((c) => c.passed).length;
        const suiteResult: TestSuiteResult = {
          problemId: problem.id,
          approachName: approach.name,
          languageId: language.id,
          suiteKind,
          compileDurationMs,
          totalDurationMs: Math.round(performance.now() - startedAt),
          passedCount,
          totalCount: caseResults.length,
          results: caseResults,
          ranAt: new Date().toISOString(),
        };

        return { ok: passedCount === caseResults.length, result: suiteResult };
      },
    );

    const finalResult: TestSuiteResult = {
      ...engineOutcome.result,
      preservedTempDir: engineOutcome.preservedTempDir,
    };

    // Persist test run record and update approach language state (never downgrade 'submitted').
    await this.storage.appendTestResult(subdirs.testsDir, {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      approachName: finalResult.approachName,
      languageId: finalResult.languageId,
      suiteKind: finalResult.suiteKind,
      passedCount: finalResult.passedCount,
      totalCount: finalResult.totalCount,
      totalDurationMs: finalResult.totalDurationMs,
      ranAt: finalResult.ranAt,
    });

    const maxDurationMs = finalResult.results.reduce(
      (max, item) => Math.max(max, item.durationMs),
      0,
    );
    const currentApproach = await this.storage.readApproach(approachDir);
    const currentLangState = currentApproach.languages[language.id] ?? {
      entryFile: entryFileName,
      status: 'stub' as const,
      leetcodeAccepted: false,
    };

    const nextStatus =
      currentLangState.status === 'submitted'
        ? 'submitted'
        : finalResult.passedCount === finalResult.totalCount && finalResult.totalCount > 0
          ? 'passing'
          : 'wip';

    const updatedApproach = ApproachMetadataSchema.parse({
      ...currentApproach,
      languages: {
        ...currentApproach.languages,
        [language.id]: {
          ...currentLangState,
          status: nextStatus,
          lastTestedAt: finalResult.ranAt,
          lastRunSummary: {
            passed: finalResult.passedCount,
            total: finalResult.totalCount,
            maxDurationMs,
          },
        },
      },
      updatedAt: finalResult.ranAt,
    });
    await this.storage.writeApproach(approachDir, updatedApproach);

    return finalResult;
  }

  async runMatrix(request: RunMatrixRequest): Promise<TestMatrixResult> {
    const config = await this.storage.readConfig();
    const state = await this.storage.readState();
    const { problemDir, metadata: problem } = await this.problemManager.resolveProblemOrActive(
      request.problemIdentifier,
    );

    if (!problem.signature) {
      throw new LeetxError(
        'MISSING_SIGNATURE',
        `Problem #${problem.id} has no signature configured. Run "leetx signature set ${problem.id} --method <name> --params <params> --returns <type>" first.`,
      );
    }

    const suiteKind = request.suiteKind ?? 'all';
    const loaded = await this.testCaseManager.listTestCases(problem.id, suiteKind);
    const cases: readonly TestCaseInput[] = [...loaded.examples, ...loaded.custom];
    if (cases.length === 0) {
      throw new LeetxError(
        'NO_TEST_CASES',
        `No test cases found in suite "${suiteKind}" for problem #${problem.id}. Add one with "leetx test add ${problem.id} ...".`,
      );
    }

    const subdirs = resolveProblemSubdirs(problemDir, config.directories);
    const allApproaches = await this.storage.listApproaches(subdirs.approachesDir);
    if (allApproaches.length === 0) {
      throw new ConflictError(
        `Problem #${problem.id} has no approaches. Run "leetx approach ${problem.id} add --name <name>" first.`,
      );
    }

    const targetApproaches = request.allApproaches
      ? allApproaches
      : (() => {
          const requested =
            request.approachName ??
            problem.activeApproach ??
            (state.activeProblemId === problem.id ? state.activeApproach : null);
          if (!requested) {
            throw new ConflictError(
              `No approach specified and problem #${problem.id} has no active approach.`,
            );
          }
          const validated = validateApproachName(requested);
          const match = allApproaches.find((a) => a.metadata.name === validated);
          if (!match) {
            throw new ApproachNotFoundError(problem.id, validated);
          }
          return [match];
        })();

    let explicitLangId: string | undefined;
    if (request.language) {
      const descriptor = resolveLanguageDescriptor(request.language);
      if (!descriptor) {
        throw new UnsupportedLanguageError(request.language);
      }
      explicitLangId = descriptor.id;
    }

    const entries: TestMatrixEntry[] = [];

    for (const { metadata: approach } of targetApproaches) {
      const registeredLangs = Object.keys(approach.languages).sort();
      const targetLangs: readonly string[] =
        request.allLangs || (request.allApproaches && !explicitLangId)
          ? registeredLangs
          : explicitLangId
            ? [explicitLangId]
            : [state.activeLanguage ?? config.defaultLanguage];

      if (targetLangs.length === 0) {
        entries.push({
          approachName: approach.name,
          languageId: '-',
          status: 'skipped',
          passedCount: 0,
          totalCount: 0,
          durationMs: 0,
          reason: 'skipped: no languages registered',
        });
        continue;
      }

      for (const languageId of targetLangs) {
        if (!approach.languages[languageId]) {
          entries.push({
            approachName: approach.name,
            languageId,
            status: 'skipped',
            passedCount: 0,
            totalCount: 0,
            durationMs: 0,
            reason: `skipped: no ${languageId} solution`,
          });
          continue;
        }

        if (!this.registry.isExecutionVerified(languageId)) {
          entries.push({
            approachName: approach.name,
            languageId,
            status: 'skipped',
            passedCount: 0,
            totalCount: 0,
            durationMs: 0,
            reason: 'skipped: no runner',
          });
          continue;
        }

        try {
          const suiteResult = await this.runTests({
            problemIdentifier: problem.id,
            approachName: approach.name,
            language: languageId,
            suiteKind,
            timeoutMs: request.timeoutMs,
            keepTempOnFailure: request.keepTempOnFailure,
            onWarning: request.onWarning,
          });

          const passed = suiteResult.passedCount === suiteResult.totalCount;
          entries.push({
            approachName: approach.name,
            languageId,
            status: passed ? 'passing' : 'failing',
            passedCount: suiteResult.passedCount,
            totalCount: suiteResult.totalCount,
            durationMs: suiteResult.totalDurationMs,
            reason: passed
              ? undefined
              : `${suiteResult.passedCount}/${suiteResult.totalCount} passed`,
            suiteResult,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          entries.push({
            approachName: approach.name,
            languageId,
            status: 'error',
            passedCount: 0,
            totalCount: cases.length,
            durationMs: 0,
            reason: message,
          });
        }
      }
    }

    return {
      problemId: problem.id,
      suiteKind,
      entries,
      hasFailures: entries.some((e) => e.status === 'failing' || e.status === 'error'),
    };
  }
}
