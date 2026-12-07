import type { LanguageId } from '../languages/language.interface.js';

export type ComparisonMode = 'exact' | 'unordered_array' | 'float_tolerance' | 'custom_json';

export interface TestCaseInput {
  readonly id: string;
  readonly name?: string | undefined;
  readonly args: readonly unknown[];
  readonly expected: unknown;
  readonly comparisonMode?: ComparisonMode | undefined;
}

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
