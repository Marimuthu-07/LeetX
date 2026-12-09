import type { MethodParameter, ProblemSignature, TestCaseInput } from '../config/schema.js';

export type { MethodParameter, ProblemSignature };

export type LanguageId =
  | 'java'
  | 'python3'
  | 'cpp'
  | 'c'
  | 'javascript'
  | 'typescript'
  | 'csharp'
  | 'go'
  | (string & {});

export interface LanguageCapabilities {
  readonly compiled: boolean;
  readonly localExecution: boolean;
  readonly leetcodeSubmission: boolean;
  readonly formatter: boolean;
}

export interface ToolchainToolCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly path?: string | undefined;
  readonly version?: string | undefined;
}

export interface ToolchainStatus {
  readonly languageId: LanguageId;
  readonly available: boolean;
  readonly runtimePath?: string | undefined;
  readonly compilerPath?: string | undefined;
  readonly version?: string | undefined;
  readonly formatterPath?: string | undefined;
  readonly missingTools: readonly string[];
  readonly tools?: readonly ToolchainToolCheck[] | undefined;
  readonly notes?: string | undefined;
}

export interface HarnessRequest {
  readonly solutionFile: string;
  readonly signature: ProblemSignature;
  readonly testCasesPath: string;
  readonly workDir: string;
}

export interface GeneratedHarness {
  readonly entryFile: string;
  readonly extraFiles: readonly string[];
}

export interface CompileResult {
  readonly success: boolean;
  readonly artifactPath?: string | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly diagnosticSummary?: string | undefined;
}

export interface ExecuteRequest {
  readonly artifactOrSourcePath: string;
  readonly workDir: string;
  readonly stdin?: string | undefined;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface ExecuteResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly outputLimitExceeded: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface LanguageAdapter {
  readonly id: LanguageId;
  readonly displayName: string;
  readonly fileExtension: string;
  readonly defaultEntryFile: string;
  readonly leetcodeSlug: string | null;
  readonly capabilities: LanguageCapabilities;

  detectRuntime(): Promise<ToolchainStatus>;
  generateStarter(signature?: ProblemSignature): string;
  validateBeforeExecution?(options: {
    readonly signature: ProblemSignature;
    readonly sourceCode: string;
    readonly cases: readonly TestCaseInput[];
  }): void;
  prepareCompileSource?(sourceCode: string): string;
  generateHarness(request: HarnessRequest): Promise<GeneratedHarness>;
  compile?(sourceFiles: readonly string[], outDir: string): Promise<CompileResult>;
  buildExecutionCommand?(options: {
    readonly runtimeStatus: ToolchainStatus;
    readonly buildDir: string;
    readonly harnessEntryFile: string;
    readonly nonce: string;
    readonly caseFilePath: string;
  }): Promise<{ readonly command: string; readonly args: readonly string[] }>;
  execute(request: ExecuteRequest): Promise<ExecuteResult>;
  format?(filePath: string): Promise<void>;
  classifyHarnessFailure?(stderr: string, userEntryFileName: string): 'internal' | 'user';
  classifyError(stderr: string, exitCode: number | null): 'compile' | 'runtime' | 'timeout' | 'unknown';
}
