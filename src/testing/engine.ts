import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  runProcess,
  type ProcessRunOptions,
  type ProcessRunResult,
  type SignalTarget,
} from '../utils/process.js';

export const UNSANDBOXED_EXECUTION_WARNING =
  'Warning: Local execution runs your code directly under your OS user without an OS security sandbox (process-group timeouts, temporary directories, and output limits only).';

let hasEmittedUnsandboxedWarning = false;

export function emitUnsandboxedWarningOnce(onWarning?: (message: string) => void): boolean {
  if (hasEmittedUnsandboxedWarning) {
    return false;
  }
  hasEmittedUnsandboxedWarning = true;
  const handler = onWarning ?? ((msg: string) => console.warn(msg));
  handler(UNSANDBOXED_EXECUTION_WARNING);
  return true;
}

export function resetUnsandboxedWarningForTests(): void {
  hasEmittedUnsandboxedWarning = false;
}

export interface ExecutionWorkspaceOptions {
  readonly sourceFilePath?: string | undefined;
  readonly sourceCode: string;
  readonly entryFileName?: string | undefined;
  readonly keepTempOnFailure?: boolean | undefined;
  readonly onWarning?: ((message: string) => void) | undefined;
  readonly signalTarget?: SignalTarget | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
}

export interface PreparedExecutionWorkspace {
  readonly tempDir: string;
  readonly srcDir: string;
  readonly buildDir: string;
  readonly workDir: string;
  readonly copiedSolutionPath: string;
  exec(
    command: string,
    args: readonly string[],
    options?: Omit<ProcessRunOptions, 'signalTarget'>,
  ): Promise<ProcessRunResult>;
}

export interface ExecutionRunOutcome<T> {
  readonly ok: boolean;
  readonly result: T;
  readonly preservedTempDir?: string | undefined;
}

export class ExecutionEngine {
  async runInTempWorkspace<T>(
    options: ExecutionWorkspaceOptions,
    callback: (
      workspace: PreparedExecutionWorkspace,
    ) => Promise<{ readonly ok: boolean; readonly result: T }>,
  ): Promise<ExecutionRunOutcome<T>> {
    emitUnsandboxedWarningOnce(options.onWarning);

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'leetx-run-'));
    const signalTarget: SignalTarget = options.signalTarget ?? process;
    const activeAbortCallbacks = new Set<() => void>();
    let abortedBySignal = false;
    let listenersRegistered = false;
    let completedCallback = false;
    let failed = true;

    const onTerminationSignal = (): void => {
      abortedBySignal = true;
      for (const abortChild of activeAbortCallbacks) {
        try {
          abortChild();
        } catch {
          // Ignore individual abort hook failures during emergency signal cleanup.
        }
      }
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort synchronous cleanup; finally block performs async rm as well.
      }
    };

    try {
      const srcDir = path.join(tempDir, 'src');
      const buildDir = path.join(tempDir, 'build');
      const workDir = path.join(tempDir, 'work');
      const entryFileName =
        options.entryFileName ??
        (options.sourceFilePath ? path.basename(options.sourceFilePath) : 'solution');
      const copiedSolutionPath = path.join(srcDir, entryFileName);

      signalTarget.on('SIGINT', onTerminationSignal);
      signalTarget.on('SIGTERM', onTerminationSignal);
      listenersRegistered = true;

      await mkdir(srcDir, { recursive: true });
      await mkdir(buildDir, { recursive: true });
      await mkdir(workDir, { recursive: true });
      await writeFile(copiedSolutionPath, options.sourceCode, 'utf8');

      const workspace: PreparedExecutionWorkspace = {
        tempDir,
        srcDir,
        buildDir,
        workDir,
        copiedSolutionPath,
        exec: (command, args, execOptions = {}) => {
          let registeredAbort: (() => void) | undefined;
          const runPromise = runProcess(command, args, {
            cwd: workDir,
            timeoutMs: options.timeoutMs,
            maxOutputBytes: options.maxOutputBytes,
            ...execOptions,
            signalTarget,
            onAbort: () => {
              execOptions.onAbort?.();
            },
          });
          // Track an explicit hook in case signal fires before runProcess settles.
          registeredAbort = () => {
            execOptions.onAbort?.();
          };
          activeAbortCallbacks.add(registeredAbort);
          return runPromise.finally(() => {
            if (registeredAbort) {
              activeAbortCallbacks.delete(registeredAbort);
            }
          });
        },
      };

      const outcome = await callback(workspace);
      completedCallback = true;
      failed = !outcome.ok;

      return {
        ok: outcome.ok,
        result: outcome.result,
        preservedTempDir:
          failed && options.keepTempOnFailure && !abortedBySignal ? tempDir : undefined,
      };
    } finally {
      if (listenersRegistered) {
        signalTarget.off('SIGINT', onTerminationSignal);
        signalTarget.off('SIGTERM', onTerminationSignal);
      }

      // Only preserve tempDir when callback returned a structured result with keepTempOnFailure;
      // thrown errors never expose preservedTempDir and must always be cleaned up.
      const shouldPreserve =
        completedCallback && failed && Boolean(options.keepTempOnFailure) && !abortedBySignal;
      if (!shouldPreserve) {
        // Best-effort cleanup of ephemeral runner temp dir; never mask primary execution error.
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
