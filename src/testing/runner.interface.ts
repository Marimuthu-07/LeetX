import type { ComparisonMode, TestCaseInput } from '../config/schema.js';
import type { LanguageId } from '../languages/language.interface.js';

export type { ComparisonMode, TestCaseInput };

export interface TestCaseResult {
  readonly caseId: string;
  readonly name?: string | undefined;
  readonly passed: boolean;
  readonly expected: unknown;
  readonly actual?: unknown;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly errorKind?: 'compile' | 'runtime' | 'timeout' | 'assertion' | undefined;
  readonly errorMessage?: string | undefined;
}

export interface TestSuiteResult {
  readonly problemId: number;
  readonly approachName: string;
  readonly languageId: LanguageId;
  readonly suiteKind: 'examples' | 'custom' | 'all';
  readonly compileDurationMs?: number | undefined;
  readonly totalDurationMs: number;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly results: readonly TestCaseResult[];
  readonly preservedTempDir?: string | undefined;
  readonly ranAt: string;
}

export interface TestRunOptions {
  readonly problemDir: string;
  readonly approachName: string;
  readonly languageId: LanguageId;
  readonly suiteKind: 'examples' | 'custom' | 'all';
  readonly timeoutMs: number;
  readonly keepTempOnFailure?: boolean | undefined;
}

export interface TestRunner {
  run(options: TestRunOptions): Promise<TestSuiteResult>;
}
