import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProblemSignature, TestCaseInput } from '../../config/schema.js';
import { LeetxError } from '../../core/errors.js';
import {
  resolveExecutable,
  runProcess,
  type ProcessRunResult,
} from '../../utils/process.js';
import { renderJavaStarterCode } from '../catalog.js';
import type {
  CompileResult,
  ExecuteRequest,
  ExecuteResult,
  GeneratedHarness,
  HarnessRequest,
  LanguageAdapter,
  ToolchainStatus,
  ToolchainToolCheck,
} from '../language.interface.js';
import {
  formatSupportedJavaTypes,
  JAVA_HARNESS_CLASS_NAME,
  JAVA_HARNESS_FILE_NAME,
  JAVA_SUPPORTED_PARAM_TYPES,
  JAVA_SUPPORTED_TYPES,
  JAVA_TYPES_FILE_NAME,
  renderJavaHarnessSource,
  renderLeetxTypesSource,
  validateJavaIdentifier,
  validateJavaSignature,
  type JavaSupportedParamType,
  type JavaSupportedType,
  type ValidatedJavaSignature,
} from './java-harness.js';
import {
  classifyHarnessStderrOrigin,
  firstProbeLine,
  validateSignatureLongPrecision,
  type ProcessProbeDeps,
} from './shared.js';

export {
  formatSupportedJavaTypes,
  JAVA_HARNESS_CLASS_NAME,
  JAVA_HARNESS_FILE_NAME,
  JAVA_SUPPORTED_PARAM_TYPES,
  JAVA_SUPPORTED_TYPES,
  JAVA_TYPES_FILE_NAME,
  renderJavaHarnessSource,
  renderLeetxTypesSource,
  validateJavaIdentifier,
  validateJavaSignature,
  type JavaSupportedParamType,
  type JavaSupportedType,
  type ValidatedJavaSignature,
};

export const JAVA_COMPILE_TIMEOUT_MS = 30_000;
export const JAVA_JVM_FLAGS = [
  '-Xmx256m',
  '-XX:+UseSerialGC',
  '-XX:TieredStopAtLevel=1',
] as const;

export type JavaProbeDeps = ProcessProbeDeps;

const DEFAULT_JAVA_PROBE_DEPS: JavaProbeDeps = {
  resolveExecutable,
  runProcess,
  timeoutMs: 3000,
};

/**
 * Strips // comments, /* comments, and string/char literals so package/class checks
 * are not confused by comments or literals.
 */
export function stripJavaCommentsAndLiterals(source: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      out.push(' ');
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      out.push(' ');
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(' ');
      continue;
    }

    out.push(ch ?? '');
    i += 1;
  }
  return out.join('');
}

export function validateJavaSource(sourceCode: string): void {
  const stripped = stripJavaCommentsAndLiterals(sourceCode);
  if (/\bpackage\s+[a-zA-Z_][\w.]*\s*;/.test(stripped)) {
    throw new LeetxError(
      'UNSUPPORTED_PACKAGE_DECLARATION',
      'Java solutions must not declare a `package ...;` statement. Remove the package declaration and retry.',
    );
  }
  if (!/\bclass\s+Solution\b/.test(stripped)) {
    throw new LeetxError(
      'MISSING_SOLUTION_CLASS',
      'Java solution file must declare `class Solution`.',
    );
  }
  const typeMatch = /\b(?:class|interface|record|enum)\s+(ListNode|TreeNode)\b/.exec(stripped);
  if (typeMatch?.[1]) {
    throw new LeetxError(
      'CONFLICTING_LEETCODE_TYPE',
      `Java solution file must not declare its own "${typeMatch[1]}" class. LeetX automatically generates the standard LeetCode ${typeMatch[1]} definition when needed.`,
    );
  }
}

export function validateJavaLongPrecision(
  signature: ProblemSignature,
  caseId: string,
  args: readonly unknown[],
  expected: unknown,
): void {
  const validated = validateJavaSignature(signature);
  validateSignatureLongPrecision(validated, caseId, args, expected);
}

/**
 * Injects `import java.util.*;` on line 1 of the temporary compile copy so Java
 * solutions using Map/HashMap/etc. without explicit imports compile while
 * preserving compiler line numbers.
 */
