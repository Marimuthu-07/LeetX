import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProblemSignature, TestCaseInput } from '../../config/schema.js';
import { LeetxError } from '../../core/errors.js';
import { resolveExecutable, runProcess } from '../../utils/process.js';
import { renderCppStarterCode } from '../catalog.js';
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
  CPP_HARNESS_FILE_NAME,
  CPP_KEYWORDS,
  CPP_SUPPORTED_PARAM_TYPES,
  CPP_SUPPORTED_TYPES,
  CPP_TYPES_FILE_NAME,
  formatSupportedCppTypes,
  getCppParamDeclType,
  getCppReturnType,
  renderCppHarnessSource,
  renderCppTypesSource,
  validateCppIdentifier,
  validateCppSignature,
  type CppSupportedParamType,
  type CppSupportedType,
  type ValidatedCppSignature,
} from './cpp-harness.js';
import {
  classifyHarnessStderrOrigin,
  firstProbeLine,
  validateSignatureLongPrecision,
  type ProcessProbeDeps,
} from './shared.js';

export {
  CPP_HARNESS_FILE_NAME,
  CPP_KEYWORDS,
  CPP_SUPPORTED_PARAM_TYPES,
  CPP_SUPPORTED_TYPES,
  CPP_TYPES_FILE_NAME,
  formatSupportedCppTypes,
  getCppParamDeclType,
  getCppReturnType,
  renderCppHarnessSource,
  renderCppTypesSource,
  validateCppIdentifier,
  validateCppSignature,
  type CppSupportedParamType,
  type CppSupportedType,
  type ValidatedCppSignature,
};

export type CppProbeDeps = ProcessProbeDeps;

const DEFAULT_CPP_PROBE_DEPS: CppProbeDeps = {
  resolveExecutable,
  runProcess,
  timeoutMs: 5000,
};

export const CPP_COMPILE_TIMEOUT_MS = 60_000;
export const CPP_STD_FLAG = '-std=c++17';
export const CPP_OPTIMIZATION_FLAG = '-O2';
export const CPP_OUTPUT_BINARY_NAME = process.platform === 'win32' ? 'solution.exe' : 'solution';

const CPP17_PROBE_SOURCE = [
  '#if __cplusplus < 201703L',
  '#error "C++17 required"',
  '#endif',
  '#include <string>',
  '#include <vector>',
  'int main() { std::vector<int> v{1}; return static_cast<int>(v.size()) - 1; }',
  '',
].join('\n');

