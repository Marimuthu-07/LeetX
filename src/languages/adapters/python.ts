import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProblemSignature, TestCaseInput } from '../../config/schema.js';
import { LeetxError } from '../../core/errors.js';
import {
  resolveExecutable,
  runProcess,
  type ProcessRunOptions,
  type ProcessRunResult,
} from '../../utils/process.js';
import { renderPythonStarterCode } from '../catalog.js';
import type {
  ExecuteRequest,
  ExecuteResult,
  GeneratedHarness,
  HarnessRequest,
  LanguageAdapter,
  ToolchainStatus,
  ToolchainToolCheck,
} from '../language.interface.js';
import {
  formatSupportedPythonTypes,
  PYTHON_HARNESS_FILE_NAME,
  PYTHON_KEYWORDS,
  PYTHON_SUPPORTED_PARAM_TYPES,
  PYTHON_SUPPORTED_TYPES,
  PYTHON_TYPES_FILE_NAME,
  renderPythonHarnessSource,
  renderPythonTypesSource,
  validatePythonIdentifier,
  validatePythonSignature,
  type PythonSupportedParamType,
  type PythonSupportedType,
  type ValidatedPythonSignature,
} from './python-harness.js';
import { validateSignatureLongPrecision } from './shared.js';

export {
  formatSupportedPythonTypes,
  PYTHON_HARNESS_FILE_NAME,
  PYTHON_KEYWORDS,
  PYTHON_SUPPORTED_PARAM_TYPES,
  PYTHON_SUPPORTED_TYPES,
  PYTHON_TYPES_FILE_NAME,
  renderPythonHarnessSource,
  renderPythonTypesSource,
  validatePythonIdentifier,
  validatePythonSignature,
  type PythonSupportedParamType,
  type PythonSupportedType,
  type ValidatedPythonSignature,
};