export function prepareJavaCompileSource(sourceCode: string): string {
  if (sourceCode.startsWith('\uFEFF')) {
    return `\uFEFFimport java.util.*; ${sourceCode.slice(1)}`;
  }
  return `import java.util.*; ${sourceCode}`;
}

export function classifyJavacErrorOrigin(
  stderr: string,
  userEntryFileName = 'Solution.java',
): 'compile' | 'internal' {
  return classifyHarnessStderrOrigin(
    stderr,
    [JAVA_HARNESS_FILE_NAME, JAVA_TYPES_FILE_NAME],
    userEntryFileName,
  ) === 'internal'
    ? 'internal'
    : 'compile';
}

export class JavaLanguageAdapter implements LanguageAdapter {
  readonly id = 'java' as const;
  readonly displayName = 'Java';
  readonly fileExtension = '.java';
  readonly defaultEntryFile = 'Solution.java';
  readonly leetcodeSlug = 'java';
  readonly capabilities = {
    compiled: true,
    localExecution: true,
    leetcodeSubmission: false,
    formatter: false,
  } as const;

  private readonly probeDeps: JavaProbeDeps;

  constructor(probeDeps: JavaProbeDeps = DEFAULT_JAVA_PROBE_DEPS) {
    this.probeDeps = probeDeps;
  }

  async detectRuntime(): Promise<ToolchainStatus> {
    const timeoutMs = this.probeDeps.timeoutMs ?? 3000;
    const [javaBin, javacBin] = await Promise.all([
      this.probeDeps.resolveExecutable('java'),
      this.probeDeps.resolveExecutable('javac'),
    ]);

    const [javaRes, javacRes] = await Promise.all([
      javaBin ? this.probeDeps.runProcess(javaBin, ['-version'], { timeoutMs }) : Promise.resolve(null),
      javacBin ? this.probeDeps.runProcess(javacBin, ['-version'], { timeoutMs }) : Promise.resolve(null),
    ]);

    const javaOk = Boolean(javaRes && javaRes.found && !javaRes.timedOut && javaRes.exitCode === 0);
    const javacOk = Boolean(javacRes && javacRes.found && !javacRes.timedOut && javacRes.exitCode === 0);
    const javaVer = javaRes ? firstProbeLine(javaRes) : undefined;
    const javacVer = javacRes ? firstProbeLine(javacRes) : undefined;

    const tools: ToolchainToolCheck[] = [
      { name: 'java', ok: javaOk, path: javaBin ?? undefined, version: javaVer },
      { name: 'javac', ok: javacOk, path: javacBin ?? undefined, version: javacVer },
    ];

    const missingTools: string[] = [];
    if (!javaOk) missingTools.push('java');
    if (!javacOk) missingTools.push('javac');

    let notes: string | undefined;
    if (javaRes?.timedOut || javacRes?.timedOut) {
      notes = 'Java toolchain probe timed out';
    } else if (javaOk && !javacOk) {
      notes = `JRE found (${javaVer ?? 'java'}), but javac compiler is missing`;
    } else if (!javaOk && javacOk) {
      notes = 'javac compiler found, but java runtime is missing';
    }

    return {
      languageId: 'java',
      available: javaOk && javacOk,
      runtimePath: javaBin ?? undefined,
      compilerPath: javacBin ?? undefined,
      version: javacVer ?? javaVer,
      missingTools,
      tools,
      notes,
    };
  }

  generateStarter(signature?: ProblemSignature): string {
    return renderJavaStarterCode(signature).code;
  }

  validateBeforeExecution(options: {
    readonly signature: ProblemSignature;
    readonly sourceCode: string;
    readonly cases: readonly TestCaseInput[];
  }): void {
    const validated = validateJavaSignature(options.signature);
    validateJavaSource(options.sourceCode);
    for (const testCase of options.cases) {
      validateSignatureLongPrecision(validated, testCase.id, testCase.args, testCase.expected);
    }
  }

  prepareCompileSource(sourceCode: string): string {
    return prepareJavaCompileSource(sourceCode);
  }