export async function detectCppRuntime(
  probeDeps: CppProbeDeps = DEFAULT_CPP_PROBE_DEPS,
): Promise<ToolchainStatus> {
  const timeoutMs = probeDeps.timeoutMs ?? 5000;
  const tools: ToolchainToolCheck[] = [];
  let timedOut = false;
  let failureNote: string | undefined;

  for (const candidate of ['g++', 'clang++'] as const) {
    const binPath = await probeDeps.resolveExecutable(candidate);
    if (!binPath) {
      continue;
    }

    const verRes = await probeDeps.runProcess(binPath, ['--version'], { timeoutMs });
    if (verRes.timedOut) {
      timedOut = true;
    }
    const version = firstProbeLine(verRes);

    if (!verRes.found || verRes.timedOut || verRes.exitCode !== 0) {
      tools.push({ name: candidate, ok: false, path: binPath, version });
      failureNote ??= verRes.timedOut
        ? `C++ compiler probe (${candidate}) timed out`
        : `${candidate} --version failed`;
      continue;
    }

    const probeDir = await mkdtemp(path.join(os.tmpdir(), 'leetx-cpp-probe-'));
    try {
      const probeSrc = path.join(probeDir, 'probe.cpp');
      const probeOut = path.join(probeDir, CPP_OUTPUT_BINARY_NAME);
      await writeFile(probeSrc, CPP17_PROBE_SOURCE, 'utf8');
      const compileRes = await probeDeps.runProcess(
        binPath,
        [CPP_STD_FLAG, probeSrc, '-o', probeOut],
        { timeoutMs },
      );

      if (compileRes.timedOut) {
        timedOut = true;
      }

      const cpp17Ok = compileRes.found && !compileRes.timedOut && compileRes.exitCode === 0;
      tools.push({
        name: candidate,
        ok: cpp17Ok,
        path: binPath,
        version,
      });

      if (cpp17Ok) {
        return {
          languageId: 'cpp',
          available: true,
          runtimePath: binPath,
          compilerPath: binPath,
          version,
          missingTools: [],
          tools,
        };
      }

      failureNote ??= compileRes.timedOut
        ? `C++17 probe (${candidate}) timed out`
        : `${candidate} (${version ?? binPath}) failed C++17 compilation check`;
    } finally {
      // Best-effort cleanup of ephemeral toolchain probe temp dir; never mask probe result.
      await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (tools.length === 0) {
    tools.push({ name: 'g++ / clang++', ok: false });
  }

  return {
    languageId: 'cpp',
    available: false,
    missingTools: ['g++ or clang++ (C++17)'],
    tools,
    notes: timedOut ? 'C++ toolchain probe timed out' : failureNote,
  };
}

/**
 * Strips // comments, /* comments, raw strings R"d(...)d", and "..." / '...' literals
 * so validation checks ignore comments and string contents.
 */
export function stripCppCommentsAndLiterals(source: string): string {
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

    // Raw string literals: R"delim(...)delim" (or u8R"...", LR"...", uR"...", UR"...")
    if (ch === 'R' && next === '"') {
      const closeQuote = source.indexOf('(', i + 2);
      if (closeQuote !== -1) {
        const delim = source.slice(i + 2, closeQuote);
        const endSeq = `)${delim}"`;
        const endIdx = source.indexOf(endSeq, closeQuote + 1);
        i = endIdx === -1 ? source.length : endIdx + endSeq.length;
        out.push(' ');
        continue;
      }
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

export function validateCppSource(sourceCode: string): void {
  const stripped = stripCppCommentsAndLiterals(sourceCode);

  if (/\b(?:int|signed|void|auto)\s+main\s*\(/.test(stripped)) {
    throw new LeetxError(
      'CONFLICTING_ENTRYPOINT',
      'C++ solution file must not define main() — LeetX provides the test harness entrypoint.',
    );
  }

  if (!/\bclass\s+Solution\b/.test(stripped)) {
    throw new LeetxError(
      'MISSING_SOLUTION_CLASS',
      'C++ solution file must declare `class Solution`.',
    );
  }

  const structOrClassMatch = /\b(?:struct|class)\s+(ListNode|TreeNode)\b/.exec(stripped);
  const typedefMatch = /\btypedef\b(?:[^{;]|{[^{}]*})*\b(ListNode|TreeNode)\s*;/.exec(stripped);
  const usingMatch = /\busing\s+(ListNode|TreeNode)\s*=/.exec(stripped);
  const conflictingType =
    structOrClassMatch?.[1] ?? typedefMatch?.[1] ?? usingMatch?.[1];

  if (conflictingType) {
    throw new LeetxError(
      'CONFLICTING_LEETCODE_TYPE',
      `C++ solution file must not declare its own "${conflictingType}" type. LeetX provides the standard LeetCode ${conflictingType} struct in ${CPP_TYPES_FILE_NAME} when needed.`,
    );
  }
}

export function validateCppLongPrecision(
  signature: ProblemSignature,
  caseId: string,
  args: readonly unknown[],
  expected: unknown,
): void {
  const validated = validateCppSignature(signature);
  validateSignatureLongPrecision(validated, caseId, args, expected);
}

export function classifyCppErrorOrigin(
  stderr: string,
  userEntryFileName = 'solution.cpp',
): 'compile' | 'internal' {
  return classifyHarnessStderrOrigin(
    stderr,
    [CPP_HARNESS_FILE_NAME, CPP_TYPES_FILE_NAME],
    userEntryFileName,
  ) === 'internal'
    ? 'internal'
    : 'compile';
}

export class CppLanguageAdapter implements LanguageAdapter {
  readonly id = 'cpp' as const;
  readonly displayName = 'C++';
  readonly fileExtension = '.cpp';
  readonly defaultEntryFile = 'solution.cpp';
  readonly leetcodeSlug = 'cpp';
  readonly capabilities = {
    compiled: true,
    localExecution: true,
    leetcodeSubmission: false,
    formatter: false,
  } as const;

  private readonly probeDeps: CppProbeDeps;
  private cachedCompilerPath?: string | undefined;

  constructor(probeDeps: CppProbeDeps = DEFAULT_CPP_PROBE_DEPS) {
    this.probeDeps = probeDeps;
  }

  async detectRuntime(): Promise<ToolchainStatus> {
    const status = await detectCppRuntime(this.probeDeps);
    this.cachedCompilerPath = status.available ? status.compilerPath : undefined;
    return status;
  }

  generateStarter(signature?: ProblemSignature): string {
    return renderCppStarterCode(signature).code;
  }

  validateBeforeExecution(options: {
    readonly signature: ProblemSignature;
    readonly sourceCode: string;
    readonly cases: readonly TestCaseInput[];
  }): void {
    const validated = validateCppSignature(options.signature);
    validateCppSource(options.sourceCode);
    for (const testCase of options.cases) {
      validateSignatureLongPrecision(validated, testCase.id, testCase.args, testCase.expected);
    }
  }

  async generateHarness(request: HarnessRequest): Promise<GeneratedHarness> {
    const validated = validateCppSignature(request.signature);
    const solutionFileName = path.basename(request.solutionFile);
    const source = renderCppHarnessSource(request.signature, solutionFileName);
    const entryFile = path.join(request.workDir, CPP_HARNESS_FILE_NAME);
    await writeFile(entryFile, source, { encoding: 'utf8' });

    const extraFiles: string[] = [];
    if (validated.usesListNode || validated.usesTreeNode) {
      const typesFile = path.join(request.workDir, CPP_TYPES_FILE_NAME);
      const typesSource = renderCppTypesSource({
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
    let compilerBin = this.cachedCompilerPath;
    if (!compilerBin) {
      const status = await this.detectRuntime();
      compilerBin = status.compilerPath;
    }
    if (!compilerBin) {
      throw new LeetxError(
        'TOOLCHAIN_MISSING',
        'Cannot compile C++ solution: no C++17 compiler (g++ or clang++) was found on PATH.',
      );
    }

    const harnessFile =
      sourceFiles.find((file) => path.basename(file) === CPP_HARNESS_FILE_NAME) ?? sourceFiles[0];
    if (!harnessFile) {
      throw new LeetxError('INTERNAL_HARNESS_ERROR', 'Missing C++ harness source file to compile.');
    }

    const outputBinary = path.join(outDir, CPP_OUTPUT_BINARY_NAME);
    const res = await this.probeDeps.runProcess(
      compilerBin,
      [CPP_STD_FLAG, CPP_OPTIMIZATION_FLAG, '-o', outputBinary, harnessFile],
      { timeoutMs: CPP_COMPILE_TIMEOUT_MS },
    );

    const success = res.found && !res.timedOut && res.exitCode === 0;
    return {
      success,
      artifactPath: success ? outputBinary : undefined,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
      diagnosticSummary: success
        ? undefined
        : res.timedOut
          ? `C++ compilation timed out after ${CPP_COMPILE_TIMEOUT_MS}ms`
          : res.stderr.trim() || res.stdout.trim() || 'C++ compilation failed',
    };
  }

  async buildExecutionCommand(options: {
    readonly runtimeStatus: ToolchainStatus;
    readonly buildDir: string;
    readonly harnessEntryFile: string;
    readonly nonce: string;
    readonly caseFilePath: string;
  }): Promise<{ readonly command: string; readonly args: readonly string[] }> {
    const binaryPath = path.join(options.buildDir, CPP_OUTPUT_BINARY_NAME);
    return {
      command: binaryPath,
      args: [options.nonce, options.caseFilePath],
    };
  }

  async execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const res = await this.probeDeps.runProcess(request.artifactOrSourcePath, [], {
      cwd: request.workDir,
      stdin: request.stdin,
      timeoutMs: request.timeoutMs,
      maxOutputBytes: request.maxOutputBytes,
    });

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

  classifyHarnessFailure(stderr: string, userEntryFileName: string): 'internal' | 'user' {
    return classifyCppErrorOrigin(stderr, userEntryFileName) === 'internal' ? 'internal' : 'user';
  }

  classifyError(
    stderr: string,
    exitCode: number | null,
  ): 'compile' | 'runtime' | 'timeout' | 'unknown' {
    if (stderr.includes('timed out')) {
      return 'timeout';
    }
    if (stderr.includes('error:')) {
      return 'compile';
    }
    if (exitCode !== null && exitCode !== 0) {
      return 'runtime';
    }
    return 'unknown';
  }
}