export interface PythonProbeDeps {
  readonly resolveExecutable: (command: string) => Promise<string | null>;
  readonly runProcess: (
    command: string,
    args: readonly string[],
    options?: ProcessRunOptions,
  ) => Promise<ProcessRunResult>;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_PYTHON_PROBE_DEPS: PythonProbeDeps = {
  resolveExecutable,
  runProcess,
  timeoutMs: 3000,
};

export const PYTHON_ISOLATION_FLAGS = ['-I', '-B'] as const;

function firstLine(res: ProcessRunResult): string | undefined {
  const combined = [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join('\n');
  return combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

export function parsePythonVersion(
  versionText: string | undefined,
): { readonly major: number; readonly minor: number } | null {
  if (!versionText) {
    return null;
  }
  const match = /Python\s+(\d+)\.(\d+)/i.exec(versionText);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    return null;
  }
  return { major, minor };
}

export async function detectPythonRuntime(
  probeDeps: PythonProbeDeps = DEFAULT_PYTHON_PROBE_DEPS,
): Promise<ToolchainStatus> {
  const timeoutMs = probeDeps.timeoutMs ?? 3000;
  const tools: ToolchainToolCheck[] = [];
  let unsupportedFound: { path: string; version: string } | undefined;
  let timedOut = false;

  for (const candidate of ['python3', 'python'] as const) {
    const binPath = await probeDeps.resolveExecutable(candidate);
    if (!binPath) {
      continue;
    }

    const res = await probeDeps.runProcess(binPath, ['--version'], { timeoutMs });
    if (res.timedOut) {
      timedOut = true;
    }

    const version = firstLine(res);
    const parsed = parsePythonVersion(version);
    const ok =
      res.found &&
      !res.timedOut &&
      res.exitCode === 0 &&
      parsed !== null &&
      (parsed.major > 3 || (parsed.major === 3 && parsed.minor >= 8));

    tools.push({
      name: candidate,
      ok,
      path: binPath,
      version,
    });

    if (ok) {
      return {
        languageId: 'python3',
        available: true,
        runtimePath: binPath,
        version,
        missingTools: [],
        tools,
      };
    }

    if (!unsupportedFound && parsed !== null && version) {
      unsupportedFound = { path: binPath, version };
    }
  }

  if (tools.length === 0) {
    tools.push({ name: 'python3', ok: false });
  }

  let notes: string | undefined;
  if (timedOut) {
    notes = 'Python toolchain probe timed out';
  } else if (unsupportedFound) {
    notes = `Found ${unsupportedFound.version} at ${unsupportedFound.path}, but Python >= 3.8 is required`;
  }

  return {
    languageId: 'python3',
    available: false,
    missingTools: ['python3'],
    tools,
    notes,
  };
}

/**
 * Strips # comments and single/double/triple-quoted string literals so
 * `class Solution` and `ListNode`/`TreeNode` checks ignore comments and docstrings.
 */
export function stripPythonCommentsAndLiterals(source: string): string {
  const out: string[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];

    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      out.push(' ');
      continue;
    }

    if (ch === '"' || ch === "'") {
      const triple = ch.repeat(3);
      if (source.startsWith(triple, i)) {
        i += 3;
        while (i < source.length) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source.startsWith(triple, i)) {
            i += 3;
            break;
          }
          i += 1;
        }
        out.push(' ');
        continue;
      }

      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote || source[i] === '\n') {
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

export function validatePythonSource(sourceCode: string): void {
  const stripped = stripPythonCommentsAndLiterals(sourceCode);
  if (!/\bclass\s+Solution\b/.test(stripped)) {
    throw new LeetxError(
      'MISSING_SOLUTION_CLASS',
      'Python solution file must declare `class Solution:`.',
    );
  }
  const typeMatch = /\bclass\s+(ListNode|TreeNode)\b/.exec(stripped);
  if (typeMatch?.[1]) {
    throw new LeetxError(
      'CONFLICTING_LEETCODE_TYPE',
      `Python solution file must not declare its own "${typeMatch[1]}" class. LeetX injects the standard LeetCode ${typeMatch[1]} definition automatically when needed.`,
    );
  }
}

export function validatePythonLongPrecision(
  signature: ProblemSignature,
  caseId: string,
  args: readonly unknown[],
  expected: unknown,
): void {
  const validated = validatePythonSignature(signature);
  validateSignatureLongPrecision(validated, caseId, args, expected);
}

export function classifyPythonErrorOrigin(
  stderr: string,
  userEntryFileName = 'solution.py',
): 'runtime' | 'internal' {
  const mentionsGenerated =
    stderr.includes(PYTHON_HARNESS_FILE_NAME) || stderr.includes(PYTHON_TYPES_FILE_NAME);
  const mentionsUser = stderr.includes(userEntryFileName);
  if (mentionsGenerated && !mentionsUser) {
    return 'internal';
  }
  return 'runtime';
}

export class PythonLanguageAdapter implements LanguageAdapter {
  readonly id = 'python3' as const;
  readonly displayName = 'Python 3';
  readonly fileExtension = '.py';
  readonly defaultEntryFile = 'solution.py';
  readonly leetcodeSlug = 'python3';
  readonly capabilities = {
    compiled: false,
    localExecution: true,
    leetcodeSubmission: false,
    formatter: false,
  } as const;

  private readonly probeDeps: PythonProbeDeps;

  constructor(probeDeps: PythonProbeDeps = DEFAULT_PYTHON_PROBE_DEPS) {
    this.probeDeps = probeDeps;
  }

  async detectRuntime(): Promise<ToolchainStatus> {
    return detectPythonRuntime(this.probeDeps);
  }

  generateStarter(signature?: ProblemSignature): string {
    return renderPythonStarterCode(signature).code;
  }

  validateBeforeExecution(options: {
    readonly signature: ProblemSignature;
    readonly sourceCode: string;
    readonly cases: readonly TestCaseInput[];
  }): void {
    const validated = validatePythonSignature(options.signature);
    validatePythonSource(options.sourceCode);
    for (const testCase of options.cases) {
      validateSignatureLongPrecision(validated, testCase.id, testCase.args, testCase.expected);
    }
  }

  async generateHarness(request: HarnessRequest): Promise<GeneratedHarness> {
    const validated = validatePythonSignature(request.signature);
    const solutionFileName = path.basename(request.solutionFile);
    const source = renderPythonHarnessSource(request.signature, solutionFileName);
    const entryFile = path.join(request.workDir, PYTHON_HARNESS_FILE_NAME);
    await writeFile(entryFile, source, { encoding: 'utf8' });

    const extraFiles: string[] = [];
    if (validated.usesListNode || validated.usesTreeNode) {
      const typesFile = path.join(request.workDir, PYTHON_TYPES_FILE_NAME);
      const typesSource = renderPythonTypesSource({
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

  async buildExecutionCommand(options: {
    readonly runtimeStatus: ToolchainStatus;
    readonly buildDir: string;
    readonly harnessEntryFile: string;
    readonly nonce: string;
    readonly caseFilePath: string;
  }): Promise<{ readonly command: string; readonly args: readonly string[] }> {
    const pythonBin =
      options.runtimeStatus.runtimePath ??
      (await this.probeDeps.resolveExecutable('python3')) ??
      (await this.probeDeps.resolveExecutable('python'));
    if (!pythonBin) {
      throw new LeetxError('TOOLCHAIN_MISSING', 'python3 runtime executable not found on PATH.');
    }

    return {
      command: pythonBin,
      args: [
        ...PYTHON_ISOLATION_FLAGS,
        options.harnessEntryFile,
        options.nonce,
        options.caseFilePath,
      ],
    };
  }

  async execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const runtime = await this.detectRuntime();
    if (!runtime.available || !runtime.runtimePath) {
      throw new LeetxError(
        'TOOLCHAIN_MISSING',
        'Cannot run Python 3 solution: Python >= 3.8 was not found on PATH.',
      );
    }

    const res = await this.probeDeps.runProcess(
      runtime.runtimePath,
      [...PYTHON_ISOLATION_FLAGS, request.artifactOrSourcePath],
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

  classifyHarnessFailure(stderr: string, userEntryFileName: string): 'internal' | 'user' {
    return classifyPythonErrorOrigin(stderr, userEntryFileName) === 'internal'
      ? 'internal'
      : 'user';
  }

  classifyError(
    stderr: string,
    exitCode: number | null,
  ): 'compile' | 'runtime' | 'timeout' | 'unknown' {
    if (stderr.includes('timed out')) {
      return 'timeout';
    }
    if (stderr.includes('SyntaxError') || stderr.includes('IndentationError')) {
      return 'compile';
    }
    if (exitCode !== null && exitCode !== 0) {
      return 'runtime';
    }
    return 'unknown';
  }
}