  async buildExecutionCommand(options: {
    readonly runtimeStatus: ToolchainStatus;
    readonly buildDir: string;
    readonly harnessEntryFile: string;
    readonly nonce: string;
    readonly caseFilePath: string;
  }): Promise<{ readonly command: string; readonly args: readonly string[] }> {
    const javaBin =
      options.runtimeStatus.runtimePath ?? (await this.probeDeps.resolveExecutable('java'));
    if (!javaBin) {
      throw new LeetxError('TOOLCHAIN_MISSING', 'java runtime executable not found on PATH.');
    }
    return {
      command: javaBin,
      args: [
        ...JAVA_JVM_FLAGS,
        '-cp',
        options.buildDir,
        JAVA_HARNESS_CLASS_NAME,
        options.nonce,
        options.caseFilePath,
      ],
    };
  }

  classifyHarnessFailure(stderr: string, userEntryFileName: string): 'internal' | 'user' {
    return classifyJavacErrorOrigin(stderr, userEntryFileName) === 'internal' ? 'internal' : 'user';
  }

  async generateHarness(request: HarnessRequest): Promise<GeneratedHarness> {
    const validated = validateJavaSignature(request.signature);
    const source = renderJavaHarnessSource(request.signature);
    const entryFile = path.join(request.workDir, JAVA_HARNESS_FILE_NAME);
    await writeFile(entryFile, source, { encoding: 'utf8' });

    const extraFiles: string[] = [];
    if (validated.usesListNode || validated.usesTreeNode) {
      const typesFile = path.join(request.workDir, JAVA_TYPES_FILE_NAME);
      const typesSource = renderLeetxTypesSource({
        usesListNode: validated.usesListNode,
        usesTreeNode: validated.usesTreeNode,
      });
      await writeFile(typesFile, typesSource, { encoding: 'utf8' });
      extraFiles.push(typesFile);
    }

    return {
      entryFile,
      extraFiles,
    };
  }

  async compile(sourceFiles: readonly string[], outDir: string): Promise<CompileResult> {
    const javacBin = await this.probeDeps.resolveExecutable('javac');
    if (!javacBin) {
      throw new LeetxError(
        'TOOLCHAIN_MISSING',
        'Cannot compile Java solution: "javac" was not found on PATH.',
      );
    }

    const res = await this.probeDeps.runProcess(
      javacBin,
      ['-encoding', 'UTF-8', '-proc:none', '-d', outDir, ...sourceFiles],
      { timeoutMs: JAVA_COMPILE_TIMEOUT_MS },
    );

    const success = res.found && !res.timedOut && res.exitCode === 0;
    return {
      success,
      artifactPath: success ? outDir : undefined,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
      diagnosticSummary: success
        ? undefined
        : res.timedOut
          ? `Java compilation timed out after ${JAVA_COMPILE_TIMEOUT_MS}ms`
          : res.stderr.trim() || res.stdout.trim() || 'javac failed',
    };
  }

  async execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const javaBin = await this.probeDeps.resolveExecutable('java');
    if (!javaBin) {
      throw new LeetxError(
        'TOOLCHAIN_MISSING',
        'Cannot run Java solution: "java" runtime was not found on PATH.',
      );
    }

    const res = await this.probeDeps.runProcess(
      javaBin,
      [...JAVA_JVM_FLAGS, '-cp', request.artifactOrSourcePath, JAVA_HARNESS_CLASS_NAME],
      {
        cwd: request.workDir,
        stdin: request.stdin,
        timeoutMs: request.timeoutMs,
        maxOutputBytes: request.maxOutputBytes,
      },
    );

    return {
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      stdoutTruncated: res.stdoutTruncated,
      stderrTruncated: res.stderrTruncated,
      outputLimitExceeded: res.outputLimitExceeded,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
    };
  }

  classifyError(
    stderr: string,
    exitCode: number | null,
  ): 'compile' | 'runtime' | 'timeout' | 'unknown' {
    if (stderr.includes('timed out')) {
      return 'timeout';
    }
    if (stderr.includes('error:') && stderr.includes('.java:')) {
      return 'compile';
    }
    if (exitCode !== null && exitCode !== 0) {
      return 'runtime';
    }
    return 'unknown';
  }
}
